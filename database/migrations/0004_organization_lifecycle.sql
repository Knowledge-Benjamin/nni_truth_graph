-- Add reversible organization suspension and archival states.

ALTER TABLE organizations
    ADD COLUMN IF NOT EXISTS status VARCHAR(16) NOT NULL DEFAULT 'active',
    ADD COLUMN IF NOT EXISTS suspended_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP;

DO $$ BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'organizations_status_check'
    ) THEN
        ALTER TABLE organizations
            ADD CONSTRAINT organizations_status_check
            CHECK (status IN ('active', 'suspended', 'archived'));
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_organizations_status
    ON organizations (status, name, id);
