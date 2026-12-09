-- Apply investigation scope and objective changes to databases with 0001 already applied.

ALTER TABLE investigations
    ADD COLUMN IF NOT EXISTS objective TEXT;

ALTER TABLE raw_urls
    ADD COLUMN IF NOT EXISTS investigation_id INTEGER;

UPDATE raw_urls ru
SET investigation_id = i.id
FROM investigations i
WHERE ru.investigation_id IS NULL
  AND ru.metadata->>'investigation_id' = i.id::text
  AND ru.project_id = i.project_id
  AND ru.organization_id = i.organization_id;

CREATE UNIQUE INDEX IF NOT EXISTS investigations_case_scope_unique
    ON investigations (id, organization_id, project_id);

DO $$ BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'raw_urls_investigation_scope_check'
          AND conrelid = 'raw_urls'::regclass
    ) THEN
        ALTER TABLE raw_urls
            ADD CONSTRAINT raw_urls_investigation_scope_check
            CHECK (investigation_id IS NULL OR (organization_id IS NOT NULL AND project_id IS NOT NULL));
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'raw_urls_investigation_scope_fk'
          AND conrelid = 'raw_urls'::regclass
    ) THEN
        ALTER TABLE raw_urls
            ADD CONSTRAINT raw_urls_investigation_scope_fk
            FOREIGN KEY (investigation_id, organization_id, project_id)
            REFERENCES investigations(id, organization_id, project_id)
            ON DELETE CASCADE;
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_raw_urls_case_scope
    ON raw_urls (organization_id, project_id, investigation_id, status);
