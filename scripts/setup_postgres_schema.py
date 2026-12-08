import os
import psycopg2
from dotenv import load_dotenv

# Load from ai_engine/.env
load_dotenv(dotenv_path=os.path.join(os.path.dirname(__file__), '../ai_engine/.env'))

DATABASE_URL = os.getenv("DATABASE_URL")

def setup_postgres_schema():
    print("Connecting to PostgreSQL to setup pipeline schemas...")

    if not DATABASE_URL:
        raise RuntimeError("DATABASE_URL is not set")

    conn = None
    cursor = None
    try:
        conn = psycopg2.connect(DATABASE_URL)
        conn.autocommit = True
        cursor = conn.cursor()

        # Investigations must exist before extracted_claims adds its foreign key.
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS investigations (
                id SERIAL PRIMARY KEY,
                target TEXT NOT NULL,
                goal_type VARCHAR(50) DEFAULT 'PROFILING',
                status VARCHAR(20) DEFAULT 'ACTIVE',
                findings JSONB DEFAULT '{}',
                max_leads INTEGER DEFAULT 500,
                max_days INTEGER DEFAULT 14,
                concurrent_agents INTEGER DEFAULT 5,
                leads_explored INTEGER DEFAULT 0,
                novel_discoveries INTEGER DEFAULT 0,
                created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                completed_at TIMESTAMP WITH TIME ZONE
            );
        """)
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS investigation_leads (
                id SERIAL PRIMARY KEY,
                investigation_id INTEGER NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
                entity_name TEXT NOT NULL,
                lead_type VARCHAR(50) DEFAULT 'GENERAL',
                priority INTEGER DEFAULT 50,
                status VARCHAR(20) DEFAULT 'PENDING',
                claimed_at TIMESTAMP WITH TIME ZONE,
                explored_at TIMESTAMP WITH TIME ZONE,
                search_attempts INTEGER NOT NULL DEFAULT 0,
                next_search_at TIMESTAMP WITH TIME ZONE,
                last_search_error TEXT,
                sub_leads_generated INTEGER DEFAULT 0,
                created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                UNIQUE (investigation_id, entity_name)
            );
        """)
        cursor.execute("""
            ALTER TABLE investigation_leads
                ADD COLUMN IF NOT EXISTS search_attempts INTEGER NOT NULL DEFAULT 0,
                ADD COLUMN IF NOT EXISTS next_search_at TIMESTAMP WITH TIME ZONE,
                ADD COLUMN IF NOT EXISTS last_search_error TEXT;
        """)
        cursor.execute("""
            CREATE INDEX IF NOT EXISTS idx_inv_leads_lookup
            ON investigation_leads (investigation_id, status, priority DESC);
        """)
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS investigation_searches (
                id BIGSERIAL PRIMARY KEY,
                investigation_id INTEGER NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
                lead_id INTEGER REFERENCES investigation_leads(id) ON DELETE SET NULL,
                query TEXT NOT NULL,
                query_fingerprint CHAR(64) NOT NULL,
                provider TEXT NOT NULL,
                status VARCHAR(16) NOT NULL DEFAULT 'RUNNING'
                    CHECK (status IN ('RUNNING', 'COMPLETED', 'FAILED')),
                started_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
                completed_at TIMESTAMP WITH TIME ZONE,
                result_count INTEGER CHECK (result_count IS NULL OR result_count >= 0),
                url_count INTEGER CHECK (url_count IS NULL OR url_count >= 0),
                attached_url_count INTEGER CHECK (
                    attached_url_count IS NULL OR attached_url_count >= 0
                ),
                error TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_investigation_searches_timeline
                ON investigation_searches (investigation_id, started_at);
            CREATE TABLE IF NOT EXISTS investigation_predictions (
                id BIGSERIAL PRIMARY KEY,
                investigation_id INTEGER NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
                prediction TEXT NOT NULL,
                verification_plan TEXT NOT NULL,
                fingerprint CHAR(64) NOT NULL,
                status VARCHAR(16) NOT NULL DEFAULT 'REGISTERED'
                    CHECK (status IN ('REGISTERED', 'CONFIRMED', 'REFUTED', 'INCONCLUSIVE')),
                registered_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
                checked_at TIMESTAMP WITH TIME ZONE,
                outcome_notes TEXT,
                verification_search_id BIGINT REFERENCES investigation_searches(id) ON DELETE SET NULL,
                UNIQUE (investigation_id, fingerprint),
                CHECK (checked_at IS NULL OR checked_at >= registered_at)
            );
            CREATE INDEX IF NOT EXISTS idx_investigation_predictions_status
                ON investigation_predictions (investigation_id, status, registered_at);
        """)
        
        # 1. sources (Dynamic Trust Tracking)
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS sources (
                id SERIAL PRIMARY KEY,
                name TEXT NOT NULL,
                url TEXT UNIQUE NOT NULL,
                domain TEXT NOT NULL,
                category TEXT,
                tier VARCHAR(50) DEFAULT 'tier3',
                epistemic_trust_score FLOAT DEFAULT 0.40,
                last_ingested_at TIMESTAMP WITH TIME ZONE,
                feed_etag TEXT,
                feed_modified TEXT,
                created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
            );
        """)
        cursor.execute("""
            ALTER TABLE sources
                ADD COLUMN IF NOT EXISTS source_type VARCHAR(32) NOT NULL DEFAULT 'UNKNOWN',
                ADD COLUMN IF NOT EXISTS anchor_type VARCHAR(32) NOT NULL DEFAULT 'NONE',
                ADD COLUMN IF NOT EXISTS source_origin_key TEXT,
                ADD COLUMN IF NOT EXISTS classification_reviewed BOOLEAN NOT NULL DEFAULT FALSE;
            CREATE INDEX IF NOT EXISTS idx_sources_origin_key
                ON sources (source_origin_key);
        """)
        print("- Created sources table")

        # 2. raw_urls (Stage 1 Queue)
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS raw_urls (
                id SERIAL PRIMARY KEY,
                source_id INTEGER REFERENCES sources(id) ON DELETE CASCADE,
                url TEXT NOT NULL,
                metadata JSONB,
                status TEXT DEFAULT 'PENDING_SCRAPE', -- PENDING_SCRAPE, SCRAPED, FAILED
                ingested_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                archive_url TEXT
            );
        """)
        print("- Created raw_urls table")

        # 2. raw_articles (Stage 2 Queue)
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS raw_articles (
                id SERIAL PRIMARY KEY,
                url_id INTEGER REFERENCES raw_urls(id) ON DELETE CASCADE,
                title TEXT,
                author TEXT,
                publish_date TIMESTAMP WITH TIME ZONE,
                raw_text TEXT NOT NULL,
                status TEXT DEFAULT 'PENDING_EXTRACTION', -- PENDING_EXTRACTION, EXTRACTED, FAILED
                scraped_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                content_sha256 TEXT,
                snapshot_path TEXT,
                metadata JSONB,
                extraction_attempts INTEGER DEFAULT 0
            );
        """)
        print("- Created raw_articles table")

        cursor.execute("""
            CREATE TABLE IF NOT EXISTS article_extraction_progress (
                article_id INTEGER PRIMARY KEY REFERENCES raw_articles(id) ON DELETE CASCADE,
                total_chunks INTEGER DEFAULT 0,
                last_completed_chunk INTEGER DEFAULT -1,
                last_error TEXT,
                updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
            );
        """)
        print("- Created article_extraction_progress table")

        # 2.5 article_categories (Stage 3 Semantic Classification via pgvector)
        # We must enable the vector extension first on the Neon / Postgres instance
        cursor.execute("CREATE EXTENSION IF NOT EXISTS vector;")
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS article_categories (
                id SERIAL PRIMARY KEY,
                article_id INTEGER REFERENCES raw_articles(id) ON DELETE CASCADE,
                embedding VECTOR(768), -- Hugging Face Embeddings are 768 dimensions
                created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
            );
        """)
        # Create an HNSW index for blazing fast similarity searches (cosine similarity)
        cursor.execute("""
            CREATE INDEX IF NOT EXISTS article_categories_embedding_idx 
            ON article_categories USING hnsw (embedding vector_cosine_ops);
        """)
        print("- Created article_categories (vector) table")

        # 3. extracted_claims (Stages 4-9 Buffer)
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS extracted_claims (
                id SERIAL PRIMARY KEY,
                article_id INTEGER REFERENCES raw_articles(id) ON DELETE CASCADE,
                
                -- Atomic structure
                subject TEXT NOT NULL,
                claim_statement TEXT NOT NULL,
                predicate TEXT NOT NULL,
                object_entity TEXT NOT NULL,
                
                -- Provenance & Confidence
                quote_context TEXT,
                extraction_confidence FLOAT,
                epistemic_score FLOAT DEFAULT NULL,
                temporal_anchor VARCHAR(255),
                spatial_anchor VARCHAR(255),
                spo_fingerprint VARCHAR(255),
                is_verifiable BOOLEAN,
                article_incorporated BOOLEAN DEFAULT FALSE,
                enrichment_target_neo4j_id TEXT,
                model_version VARCHAR(255),
                prompt_version VARCHAR(255),
                ai_metadata JSONB,
                investigation_id INTEGER REFERENCES investigations(id) ON DELETE CASCADE,
                
                -- Processing state
                pipeline_stage VARCHAR(50) DEFAULT 'STAGE_4_RESOLUTION', 
                resolution_started_at TIMESTAMP WITH TIME ZONE,
                last_revalidated_at TIMESTAMP WITH TIME ZONE,
                -- e.g., STAGE_4_RESOLUTION, STAGE_5_DEDUP, STAGE_6_CROSS_REF, STAGE_7_SCORING, STAGE_8_REVIEW, STAGE_9_MUTATION
                
                status VARCHAR(50) DEFAULT 'PROCESSING',
                lifecycle VARCHAR(50) DEFAULT 'ACTIVE',
                -- PROCESSING, HUMAN_REVIEW_NEEDED, HUMAN_REVIEW_APPROVED, AUTO_APPROVED, REJECTED, MUTATED
                
                valid_from TIMESTAMP WITH TIME ZONE,
                valid_until TIMESTAMP WITH TIME ZONE,
                created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
            );
        """)
        cursor.execute("""
            ALTER TABLE extracted_claims
                ADD COLUMN IF NOT EXISTS resolution_started_at TIMESTAMP WITH TIME ZONE,
                ADD COLUMN IF NOT EXISTS last_revalidated_at TIMESTAMP WITH TIME ZONE,
                ADD COLUMN IF NOT EXISTS ai_metadata JSONB;
        """)
        print("- Created extracted_claims table")
        
        # Human Review Queue View (Optional, just ensuring indexes exist)
        cursor.execute("""
            CREATE INDEX IF NOT EXISTS idx_claims_status ON extracted_claims(status);
        """)
        cursor.execute("""
            CREATE INDEX IF NOT EXISTS idx_claims_spo ON extracted_claims(spo_fingerprint);
        """)
        cursor.execute("""
            CREATE INDEX IF NOT EXISTS idx_claims_subject_lower ON extracted_claims (LOWER(subject));
            CREATE INDEX IF NOT EXISTS idx_claims_object_lower ON extracted_claims (LOWER(object_entity));
        """)

        # 4. claim_provenance (Neo4j cross-reference tracking)
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS claim_provenance (
                id SERIAL PRIMARY KEY,
                claim_id INTEGER,
                neo4j_stance VARCHAR(50),
                neo4j_matched_claim_id VARCHAR(255),
                neo4j_similarity FLOAT,
                internet_original_source TEXT,
                internet_original_date TIMESTAMP WITH TIME ZONE,
                internet_original_url TEXT,
                is_our_source_original BOOLEAN,
                created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
            );
        """)
        print("- Created claim_provenance table")

        cursor.execute("""
            CREATE TABLE IF NOT EXISTS media_provenance (
                id SERIAL PRIMARY KEY,
                raw_article_id INTEGER REFERENCES raw_articles(id) ON DELETE SET NULL,
                claim_id INTEGER REFERENCES extracted_claims(id) ON DELETE SET NULL,
                media_url TEXT NOT NULL,
                phash VARCHAR(64),
                clip_embedding VECTOR(768),
                synthetic_probability FLOAT,
                discovered_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
            );
        """)
        cursor.execute("""
            CREATE INDEX IF NOT EXISTS idx_media_provenance_clip
            ON media_provenance USING hnsw (clip_embedding vector_cosine_ops);
        """)
        cursor.execute("""
            ALTER TABLE media_provenance
                ALTER COLUMN synthetic_probability DROP DEFAULT;
        """)
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS claim_corroborations (
                id SERIAL PRIMARY KEY,
                claim_id INTEGER NOT NULL REFERENCES extracted_claims(id) ON DELETE CASCADE,
                raw_article_id INTEGER REFERENCES raw_articles(id) ON DELETE SET NULL,
                quote_context TEXT,
                source_tier INTEGER DEFAULT 3,
                source_trust FLOAT DEFAULT 0.40,
                source_id INTEGER REFERENCES sources(id) ON DELETE SET NULL,
                evidence_url TEXT,
                evidence_source TEXT,
                discovered_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
            );
        """)
        cursor.execute("""
            ALTER TABLE claim_corroborations
                ADD COLUMN IF NOT EXISTS source_id INTEGER REFERENCES sources(id) ON DELETE SET NULL,
                ADD COLUMN IF NOT EXISTS evidence_url TEXT,
                ADD COLUMN IF NOT EXISTS evidence_source TEXT;
            CREATE UNIQUE INDEX IF NOT EXISTS idx_claim_corroborations_evidence_url
            ON claim_corroborations (claim_id, evidence_url)
            WHERE evidence_url IS NOT NULL;
        """)
        cursor.execute("""
            CREATE INDEX IF NOT EXISTS idx_claim_corroborations_claim
            ON claim_corroborations (claim_id);
        """)
        cursor.execute("""
            CREATE UNIQUE INDEX IF NOT EXISTS claim_provenance_claim_id_unique
            ON claim_provenance (claim_id);
        """)
        cursor.execute("""
            CREATE INDEX IF NOT EXISTS idx_raw_articles_sha256
            ON raw_articles (content_sha256);
        """)

        # 5. auth_users (User authentication)
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS auth_users (
                id SERIAL PRIMARY KEY,
                email TEXT UNIQUE NOT NULL,
                password_hash TEXT NOT NULL,
                role VARCHAR(50) DEFAULT 'reviewer',
                is_active BOOLEAN NOT NULL DEFAULT TRUE,
                created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
            );
        """)
        print("- Created auth_users table")

        # 6. auth_invites (User registration tokens)
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS auth_invites (
                id SERIAL PRIMARY KEY,
                token TEXT UNIQUE NOT NULL,
                expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
                created_by_user_id INTEGER REFERENCES auth_users(id),
                used BOOLEAN DEFAULT FALSE,
                created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
            );
        """)
        print("- Created auth_invites table")
        cursor.execute("""
            ALTER TABLE auth_users
                ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;
            CREATE TABLE IF NOT EXISTS api_keys (
                id SERIAL PRIMARY KEY,
                user_id INTEGER REFERENCES auth_users(id) ON DELETE CASCADE,
                api_key_hash TEXT NOT NULL,
                prefix VARCHAR(10) NOT NULL,
                tier VARCHAR(50) DEFAULT 'basic',
                active BOOLEAN DEFAULT TRUE,
                created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS organizations (
                id SERIAL PRIMARY KEY,
                name TEXT NOT NULL,
                created_by_user_id INTEGER REFERENCES auth_users(id),
                created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS projects (
                id SERIAL PRIMARY KEY,
                organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
                name TEXT NOT NULL,
                created_by_user_id INTEGER REFERENCES auth_users(id),
                created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
                UNIQUE (id, organization_id),
                UNIQUE (organization_id, name)
            );
            CREATE TABLE IF NOT EXISTS organization_memberships (
                organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
                user_id INTEGER NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
                role VARCHAR(16) NOT NULL CHECK (role IN ('owner', 'admin')),
                created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (organization_id, user_id)
            );
            CREATE TABLE IF NOT EXISTS project_memberships (
                project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                user_id INTEGER NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
                role VARCHAR(16) NOT NULL CHECK (role IN ('analyst', 'viewer')),
                created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (project_id, user_id)
            );
            ALTER TABLE auth_invites
                ADD COLUMN IF NOT EXISTS organization_id INTEGER REFERENCES organizations(id) ON DELETE CASCADE,
                ADD COLUMN IF NOT EXISTS project_id INTEGER,
                ADD COLUMN IF NOT EXISTS project_role VARCHAR(16) NOT NULL DEFAULT 'analyst'
                    CHECK (project_role IN ('analyst', 'viewer'));
            DO $$ BEGIN
                IF NOT EXISTS (
                    SELECT 1 FROM pg_constraint
                    WHERE conname = 'auth_invites_scope_pair_check'
                      AND conrelid = 'auth_invites'::regclass
                ) THEN
                    ALTER TABLE auth_invites
                        ADD CONSTRAINT auth_invites_scope_pair_check
                        CHECK ((organization_id IS NULL) = (project_id IS NULL));
                END IF;
            END $$;
            DO $$ BEGIN
                IF NOT EXISTS (
                    SELECT 1 FROM pg_constraint
                    WHERE conname = 'auth_invites_project_scope_fk'
                      AND conrelid = 'auth_invites'::regclass
                ) THEN
                    ALTER TABLE auth_invites
                        ADD CONSTRAINT auth_invites_project_scope_fk
                        FOREIGN KEY (project_id, organization_id)
                        REFERENCES projects(id, organization_id) ON DELETE CASCADE;
                END IF;
            END $$;
            ALTER TABLE investigations
                ADD COLUMN IF NOT EXISTS organization_id INTEGER REFERENCES organizations(id) ON DELETE CASCADE,
                ADD COLUMN IF NOT EXISTS project_id INTEGER,
                ADD COLUMN IF NOT EXISTS created_by_user_id INTEGER REFERENCES auth_users(id);
            DO $$ BEGIN
                IF NOT EXISTS (
                    SELECT 1 FROM pg_constraint
                    WHERE conname = 'investigations_project_scope_fk'
                      AND conrelid = 'investigations'::regclass
                ) THEN
                    ALTER TABLE investigations
                        ADD CONSTRAINT investigations_project_scope_fk
                        FOREIGN KEY (project_id, organization_id)
                        REFERENCES projects(id, organization_id) ON DELETE CASCADE;
                END IF;
            END $$;
            DO $$ BEGIN
                IF NOT EXISTS (
                    SELECT 1 FROM pg_constraint
                    WHERE conname = 'investigations_scope_pair_check'
                      AND conrelid = 'investigations'::regclass
                ) THEN
                    ALTER TABLE investigations
                        ADD CONSTRAINT investigations_scope_pair_check
                        CHECK ((organization_id IS NULL) = (project_id IS NULL));
                END IF;
            END $$;
            UPDATE investigations
            SET status = 'QUARANTINED'
            WHERE project_id IS NULL AND status <> 'QUARANTINED';
            ALTER TABLE raw_urls
                ADD COLUMN IF NOT EXISTS organization_id INTEGER REFERENCES organizations(id) ON DELETE CASCADE,
                ADD COLUMN IF NOT EXISTS project_id INTEGER;
            ALTER TABLE raw_urls DROP CONSTRAINT IF EXISTS raw_urls_url_key;
            DO $$ BEGIN
                IF NOT EXISTS (
                    SELECT 1 FROM pg_constraint
                    WHERE conname = 'raw_urls_scope_pair_check'
                      AND conrelid = 'raw_urls'::regclass
                ) THEN
                    ALTER TABLE raw_urls
                        ADD CONSTRAINT raw_urls_scope_pair_check
                        CHECK ((organization_id IS NULL) = (project_id IS NULL));
                END IF;
            END $$;
            UPDATE raw_urls
            SET status = 'QUARANTINED'
            WHERE project_id IS NULL
              AND (
                  url LIKE 'internal://%'
                  OR metadata->>'source' = 'internal_url_submission'
                  OR metadata->>'origin' = 'internal_url_submission'
                  OR source_id IN (SELECT id FROM sources WHERE category = 'Internal')
              );
            UPDATE raw_articles ra
            SET status = 'QUARANTINED'
            FROM raw_urls ru
            WHERE ra.url_id = ru.id AND ru.status = 'QUARANTINED';
            UPDATE extracted_claims ec
            SET status = 'QUARANTINED'
            FROM raw_articles ra
            WHERE ec.article_id = ra.id AND ra.status = 'QUARANTINED';
            DO $$ BEGIN
                IF NOT EXISTS (
                    SELECT 1 FROM pg_constraint
                    WHERE conname = 'raw_urls_project_scope_fk'
                      AND conrelid = 'raw_urls'::regclass
                ) THEN
                    ALTER TABLE raw_urls
                        ADD CONSTRAINT raw_urls_project_scope_fk
                        FOREIGN KEY (project_id, organization_id)
                        REFERENCES projects(id, organization_id) ON DELETE CASCADE;
                END IF;
            END $$;
            ALTER TABLE api_keys
                ADD COLUMN IF NOT EXISTS organization_id INTEGER REFERENCES organizations(id) ON DELETE CASCADE,
                ADD COLUMN IF NOT EXISTS project_id INTEGER;
            DO $$ BEGIN
                IF NOT EXISTS (
                    SELECT 1 FROM pg_constraint
                    WHERE conname = 'api_keys_scope_pair_check'
                      AND conrelid = 'api_keys'::regclass
                ) THEN
                    ALTER TABLE api_keys
                        ADD CONSTRAINT api_keys_scope_pair_check
                        CHECK ((organization_id IS NULL) = (project_id IS NULL));
                END IF;
            END $$;
            DO $$ BEGIN
                IF NOT EXISTS (
                    SELECT 1 FROM pg_constraint
                    WHERE conname = 'api_keys_project_scope_fk'
                      AND conrelid = 'api_keys'::regclass
                ) THEN
                    ALTER TABLE api_keys
                        ADD CONSTRAINT api_keys_project_scope_fk
                        FOREIGN KEY (project_id, organization_id)
                        REFERENCES projects(id, organization_id) ON DELETE CASCADE;
                END IF;
            END $$;
            CREATE INDEX IF NOT EXISTS idx_raw_urls_project_scope
                ON raw_urls (organization_id, project_id, status);
            CREATE UNIQUE INDEX IF NOT EXISTS raw_urls_public_url_unique
                ON raw_urls (url) WHERE project_id IS NULL;
            CREATE UNIQUE INDEX IF NOT EXISTS raw_urls_project_url_unique
                ON raw_urls (url, project_id) WHERE project_id IS NOT NULL;
            CREATE INDEX IF NOT EXISTS idx_investigations_project_scope
                ON investigations (organization_id, project_id, created_at DESC);
            CREATE INDEX IF NOT EXISTS idx_project_memberships_user
                ON project_memberships (user_id, project_id);
            CREATE INDEX IF NOT EXISTS idx_auth_invites_project
                ON auth_invites (project_id, expires_at) WHERE used = FALSE;
        """)

        cursor.execute("""
            CREATE TABLE IF NOT EXISTS claim_review_events (
                id BIGSERIAL PRIMARY KEY,
                claim_id INTEGER NOT NULL REFERENCES extracted_claims(id) ON DELETE CASCADE,
                reviewer_id INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
                reviewer_email TEXT,
                decision VARCHAR(16) NOT NULL
                    CHECK (decision IN ('APPROVE', 'REJECT', 'RETRACT')),
                note TEXT,
                claim_before JSONB NOT NULL,
                claim_after JSONB NOT NULL,
                created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS idx_claim_review_events_claim
                ON claim_review_events (claim_id, created_at);
        """)
        print("- Created claim_review_events table")

        cursor.execute("""
            CREATE TABLE IF NOT EXISTS claim_assessment_events (
                id BIGSERIAL PRIMARY KEY,
                claim_id INTEGER NOT NULL REFERENCES extracted_claims(id) ON DELETE CASCADE,
                assessment_stage VARCHAR(16) NOT NULL
                    CHECK (assessment_stage IN ('STAGE_5', 'STAGE_7')),
                stance VARCHAR(50) NOT NULL,
                matched_claim_id VARCHAR(255),
                similarity FLOAT,
                assessment_method VARCHAR(50) NOT NULL,
                model_version TEXT,
                prompt_version TEXT,
                assessed_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS idx_claim_assessment_events_claim
                ON claim_assessment_events (claim_id, assessed_at, id);
        """)
        print("- Created claim_assessment_events table")

        cursor.execute("""
            CREATE TABLE IF NOT EXISTS quality_evaluation_split_assignments (
                dataset_version TEXT NOT NULL,
                task VARCHAR(32) NOT NULL CHECK (task IN (
                    'EXTRACTION_FIDELITY',
                    'CITATION_ACCURACY',
                    'DUPLICATE_MATCHING',
                    'STANCE_CLASSIFICATION'
                )),
                source_group_key TEXT NOT NULL,
                dataset_split VARCHAR(16) NOT NULL
                    CHECK (dataset_split IN ('DEVELOPMENT', 'HOLDOUT')),
                PRIMARY KEY (dataset_version, task, source_group_key)
            );
            CREATE TABLE IF NOT EXISTS quality_evaluation_cases (
                id BIGSERIAL PRIMARY KEY,
                case_key TEXT NOT NULL UNIQUE,
                source_group_key TEXT NOT NULL,
                task VARCHAR(32) NOT NULL CHECK (task IN (
                    'EXTRACTION_FIDELITY',
                    'CITATION_ACCURACY',
                    'DUPLICATE_MATCHING',
                    'STANCE_CLASSIFICATION'
                )),
                dataset_version TEXT NOT NULL,
                system_version TEXT NOT NULL,
                dataset_split VARCHAR(16) NOT NULL
                    CHECK (dataset_split IN ('DEVELOPMENT', 'HOLDOUT')),
                model_version TEXT,
                source_refs JSONB NOT NULL CHECK (jsonb_typeof(source_refs) = 'array'),
                input JSONB NOT NULL CHECK (jsonb_typeof(input) = 'object'),
                prediction JSONB NOT NULL CHECK (jsonb_typeof(prediction) = 'object'),
                status VARCHAR(24) NOT NULL DEFAULT 'PENDING'
                    CHECK (status IN ('PENDING', 'NEEDS_ADJUDICATION', 'UNCERTAIN', 'ADJUDICATED')),
                annotation JSONB,
                annotation_note TEXT,
                annotator_id INTEGER REFERENCES auth_users(id) ON DELETE RESTRICT,
                gold_label JSONB,
                adjudication_note TEXT,
                adjudicator_id INTEGER REFERENCES auth_users(id) ON DELETE RESTRICT,
                created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
                adjudicated_at TIMESTAMP WITH TIME ZONE,
                created_by INTEGER NOT NULL REFERENCES auth_users(id) ON DELETE RESTRICT,
                CHECK ((status = 'ADJUDICATED') = (gold_label IS NOT NULL)),
                UNIQUE (dataset_version, system_version, task, source_group_key)
            );
            ALTER TABLE quality_evaluation_cases
                ADD COLUMN IF NOT EXISTS system_version TEXT;
            UPDATE quality_evaluation_cases
                SET system_version = 'legacy-unspecified'
                WHERE system_version IS NULL OR system_version = '';
            ALTER TABLE quality_evaluation_cases
                ALTER COLUMN system_version SET DEFAULT 'legacy-unspecified',
                ALTER COLUMN system_version SET NOT NULL;
            DO $$
            DECLARE constraint_row RECORD;
            BEGIN
                FOR constraint_row IN
                    SELECT constraint_entry.conname,
                           ARRAY(
                               SELECT attribute_entry.attname::text
                               FROM unnest(constraint_entry.conkey) WITH ORDINALITY AS key_entry(attnum, ordinality)
                               JOIN pg_attribute attribute_entry
                                 ON attribute_entry.attrelid = constraint_entry.conrelid
                                AND attribute_entry.attnum = key_entry.attnum
                               ORDER BY key_entry.ordinality
                           ) AS column_names
                    FROM pg_constraint constraint_entry
                    WHERE constraint_entry.conrelid = 'quality_evaluation_cases'::regclass
                      AND constraint_entry.contype = 'u'
                LOOP
                    IF constraint_row.column_names = ARRAY[
                        'dataset_version', 'task', 'source_group_key'
                    ]::text[] THEN
                        EXECUTE format(
                            'ALTER TABLE quality_evaluation_cases DROP CONSTRAINT %I',
                            constraint_row.conname
                        );
                    END IF;
                END LOOP;

                IF NOT EXISTS (
                    SELECT 1
                    FROM pg_constraint constraint_entry
                    WHERE constraint_entry.conrelid = 'quality_evaluation_cases'::regclass
                      AND constraint_entry.contype = 'u'
                      AND ARRAY(
                          SELECT attribute_entry.attname::text
                          FROM unnest(constraint_entry.conkey) WITH ORDINALITY AS key_entry(attnum, ordinality)
                          JOIN pg_attribute attribute_entry
                            ON attribute_entry.attrelid = constraint_entry.conrelid
                           AND attribute_entry.attnum = key_entry.attnum
                          ORDER BY key_entry.ordinality
                      ) = ARRAY[
                          'dataset_version', 'system_version', 'task', 'source_group_key'
                      ]::text[]
                ) THEN
                    ALTER TABLE quality_evaluation_cases
                        ADD CONSTRAINT quality_evaluation_cases_system_group_unique
                        UNIQUE (dataset_version, system_version, task, source_group_key);
                END IF;
            END $$;
            DO $$
            BEGIN
                IF EXISTS (
                    SELECT 1
                    FROM quality_evaluation_cases evaluation_case
                    JOIN quality_evaluation_split_assignments split_assignment
                      ON split_assignment.dataset_version = evaluation_case.dataset_version
                     AND split_assignment.task = evaluation_case.task
                     AND split_assignment.source_group_key = evaluation_case.source_group_key
                    WHERE split_assignment.dataset_split <> evaluation_case.dataset_split
                ) OR EXISTS (
                    SELECT 1
                    FROM quality_evaluation_cases
                    GROUP BY dataset_version, task, source_group_key
                    HAVING COUNT(DISTINCT dataset_split) > 1
                ) THEN
                    RAISE EXCEPTION 'Existing evaluation cases conflict with the immutable source-group split assignment';
                END IF;
            END $$;
            INSERT INTO quality_evaluation_split_assignments (
                dataset_version, task, source_group_key, dataset_split
            )
            SELECT dataset_version, task, source_group_key, dataset_split
            FROM quality_evaluation_cases
            ON CONFLICT (dataset_version, task, source_group_key) DO NOTHING;
            CREATE INDEX IF NOT EXISTS idx_quality_evaluation_queue
                ON quality_evaluation_cases (status, task, created_at);
            CREATE INDEX IF NOT EXISTS idx_quality_evaluation_dataset
                ON quality_evaluation_cases (dataset_version, task, status);
            CREATE TABLE IF NOT EXISTS quality_evaluation_case_events (
                id BIGSERIAL PRIMARY KEY,
                case_id BIGINT NOT NULL REFERENCES quality_evaluation_cases(id) ON DELETE CASCADE,
                action VARCHAR(24) NOT NULL
                    CHECK (action IN ('ANNOTATE', 'ADJUDICATED', 'UNCERTAIN')),
                label JSONB,
                note TEXT,
                reviewer_id INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
                reviewer_email TEXT,
                created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS idx_quality_evaluation_case_events
                ON quality_evaluation_case_events (case_id, created_at, id);
        """)
        print("- Created human-adjudicated quality evaluation tables")

        # 7. graph_outbox (Transactional Outbox Pattern for Neo4j mutations)
        cursor.execute("""
            CREATE TABLE IF NOT EXISTS graph_outbox (
                id SERIAL PRIMARY KEY,
                claim_id VARCHAR(255) NOT NULL,
                decision VARCHAR(50) NOT NULL,
                note TEXT,
                created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                processed BOOLEAN DEFAULT FALSE
            );
        """)
        print("- Created graph_outbox table")

        # CREATE TABLE IF NOT EXISTS does not repair tables already created by older
        # bootstraps, so keep these additive migrations in the shared setup path.
        cursor.execute("""
            ALTER TABLE raw_urls
                ADD COLUMN IF NOT EXISTS archive_url TEXT;
            ALTER TABLE raw_articles
                ADD COLUMN IF NOT EXISTS content_sha256 TEXT,
                ADD COLUMN IF NOT EXISTS snapshot_path TEXT,
                ADD COLUMN IF NOT EXISTS metadata JSONB,
                ADD COLUMN IF NOT EXISTS extraction_attempts INTEGER DEFAULT 0;
            ALTER TABLE extracted_claims
                ADD COLUMN IF NOT EXISTS claim_statement TEXT,
                ADD COLUMN IF NOT EXISTS is_verifiable BOOLEAN,
                ADD COLUMN IF NOT EXISTS article_incorporated BOOLEAN DEFAULT FALSE,
                ADD COLUMN IF NOT EXISTS enrichment_target_neo4j_id TEXT,
                ADD COLUMN IF NOT EXISTS investigation_id INTEGER REFERENCES investigations(id) ON DELETE CASCADE,
                ADD COLUMN IF NOT EXISTS model_version VARCHAR(255),
                ADD COLUMN IF NOT EXISTS prompt_version VARCHAR(255);
            ALTER TABLE claim_provenance
                ADD COLUMN IF NOT EXISTS internet_original_date TIMESTAMP WITH TIME ZONE,
                ADD COLUMN IF NOT EXISTS internet_original_url TEXT,
                ADD COLUMN IF NOT EXISTS is_our_source_original BOOLEAN,
                ADD COLUMN IF NOT EXISTS evolution_processed_at TIMESTAMP WITH TIME ZONE,
                ADD COLUMN IF NOT EXISTS stance_method VARCHAR(64),
                ADD COLUMN IF NOT EXISTS stance_model_version VARCHAR(255),
                ADD COLUMN IF NOT EXISTS stance_prompt_version VARCHAR(255),
                ADD COLUMN IF NOT EXISTS stance_assessed_at TIMESTAMP WITH TIME ZONE;
        """)

        print("PostgreSQL schema setup complete!")
    except psycopg2.Error as e:
        print(f"PostgreSQL schema setup failed: {e}")
        raise
    finally:
        try:
            if cursor is not None:
                cursor.close()
        finally:
            if conn is not None:
                conn.close()

if __name__ == "__main__":
    setup_postgres_schema()
