from typing import Any


def record_claim_assessment(
    cursor: Any,
    *,
    claim_id: int,
    stage: str,
    stance: str,
    matched_claim_id: str | None,
    similarity: float | None,
    method: str,
    model_version: str | None,
    prompt_version: str | None,
) -> None:
    cursor.execute(
        """
        INSERT INTO claim_assessment_events (
            claim_id, assessment_stage, stance, matched_claim_id, similarity,
            assessment_method, model_version, prompt_version
        )
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
        """,
        (
            claim_id,
            stage,
            stance,
            matched_claim_id,
            similarity,
            method,
            model_version,
            prompt_version,
        ),
    )
