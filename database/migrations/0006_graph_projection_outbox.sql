-- Durable, retryable projection of PostgreSQL-approved claims into Neo4j.
CREATE TABLE IF NOT EXISTS graph_projection_outbox (
    id BIGSERIAL PRIMARY KEY,
    claim_id INTEGER NOT NULL REFERENCES extracted_claims(id) ON DELETE CASCADE,
    payload JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    processed_at TIMESTAMPTZ,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_error TEXT
);

CREATE INDEX IF NOT EXISTS idx_graph_projection_outbox_pending
    ON graph_projection_outbox (next_attempt_at, id)
    WHERE processed_at IS NULL;
