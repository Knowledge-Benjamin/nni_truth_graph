import os
import psycopg2
from dotenv import load_dotenv

load_dotenv(os.path.join(os.path.dirname(__file__), '../../ai_engine/.env'))


def migrate():
    database_url = os.getenv("DATABASE_URL")
    if not database_url:
        raise RuntimeError("DATABASE_URL is not set")

    with psycopg2.connect(database_url) as conn:
        with conn.cursor() as cur:
            cur.execute("""
                CREATE TABLE IF NOT EXISTS claim_provenance (
                    id SERIAL PRIMARY KEY,
                    claim_id INTEGER REFERENCES extracted_claims(id) ON DELETE CASCADE,
                    neo4j_stance VARCHAR(50),
                    neo4j_matched_claim_id VARCHAR(255),
                    neo4j_similarity FLOAT,
                    internet_original_source TEXT,
                    internet_original_date TIMESTAMPTZ,
                    internet_original_url TEXT,
                    is_our_source_original BOOLEAN,
                    evolution_processed_at TIMESTAMPTZ,
                    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
                );
            """)
            cur.execute("""
                ALTER TABLE claim_provenance
                    ADD COLUMN IF NOT EXISTS internet_original_url TEXT,
                    ADD COLUMN IF NOT EXISTS internet_original_source TEXT,
                    ADD COLUMN IF NOT EXISTS internet_original_date TIMESTAMPTZ,
                    ADD COLUMN IF NOT EXISTS is_our_source_original BOOLEAN,
                    ADD COLUMN IF NOT EXISTS neo4j_stance VARCHAR(50),
                    ADD COLUMN IF NOT EXISTS neo4j_matched_claim_id VARCHAR(255),
                    ADD COLUMN IF NOT EXISTS neo4j_similarity FLOAT,
                    ADD COLUMN IF NOT EXISTS evolution_processed_at TIMESTAMPTZ;
            """)
            cur.execute("""
                CREATE UNIQUE INDEX IF NOT EXISTS claim_provenance_claim_id_unique
                ON claim_provenance (claim_id);
            """)

    print("Claim provenance schema is ready.")


if __name__ == "__main__":
    migrate()
