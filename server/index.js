/**
 * Living Truth Graph — Express API Server
 *
 * Endpoints:
 *   GET  /api/health                      — Health check
 *   GET  /api/search?q=...                — Entity/Claim search
 *   GET  /api/entity/:name                — All claims for an entity
 *   GET  /api/claim/:id                   — Single claim + evidence + provenance
 *   GET  /api/timeline/:subject/:predicate — Full truth timeline for a claim type
 *   GET  /api/contradictions              — All open DISPUTED / Controversy nodes
 *   GET  /api/contradiction/:id           — Single controversy with competing claims
 *   GET  /api/human-review                — Queue of HUMAN_REVIEW claims (paginated)
 *   POST /api/human-review/:id/resolve    — Resolve a HUMAN_REVIEW claim
 *   GET  /api/sources                     — Source trust rankings
 *   GET  /api/stats                       — Graph statistics
 */

const express = require('express');
const cors = require('cors');
const dotenv = require('dotenv');
const neo4j = require('neo4j-driver');
const { Pool } = require('pg');
const cookieParser = require('cookie-parser');
const helmet = require('helmet');
const fs = require('fs');
const path = require('path');
if (process.env.NODE_ENV !== 'production') {
    dotenv.config({ path: path.join(__dirname, '../ai_engine/.env') });
}
const authModule = require('./routes/auth');
const graphRoutes = require('./routes/graph');

const MIGRATION_ADVISORY_LOCK_KEY = 1234567890;

const app = express();
const PORT = process.env.PORT || 4000;
const configuredOrigins = (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map(origin => origin.trim())
    .filter(Boolean);
const allowedOrigins = new Set(configuredOrigins.length
    ? configuredOrigins
    : process.env.NODE_ENV === 'production'
        ? []
        : [
            'http://localhost:5173',
            'http://127.0.0.1:5173',
            'http://localhost:3000',
            'http://localhost:5000',
        ]);
if (process.env.NODE_ENV === 'production' && allowedOrigins.size === 0) {
    throw new Error('ALLOWED_ORIGINS must contain at least one trusted frontend origin in production');
}

// ─── Middleware ──────────────────────────────────────────────────────────────
app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'"],
            styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
            imgSrc: ["'self'", "data:", "blob:"],
            connectSrc: ["'self'"],
            fontSrc: ["'self'", "https://fonts.gstatic.com"],
            objectSrc: ["'none'"],
            upgradeInsecureRequests: [],
        }
    },
    crossOriginResourcePolicy: { policy: "cross-origin" }
}));
app.use(cors({
    origin: (origin, callback) => callback(null, !origin || allowedOrigins.has(origin)),
    credentials: true
}));
app.use(express.json({ limit: '10mb' })); // Increased for Base64 image uploads
app.use(cookieParser());
app.use((req, res, next) => {
    const origin = req.get('origin');
    const unsafeMethod = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    if (origin && allowedOrigins.size > 0 && !allowedOrigins.has(origin)) {
        return res.status(403).json({ error: 'Request origin is not allowed' });
    }
    if (unsafeMethod && req.cookies?.token && (!origin || !allowedOrigins.has(origin))) {
        return res.status(403).json({ error: 'Cookie-authenticated requests require a trusted origin' });
    }
    return next();
});

// ─── Database Connections ────────────────────────────────────────────────────
const neo4jDriver = neo4j.driver(
    process.env.NEO4J_URI,
    neo4j.auth.basic(process.env.NEO4J_USER, process.env.NEO4J_PASSWORD)
);

const pgPool = new Pool({ connectionString: process.env.DATABASE_URL });

// Make drivers available to routes
app.locals.neo4j = neo4jDriver;
app.locals.pgPool = pgPool;

