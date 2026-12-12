-- Add technical review retry support
ALTER TABLE claim_review_events
    DROP CONSTRAINT IF EXISTS claim_review_events_decision_check;

ALTER TABLE claim_review_events
    ADD CONSTRAINT claim_review_events_decision_check
    CHECK (decision IN ('APPROVE', 'REJECT', 'RETRACT', 'RETRY'));
