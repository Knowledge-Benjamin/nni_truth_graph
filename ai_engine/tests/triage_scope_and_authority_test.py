from ai_engine.orchestrator.triage import (
    TriageResult,
    _build_rule_based_triage,
    _expand_person_queries,
    persist_triage,
    triage_target,
)


class FakeCursor:
    def __init__(self):
        self.executed = []
        self.row = None
        self.rows = []

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc_value, traceback):
        return False

    def execute(self, query, params=None):
        self.executed.append((query, params))
        if "SELECT organization_id, project_id" in query:
            self.row = (3, 9)
        elif "SELECT id, target, findings" in query:
            self.rows = []
        elif "SELECT id" in query and "FROM investigations" in query:
            self.rows = [(17,), (18,)]
        else:
            self.row = None
            self.rows = []

    def fetchone(self):
        return self.row

    def fetchall(self):
        return self.rows


class FakePGConnection:
    def __init__(self):
        self.fake_cursor = FakeCursor()
        self.commits = 0

    def cursor(self):
        return self.fake_cursor

    def commit(self):
        self.commits += 1


class FakeGraphResult:
    def single(self):
        return None


class FakeGraphSession:
    def __init__(self, calls):
        self.calls = calls

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc_value, traceback):
        return False

    def run(self, query, parameters):
        self.calls.append((query, parameters))
        return FakeGraphResult()


class FakeGraphDriver:
    def __init__(self):
        self.calls = []

    def session(self):
        return FakeGraphSession(self.calls)


def test_analyst_objective_goal_and_subject_type_override_automated_triage(monkeypatch):
    captured = {}

    def fake_triage(**kwargs):
        captured["prompt"] = kwargs["messages"][1]["content"]
        return TriageResult(
            goal_type="PROFILING",
            target_type="PERSON",
            canonical_target="northbridge annual summit",
            initial_queries=['"Northbridge annual summit" news'],
            seed_leads=[],
            rationale="The supplied string is a person.",
        )

    monkeypatch.setattr(
        "ai_engine.orchestrator.triage.llm_pool.chat_completions_create",
        fake_triage,
    )

    result = triage_target(
        "Northbridge annual summit",
        objective="Identify event funding links",
        selected_goal_type="FINANCIAL",
        target_type_override="EVENT",
    )

    assert result.target_type == "EVENT"
    assert result.goal_type == "FINANCIAL"
    assert result._target_type_source == "ANALYST"
    assert "Identify event funding links" in captured["prompt"]
    assert "ANALYST-SELECTED primary subject type: EVENT" in captured["prompt"]
    assert "ANALYST-SELECTED investigation type: FINANCIAL" in captured["prompt"]


def test_ambiguous_target_falls_back_to_unclassified_not_person(monkeypatch):
    monkeypatch.setattr(
        "ai_engine.orchestrator.triage.llm_pool.chat_completions_create",
        lambda **kwargs: (_ for _ in ()).throw(RuntimeError("model unavailable")),
    )

    result = triage_target(
        "Northbridge annual summit",
        selected_goal_type="PROFILING",
    )

    assert result.target_type == "QUESTION"
    assert result.goal_type == "PROFILING"
    assert result._target_type_source == "RULE_BASED_SUGGESTION"


def test_triage_context_and_graph_seeds_are_limited_to_current_project(monkeypatch):
    pg_conn = FakePGConnection()
    graph_driver = FakeGraphDriver()
    monkeypatch.setattr(
        "ai_engine.orchestrator.triage.llm_pool.chat_completions_create",
        lambda **kwargs: (_ for _ in ()).throw(RuntimeError("model unavailable")),
    )

    triage_target(
        "Northbridge",
        neo4j_driver=graph_driver,
        pg_conn=pg_conn,
        investigation_id=17,
    )

    historical_queries = [
        query for query, _ in pg_conn.fake_cursor.executed
        if "FROM investigations" in query or "FROM raw_articles" in query
    ]
    assert len(historical_queries) == 4
    assert all("organization_id" in query and "project_id" in query for query in historical_queries)
    assert len(graph_driver.calls) == 1
    query, parameters = graph_driver.calls[0]
    assert "seed_inv.id IN $investigation_ids" in query
    assert parameters["investigation_ids"] == [17, 18]


def test_persist_triage_does_not_overwrite_analyst_goal_type():
    pg_conn = FakePGConnection()
    triage = _build_rule_based_triage(
        "Northbridge annual summit",
        None,
        [],
        selected_goal_type="FINANCIAL",
        target_type_override="EVENT",
    )

    persist_triage(17, triage, pg_conn)

    update_sql, update_params = pg_conn.fake_cursor.executed[0]
    assert "SET findings" in update_sql
    assert "goal_type =" not in update_sql
    persisted_findings = update_params[0].adapted
    assert persisted_findings["target_type"] == "EVENT"
    assert persisted_findings["target_type_source"] == "ANALYST"
    assert persisted_findings["target_type_override"] == "EVENT"


def test_person_search_queries_are_target_agnostic():
    target = "Riverside Council"
    expanded = _expand_person_queries(target, [f'"{target}"'])
    fallback = _build_rule_based_triage(target, None, [], target_type_override="PERSON")

    assert all("-anitta" not in query.lower() and "-anita" not in query.lower() for query in expanded)
    assert all("-anitta" not in query.lower() and "-anita" not in query.lower() for query in fallback.initial_queries)
    assert any("news" in query for query in expanded)