// ─── Database Migrations ─────────────────────────────────────────────────────
// On first boot or after reset, ensures all required tables exist
async function runMigrations() {
    const client = await pgPool.connect();
    try {
        console.log('[Migrations] Acquiring advisory lock...');
        await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_ADVISORY_LOCK_KEY]);
        console.log('[Migrations] Advisory lock acquired');

        console.log('[Migrations] Checking database state...');
        
        // Check if extracted_claims table exists
        const tableCheck = await client.query(
            `SELECT EXISTS (
                SELECT 1 FROM information_schema.tables 
                WHERE table_name = 'extracted_claims'
            );`
        );
        
        const needsFullSetup = !tableCheck.rows[0].exists;
        
        if (needsFullSetup) {
            console.log('[Migrations] ⚠️  Schema incomplete. Running full setup...');
            
            // Enable pgvector
            console.log('[Migrations] Enabling pgvector...');
            await client.query('CREATE EXTENSION IF NOT EXISTS vector;');
            
            // 1. sources
            await client.query(`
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
            `);
            
            // 2. raw_urls
            await client.query(`
                CREATE TABLE IF NOT EXISTS raw_urls (
                    id SERIAL PRIMARY KEY,
                    source_id INTEGER REFERENCES sources(id) ON DELETE CASCADE,
                    url TEXT NOT NULL,
                    metadata JSONB,
                    status TEXT DEFAULT 'PENDING_SCRAPE',
                    ingested_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                );
            `);
            
            // 3. raw_articles
            await client.query(`
                CREATE TABLE IF NOT EXISTS raw_articles (
                    id SERIAL PRIMARY KEY,
                    url_id INTEGER REFERENCES raw_urls(id) ON DELETE CASCADE,
                    title TEXT,
                    author TEXT,
                    publish_date TIMESTAMP WITH TIME ZONE,
                    raw_text TEXT NOT NULL,
                    status TEXT DEFAULT 'PENDING_EXTRACTION',
                    scraped_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                    content_sha256 TEXT,
                    snapshot_path TEXT,
                    metadata JSONB
                );
            `);
            
            // 4. article_categories
            await client.query(`
                CREATE TABLE IF NOT EXISTS article_categories (
                    id SERIAL PRIMARY KEY,
                    article_id INTEGER REFERENCES raw_articles(id) ON DELETE CASCADE,
                    embedding VECTOR(768),
                    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                );
            `);
            
            // Index for embeddings
            await client.query(`
                CREATE INDEX IF NOT EXISTS article_categories_embedding_idx 
                ON article_categories USING hnsw (embedding vector_cosine_ops);
            `);
            
            // 4b. media_provenance
            await client.query(`
                CREATE TABLE IF NOT EXISTS media_provenance (
                    id SERIAL PRIMARY KEY,
                    raw_article_id INTEGER REFERENCES raw_articles(id) ON DELETE SET NULL,
                    media_url TEXT NOT NULL,
                    phash TEXT,
                    clip_embedding VECTOR(768),
                    synthetic_probability FLOAT
                );
            `);
            
            await client.query(`
                CREATE INDEX IF NOT EXISTS media_provenance_clip_idx 
                ON media_provenance USING hnsw (clip_embedding vector_cosine_ops);
            `);
            
            // 5. extracted_claims
            await client.query(`
                CREATE TABLE IF NOT EXISTS extracted_claims (
                    id SERIAL PRIMARY KEY,
                    article_id INTEGER REFERENCES raw_articles(id) ON DELETE CASCADE,
                    subject TEXT NOT NULL,
                    predicate TEXT NOT NULL,
                    object_entity TEXT NOT NULL,
                    quote_context TEXT,
                    extraction_confidence FLOAT,
                    epistemic_score FLOAT DEFAULT NULL,
                    temporal_anchor VARCHAR(255),
                    spatial_anchor VARCHAR(255),
                    spo_fingerprint VARCHAR(255),
                    pipeline_stage VARCHAR(50) DEFAULT 'STAGE_4_RESOLUTION',
                    status VARCHAR(50) DEFAULT 'PROCESSING',
                    lifecycle VARCHAR(50) DEFAULT 'ACTIVE',
                    resolution_started_at TIMESTAMP WITH TIME ZONE,
                    valid_from TIMESTAMP WITH TIME ZONE,
                    valid_until TIMESTAMP WITH TIME ZONE,
                    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                );
            `);
            
            // Indexes on claims
            await client.query(`
                CREATE INDEX IF NOT EXISTS idx_claims_status ON extracted_claims(status);
            `);
            await client.query(`
                CREATE INDEX IF NOT EXISTS idx_claims_spo ON extracted_claims(spo_fingerprint);
            `);
            
            // 6. claim_provenance (for human review tracking)
            await client.query(`
                CREATE TABLE IF NOT EXISTS claim_provenance (
                    id SERIAL PRIMARY KEY,
                    claim_id INTEGER,
                    neo4j_stance VARCHAR(50),
                    neo4j_matched_claim_id VARCHAR(255),
                    neo4j_similarity FLOAT,
                    internet_original_source TEXT,
                    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                );
            `);
            
            // 7. auth_users (for authentication)
            await client.query(`
                CREATE TABLE IF NOT EXISTS auth_users (
                    id SERIAL PRIMARY KEY,
                    email TEXT UNIQUE NOT NULL,
                    password_hash TEXT NOT NULL,
                    role VARCHAR(50) DEFAULT 'reviewer',
                    is_active BOOLEAN NOT NULL DEFAULT TRUE,
                    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                );
            `);
            
            // 8. auth_invites (for user onboarding)
            await client.query(`
                CREATE TABLE IF NOT EXISTS auth_invites (
                    id SERIAL PRIMARY KEY,
                    token TEXT UNIQUE NOT NULL,
                    expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
                    created_by_user_id INTEGER REFERENCES auth_users(id),
                    used BOOLEAN DEFAULT FALSE,
                    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
                );
            `);
            
            console.log('[Migrations] ✓ All core tables created');
        } else {
            console.log('[Migrations] ✓ Schema exists, skipping full setup');
        }

        // Repair partial/legacy schemas even when extracted_claims already exists.
        await client.query('CREATE EXTENSION IF NOT EXISTS vector;');
        await client.query(`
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
            CREATE TABLE IF NOT EXISTS raw_urls (
                id SERIAL PRIMARY KEY,
                source_id INTEGER REFERENCES sources(id) ON DELETE CASCADE,
                url TEXT NOT NULL,
                metadata JSONB,
                status TEXT DEFAULT 'PENDING_SCRAPE',
                ingested_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS raw_articles (
                id SERIAL PRIMARY KEY,
                url_id INTEGER REFERENCES raw_urls(id) ON DELETE CASCADE,
                title TEXT,
                author TEXT,
                publish_date TIMESTAMP WITH TIME ZONE,
                raw_text TEXT NOT NULL,
                status TEXT DEFAULT 'PENDING_EXTRACTION',
                scraped_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS article_categories (
                id SERIAL PRIMARY KEY,
                article_id INTEGER REFERENCES raw_articles(id) ON DELETE CASCADE,
                embedding VECTOR(768),
                created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS article_categories_embedding_idx
                ON article_categories USING hnsw (embedding vector_cosine_ops);
            CREATE TABLE IF NOT EXISTS auth_users (
                id SERIAL PRIMARY KEY,
                email TEXT UNIQUE NOT NULL,
                password_hash TEXT NOT NULL,
                role VARCHAR(50) DEFAULT 'reviewer',
                created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS auth_invites (
                id SERIAL PRIMARY KEY,
                token TEXT UNIQUE NOT NULL,
                expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
                created_by_user_id INTEGER REFERENCES auth_users(id),
                used BOOLEAN DEFAULT FALSE,
                created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS claim_provenance (
                id SERIAL PRIMARY KEY,
                claim_id INTEGER,
                neo4j_stance VARCHAR(50),
                neo4j_matched_claim_id VARCHAR(255),
                neo4j_similarity FLOAT,
                internet_original_source TEXT,
                created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
            );
        `);

        await client.query(`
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
        `);

        await client.query(`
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
            CREATE INDEX IF NOT EXISTS idx_project_memberships_user
                ON project_memberships (user_id, project_id);
            CREATE INDEX IF NOT EXISTS idx_auth_invites_project
                ON auth_invites (project_id, expires_at) WHERE used = FALSE;
        `);

        // system_settings for storing dynamic UI configurations (like external API URLs)
        console.log('[Migrations] Ensuring system_settings table...');
        await client.query(`
            CREATE TABLE IF NOT EXISTS system_settings (
                key VARCHAR(255) PRIMARY KEY,
                value TEXT NOT NULL,
                updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
            );
        `);

        await client.query(`
            CREATE OR REPLACE FUNCTION notify_claim_committed() 
            RETURNS trigger AS $$
            BEGIN
                IF NEW.status = 'GRAPH_COMMITTED' AND (OLD.status IS NULL OR OLD.status != 'GRAPH_COMMITTED') THEN
                    PERFORM pg_notify('claim_committed', row_to_json(NEW)::text);
                END IF;
                RETURN NEW;
            END;
            $$ LANGUAGE plpgsql;
        `);
        
        await client.query(`
            DROP TRIGGER IF EXISTS trigger_claim_committed ON extracted_claims;
            CREATE TRIGGER trigger_claim_committed
            AFTER UPDATE ON extracted_claims
            FOR EACH ROW
            EXECUTE FUNCTION notify_claim_committed();
        `);

        // Always ensure graph_outbox exists (needed for outbox worker)
        console.log('[Migrations] Ensuring graph_outbox table...');
        await client.query(`
            CREATE TABLE IF NOT EXISTS graph_outbox (
                id SERIAL PRIMARY KEY,
                claim_id VARCHAR(255) NOT NULL,
                decision VARCHAR(50) NOT NULL,
                note TEXT,
                created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                processed BOOLEAN DEFAULT FALSE
            );
        `);
        
        console.log('[Migrations] ✓ graph_outbox ready');
        await client.query(`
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
        `);

        await client.query(`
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
        `);

        await client.query(`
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
        `);

        // ── OSINT Investigator Tables ─────────────────────────────────────────
        // investigations: one row per long-running investigation session
        // investigation_leads: the priority queue of entities yet to be explored
        // These tables are additive and do NOT alter any existing columns.
        console.log('[Migrations] Ensuring OSINT investigations tables...');
        await client.query(`
            CREATE TABLE IF NOT EXISTS investigations (
                id SERIAL PRIMARY KEY,
                target TEXT NOT NULL,
                goal_type VARCHAR(50) DEFAULT 'PROFILING',
                -- PROFILING | EXHAUSTIVE_COLLECTION | INFRASTRUCTURE | FINANCIAL
                status VARCHAR(20) DEFAULT 'ACTIVE',
                -- ACTIVE | PAUSED | COMPLETED | FAILED
                findings JSONB DEFAULT '{}',
                -- Running summary: {answer, key_entities, confidence, novel_count}
                max_leads INTEGER DEFAULT 500,
                max_days INTEGER DEFAULT 14,
                concurrent_agents INTEGER DEFAULT 5,
                leads_explored INTEGER DEFAULT 0,
                novel_discoveries INTEGER DEFAULT 0,
                created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                completed_at TIMESTAMP WITH TIME ZONE
            );
        `);
        await client.query(`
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
            CREATE INDEX IF NOT EXISTS idx_investigations_project_scope
                ON investigations (organization_id, project_id, created_at DESC);
        `);

        await client.query(`
            CREATE TABLE IF NOT EXISTS investigation_leads (
                id SERIAL PRIMARY KEY,
                investigation_id INTEGER NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
                entity_name TEXT NOT NULL,
                lead_type VARCHAR(50) DEFAULT 'GENERAL',
                -- GENERAL | EMAIL | IP | DOMAIN | WALLET | PERSON | ORGANISATION
                priority INTEGER DEFAULT 50,
                -- 0-100, higher is explored first
                status VARCHAR(20) DEFAULT 'PENDING',
                -- PENDING | CLAIMED | EXPLORED | IRRELEVANT
                claimed_at TIMESTAMP WITH TIME ZONE,
                explored_at TIMESTAMP WITH TIME ZONE,
                search_attempts INTEGER NOT NULL DEFAULT 0,
                next_search_at TIMESTAMP WITH TIME ZONE,
                last_search_error TEXT,
                sub_leads_generated INTEGER DEFAULT 0,
                created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
                UNIQUE (investigation_id, entity_name)
            );
        `);

        await client.query(`
            CREATE INDEX IF NOT EXISTS idx_inv_leads_lookup
            ON investigation_leads (investigation_id, status, priority DESC);
        `);

        // Additive pipeline migrations shared with the Python stage bootstraps.
        await client.query(`
            ALTER TABLE sources
                ADD COLUMN IF NOT EXISTS source_type VARCHAR(32) NOT NULL DEFAULT 'UNKNOWN',
                ADD COLUMN IF NOT EXISTS anchor_type VARCHAR(32) NOT NULL DEFAULT 'NONE',
                ADD COLUMN IF NOT EXISTS source_origin_key TEXT,
                ADD COLUMN IF NOT EXISTS classification_reviewed BOOLEAN NOT NULL DEFAULT FALSE;
            CREATE INDEX IF NOT EXISTS idx_sources_origin_key
                ON sources (source_origin_key);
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
            ALTER TABLE raw_urls
                ADD COLUMN IF NOT EXISTS archive_url TEXT;
            ALTER TABLE extracted_claims
                ADD COLUMN IF NOT EXISTS resolution_started_at TIMESTAMP WITH TIME ZONE,
                ADD COLUMN IF NOT EXISTS last_revalidated_at TIMESTAMP WITH TIME ZONE;
            ALTER TABLE investigation_leads
                ADD COLUMN IF NOT EXISTS search_attempts INTEGER NOT NULL DEFAULT 0,
                ADD COLUMN IF NOT EXISTS next_search_at TIMESTAMP WITH TIME ZONE,
                ADD COLUMN IF NOT EXISTS last_search_error TEXT;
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
                ADD COLUMN IF NOT EXISTS ai_metadata JSONB,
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
            CREATE UNIQUE INDEX IF NOT EXISTS claim_provenance_claim_id_unique
                ON claim_provenance (claim_id);
            CREATE INDEX IF NOT EXISTS idx_raw_articles_sha256
                ON raw_articles (content_sha256);
            CREATE INDEX IF NOT EXISTS idx_claims_subject_lower
                ON extracted_claims (LOWER(subject));
            CREATE INDEX IF NOT EXISTS idx_claims_object_lower
                ON extracted_claims (LOWER(object_entity));
        `);

        await client.query(`
            CREATE TABLE IF NOT EXISTS article_extraction_progress (
                article_id INTEGER PRIMARY KEY REFERENCES raw_articles(id) ON DELETE CASCADE,
                total_chunks INTEGER DEFAULT 0,
                last_completed_chunk INTEGER DEFAULT -1,
                last_error TEXT,
                updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS media_provenance (
                id SERIAL PRIMARY KEY,
                raw_article_id INTEGER REFERENCES raw_articles(id) ON DELETE SET NULL,
                media_url TEXT NOT NULL,
                phash VARCHAR(64),
                clip_embedding VECTOR(768),
                synthetic_probability FLOAT,
                discovered_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
            );
            ALTER TABLE media_provenance
                ADD COLUMN IF NOT EXISTS claim_id INTEGER REFERENCES extracted_claims(id) ON DELETE SET NULL,
                ADD COLUMN IF NOT EXISTS discovered_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP;
            ALTER TABLE media_provenance
                ALTER COLUMN synthetic_probability DROP DEFAULT;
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
            ALTER TABLE claim_corroborations
                ADD COLUMN IF NOT EXISTS source_id INTEGER REFERENCES sources(id) ON DELETE SET NULL,
                ADD COLUMN IF NOT EXISTS evidence_url TEXT,
                ADD COLUMN IF NOT EXISTS evidence_source TEXT;
            CREATE UNIQUE INDEX IF NOT EXISTS idx_claim_corroborations_evidence_url
                ON claim_corroborations (claim_id, evidence_url)
                WHERE evidence_url IS NOT NULL;
            CREATE INDEX IF NOT EXISTS idx_claim_corroborations_claim
                ON claim_corroborations (claim_id);
            CREATE INDEX IF NOT EXISTS idx_media_provenance_clip
                ON media_provenance USING hnsw (clip_embedding vector_cosine_ops);
        `);

        console.log('[Migrations] ✓ OSINT investigation tables ready');
        console.log('[Migrations] ✓ All migrations complete');
    } catch (err) {
        console.error('[Migrations] ✗ ERROR:', err.message);
        console.error(err);
        throw err;
    } finally {
        try {
            await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_ADVISORY_LOCK_KEY]);
            console.log('[Migrations] Advisory lock released');
        } catch (unlockErr) {
            console.error('[Migrations] Failed to release advisory lock:', unlockErr.message);
        }
        client.release();
    }

    // ─── Neo4j Schema Setup ───────────────────────────────────────────────────
    try {
        const session = neo4jDriver.session();
        try {
            console.log('[Neo4j] Setting up constraints...');
            
            // Entity constraint
            try {
                await session.run(`
                    CREATE CONSTRAINT entity_id IF NOT EXISTS FOR (e:Entity) REQUIRE e.id IS UNIQUE
                `);
            } catch (e) {
                // Constraint might already exist, ignore
            }
            
            // Claim constraint
            try {
                await session.run(`
                    CREATE CONSTRAINT claim_id IF NOT EXISTS FOR (c:Claim) REQUIRE c.id IS UNIQUE
                `);
            } catch (e) {
                // Constraint might already exist, ignore
            }
            
            // Source constraint
            try {
                await session.run(`
                    CREATE CONSTRAINT source_url IF NOT EXISTS FOR (s:Source) REQUIRE s.url IS UNIQUE
                `);
            } catch (e) {
                // Constraint might already exist, ignore
            }
            
            // Indexes
            await session.run(`CREATE INDEX entity_name_idx IF NOT EXISTS FOR (e:Entity) ON (e.name)`);
            await session.run(`CREATE INDEX claim_epistemic_idx IF NOT EXISTS FOR (c:Claim) ON (c.epistemic_score)`);
            
            // Debunking Indexes
            await session.run(`CREATE INDEX claim_verdict_idx IF NOT EXISTS FOR (c:Claim) ON (c.verdict)`);
            await session.run(`CREATE INDEX controversy_subject_predicate_idx IF NOT EXISTS FOR (cv:Controversy) ON (cv.subject, cv.predicate)`);
            await session.run(`CREATE INDEX controversy_open_idx IF NOT EXISTS FOR (cv:Controversy) ON (cv.open)`);
            await session.run(`CREATE INDEX controversy_resolved_idx IF NOT EXISTS FOR (cv:Controversy) ON (cv.resolved)`);
            
            // Neo4j 5.x HNSW vector index for claim embeddings
            // Enables db.index.vector.queryNodes() in 5_resolution.py (single round-trip vs Python cosine loop)
            try {
                await session.run(`
                    CREATE VECTOR INDEX claim_embedding_idx IF NOT EXISTS
                    FOR (c:Claim) ON c.embedding
                    OPTIONS {indexConfig: {
                        \`vector.dimensions\`: 768,
                        \`vector.similarity_function\`: 'cosine'
                    }}
                `);
            } catch (e) {
                // Older Neo4j version or index already exists — non-fatal
                console.log('[Neo4j] Vector index skipped (may need Neo4j 5.11+):', e.message);
            }
            
            console.log('[Neo4j] ✓ Schema ready');
        } finally {
            await session.close();
        }
    } catch (err) {
        console.error('[Neo4j] ✗ ERROR:', err.message);
        // Don't fatal - Neo4j might just be slow, server can still work
    }
}

