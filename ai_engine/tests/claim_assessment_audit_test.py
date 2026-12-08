from ai_engine.core.claim_assessment_audit import record_claim_assessment


class FakeCursor:
    def __init__(self):
        self.statement = None
        self.parameters = None

    def execute(self, statement, parameters):
        self.statement = statement
        self.parameters = parameters


def test_assessment_event_records_stage_stance_match_and_model_provenance():
    cursor = FakeCursor()

    record_claim_assessment(
        cursor,
        claim_id=41,
        stage="STAGE_7",
        stance="CONTRADICTS",
        matched_claim_id="39",
        similarity=None,
        method="MODEL_INFERRED",
        model_version="TIER_LIGHT",
        prompt_version="claim-relation-v1",
    )

    assert "INSERT INTO claim_assessment_events" in cursor.statement
    assert cursor.parameters == (
        41,
        "STAGE_7",
        "CONTRADICTS",
        "39",
        None,
        "MODEL_INFERRED",
        "TIER_LIGHT",
        "claim-relation-v1",
    )
