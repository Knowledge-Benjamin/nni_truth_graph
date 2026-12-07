import psycopg2
import os
from dotenv import load_dotenv

load_dotenv(os.path.join(os.path.dirname(__file__), '../../ai_engine/.env'))
conn = psycopg2.connect(os.getenv('DATABASE_URL'))
conn.autocommit = True
cur = conn.cursor()

# Add UNIQUE constraint on claim_id so ON CONFLICT works
cur.execute("""
    CREATE UNIQUE INDEX IF NOT EXISTS claim_provenance_claim_id_unique
    ON claim_provenance (claim_id);
""")
print("Unique claim provenance index is ready.")

cur.close()
conn.close()
print("Done.")