// ─── Routes ─────────────────────────────────────────────────────────────────
app.use('/api/auth', authModule.router);
app.use('/api', graphRoutes);

const b2bRoutes = require('./routes/b2b');
app.use('/api/v1/b2b', b2bRoutes);

const developerRoutes = require('./routes/developer');
app.use('/api/developer', developerRoutes);

const mediaRoutes = require('./routes/media');
app.use('/api/media', mediaRoutes);

const ingestRoutes = require('./routes/ingest');
app.use('/api/ingest', ingestRoutes);

const investigationsRoutes = require('./routes/investigations');
app.use('/api/investigations', investigationsRoutes);

const calibrationRoutes = require('./routes/calibration');
app.use('/api/calibration', calibrationRoutes);


app.get('/api/health', async (req, res) => {
    try {
        const session = neo4jDriver.session();
        await session.run('RETURN 1');
        await session.close();
        const pgClient = await pgPool.connect();
        pgClient.release();
        res.json({
            status: 'ok', neo4j: 'connected', postgres: 'connected',
            timestamp: new Date().toISOString()
        });
    } catch (e) {
        res.status(503).json({ status: 'error', message: e.message });
    }
});

// ─── Frontend Static Assets ──────────────────────────────────────────────────
const clientDistPath = path.join(__dirname, '../client/dist');
app.use(express.static(clientDistPath, { index: false })); // don't auto-serve index.html

