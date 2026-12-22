import json


GRAPH_MUTATION_EVENT_TYPES = {
    "CLAIM_EVOLUTION",
    "CLAIM_CONTRADICTION",
    "CLAIM_REVALIDATION",
    "CLAIM_RETRACTED",
    "CLAIM_CONFIRMED",
    "SOURCE_TRUST",
}


def enqueue_graph_projection_event(cursor, claim_id: int, payload: dict) -> None:
    event_type = payload.get("event_type")
    if event_type is None:
        payload_claim_id = payload.get("id")
    else:
        if event_type not in GRAPH_MUTATION_EVENT_TYPES:
            raise ValueError(f"Unsupported graph projection event type: {event_type!r}")
        payload_claim_id = payload.get("claim_id")

    try:
        payload_claim_id = int(payload_claim_id)
    except (TypeError, ValueError) as error:
        raise ValueError("Graph projection payload has no valid claim identity") from error
    if payload_claim_id != claim_id:
        raise ValueError(
            f"Graph projection payload claim {payload_claim_id} does not match {claim_id}"
        )

    cursor.execute(
        """
        INSERT INTO graph_projection_outbox (claim_id, payload)
        VALUES (%s, %s::jsonb)
        """,
        (claim_id, json.dumps(payload, default=str)),
    )
