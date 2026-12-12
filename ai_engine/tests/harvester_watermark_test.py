from ai_engine.orchestrator.harvester import (
    HarvestResult,
    PredictedOutcome,
    ScoredLead,
    run_harvester,
)


class FakeCursor:
    def __init__(self):
        self.rows = []
        self.executed = []

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc_value, traceback):
        return False

    def execute(self, query, params=None):
        self.executed.append((query, params))
        if "SELECT ec.id, ec.subject" in query:
            self.rows = [{
                "id": 42,
                "subject": "Known Organization",
                "predicate": "HAS_STATUS",
                "object_entity": "Registered",
                "epistemic_score": 0.6,
                "extraction_confidence": 0.7,
                "source_lead": None,
            }]
        elif "SELECT entity_name FROM investigation_leads" in query:
            self.rows = [("Known Organization",), ("Registered",)]
        else:
            self.rows = []

    def fetchall(self):
        return self.rows


class FakeConnection:
    def __init__(self):
        self.fake_cursor = FakeCursor()
        self.commits = 0

    def cursor(self, **kwargs):
        return self.fake_cursor

    def commit(self):
        self.commits += 1


def test_harvester_advances_watermark_when_claims_add_no_novel_leads(monkeypatch):
    pg_conn = FakeConnection()
    captured_messages = {}

    def fake_chat_completions_create(**kwargs):
        captured_messages["messages"] = kwargs["messages"]
        return HarvestResult(
            leads=[],
            goal_progress_summary="No additional entities were identified.",
            goal_achieved=False,
        )

    monkeypatch.setattr(
        "ai_engine.orchestrator.harvester.llm_pool.chat_completions_create",
        fake_chat_completions_create,
    )

    result = run_harvester(
        investigation_id=7,
        investigation_target="Known Organization",
        goal_type="PROFILING",
        exhaust_predicate=None,
        pg_conn=pg_conn,
        primary_subject_type="EVENT",
        primary_subject_type_source="AI_SUGGESTION",
    )

    assert result["new_leads"] == 0
    assert "Primary subject type: EVENT (provenance: AI_SUGGESTION)" in captured_messages["messages"][1]["content"]
    assert "Treat automated subject classifications as provisional." in captured_messages["messages"][0]["content"]
    assert pg_conn.commits == 1
    watermark_update = next(
        params for query, params in pg_conn.fake_cursor.executed
        if "UPDATE investigations" in query
    )
    assert watermark_update[0].adapted["last_harvested_claim_id"] == 42
    assert watermark_update[0].adapted["last_harvest_summary"] == "No additional entities were identified."


def test_harvester_counts_only_leads_inserted_after_conflict_checks(monkeypatch):
    class InsertCursor(FakeCursor):
        def execute(self, query, params=None):
            super().execute(query, params)
            if "SELECT ec.id, ec.subject" in query:
                self.rows = [{
                    "id": 43,
                    "subject": "Investigation Target",
                    "predicate": "OWNS",
                    "object_entity": "New Entity",
                    "epistemic_score": 0.6,
                    "extraction_confidence": 0.7,
                    "source_lead": None,
                }]
            elif "SELECT entity_name FROM investigation_leads" in query:
                self.rows = [("Investigation Target",), ("Previously Known Lead",)]
            elif "INSERT INTO investigation_leads" in query:
                self.rowcount = int(params[1] == "Unique Lead")
            else:
                self.rowcount = 1

    pg_conn = FakeConnection()
    pg_conn.fake_cursor = InsertCursor()
    monkeypatch.setattr(
        "ai_engine.orchestrator.harvester.llm_pool.chat_completions_create",
        lambda **kwargs: HarvestResult(
            leads=[
                ScoredLead(
                    entity_name="Previously Known Lead",
                    lead_type="GENERAL",
                    priority=70,
                    relevance_reason="Already present.",
                ),
                ScoredLead(
                    entity_name="Unique Lead",
                    lead_type="GENERAL",
                    priority=70,
                    relevance_reason="New lead.",
                ),
            ],
            goal_progress_summary="One new lead.",
            goal_achieved=False,
            predictions=[
                PredictedOutcome(
                    prediction="A later search will find the same payment wallet.",
                    verification_plan="Search archived pages for the wallet address.",
                )
            ],
        ),
    )

    result = run_harvester(
        investigation_id=7,
        investigation_target="Investigation Target",
        goal_type="PROFILING",
        exhaust_predicate=None,
        pg_conn=pg_conn,
    )

    assert result["new_leads"] == 1
    assert result["predictions_registered"] == 1
    assert any(
        "INSERT INTO investigation_predictions" in query
        for query, _ in pg_conn.fake_cursor.executed
    )
    update = next(
        params for query, params in pg_conn.fake_cursor.executed
        if "novel_discoveries = novel_discoveries + %s" in query
    )
    assert update[1] == 1