// Helper to inject SSR metadata into index.html
const serveSSR = async (req, res, fetchMeta) => {
    try {
        const indexPath = path.join(clientDistPath, 'index.html');
        if (!fs.existsSync(indexPath)) return res.status(404).send('Frontend not built. Run npm run build in client.');

        let html = fs.readFileSync(indexPath, 'utf8');
        const meta = await fetchMeta(req);

        if (meta) {
            const ogTags = `
                <title>${meta.title}</title>
                <meta property="og:title" content="${meta.title}">
                <meta property="og:description" content="${meta.description}">
                <meta name="description" content="${meta.description}">
                <meta property="og:type" content="website">
                <meta name="twitter:card" content="summary_large_image">
            `;
            html = html.replace('</head>', `${ogTags}</head>`);
        }
        res.send(html);
    } catch (err) {
        console.error('SSR Error:', err);
        res.sendFile(path.join(clientDistPath, 'index.html'));
    }
};

// Intercept specific routes for OpenGraph insertion
app.get('/entity/:slug', async (req, res) => {
    await serveSSR(req, res, async (req) => {
        const session = neo4jDriver.session();
        try {
            const result = await session.run(
                'MATCH (e:Entity) WHERE toLower(e.name) = toLower($slug) RETURN e.name AS name, e.mention_count AS mentions LIMIT 1',
                { slug: decodeURIComponent(req.params.slug) }
            );
            if (result.records.length > 0) {
                const name = result.records[0].get('name');
                const mentions = result.records[0].get('mentions')?.toNumber() || 0;
                return {
                    title: `Explore '${name}' on Truth`,
                    description: `Discover the interconnected facts, claims, and sources surrounding ${name} (${mentions} mentions).`
                };
            }
        } finally {
            await session.close();
        }
        return null;
    });
});

app.get('/claim/:id', async (req, res) => {
    await serveSSR(req, res, async (req) => {
        const session = neo4jDriver.session();
        try {
            const result = await session.run(
                'MATCH (c:Claim {id: $id}) RETURN c.subject AS subj, c.predicate AS pred, c.object AS obj, c.epistemic_score AS score',
                { id: req.params.id }
            );
            if (result.records.length > 0) {
                const rec = result.records[0];
                const stmt = `${rec.get('subj')} ${rec.get('pred').replace(/_/g, ' ').toLowerCase()} ${rec.get('obj')}`;
                const score = Math.round(rec.get('score') * 100);
                return {
                    title: `Fact Check: ${stmt}`,
                    description: `Truth Analysis: Verified with an epistemic confidence score of ${score}%. Explore the evidence and provenance.`
                };
            }
        } finally {
            await session.close();
        }
        return null;
    });
});

// ─── Catch-All for React Router ──────────────────────────────────────────────
app.use((req, res) => {
    res.sendFile(path.join(clientDistPath, 'index.html'));
});

// ─── Start ───────────────────────────────────────────────────────────────────
const { fork } = require('child_process');

(async () => {
    try {
        // Run migrations with a longer timeout for deploys and DDL operations
        const migrationPromise = runMigrations();
        const timeoutPromise = new Promise((_, reject) =>
            setTimeout(() => reject(new Error('Migrations timeout after 60s')), 60000)
        );
        await Promise.race([migrationPromise, timeoutPromise]);
    } catch (err) {
        console.error('[Truth API] Failed to run migrations:', err);
        process.exit(1);
    }

    const outboxWorker = fork(path.join(__dirname, 'outbox_worker.js'));

    outboxWorker.on('error', (err) => {
        console.error('[Truth API] Outbox Worker Error:', err);
    });

    const server = app.listen(PORT, '0.0.0.0', () => {
        console.log(`[Truth API] Running externally on port ${PORT}`);
        console.log(`[Truth API] Outbox Background Worker started.`);
    });
    
    // Attach WebSocket Firehose Handler
    const setupFirehose = require('./routes/firehose');
    const { wss, firehoseWorker } = setupFirehose(server, pgPool, allowedOrigins);

    process.on('exit', () => {
        neo4jDriver.close();
        pgPool.end();
        if (outboxWorker) outboxWorker.kill();
    });
})();
