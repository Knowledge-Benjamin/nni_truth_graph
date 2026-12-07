# pyre-ignore-all-errors
"""
Stage 9: Truth Evolution Engine

Runs continuously. For every GRAPH_COMMITTED claim that Stage 7 classified as
EVOLVES or CONTRADICTS, this engine:

EVOLVES path:
  1. Finds the older matching claim in Neo4j.
  2. Sets: valid_until = now, is_current = false, lifecycle = SUPERSEDED.
  3. Creates a (:SUPERSEDES {effective_date}) edge from new → old.
  4. Updates the PREDICATE edge: marks old one is_current=false.

CONTRADICTS path:
  1. Sets both claims' lifecycle = DISPUTED.
  2. Creates (:CONTRADICTS) edge between them.
  3. Routes unresolved claims to HUMAN_REVIEW without rewriting evidence confidence.

Source Trust Feedback (inline):
  After handling each evolution/contradiction, updates the source's
  epistemic_trust_score in PostgreSQL based on prediction accuracy.
"""

import os
import sys
import time
import psycopg2  # type: ignore
from datetime import datetime, timezone
from neo4j import GraphDatabase # type: ignore
from dotenv import load_dotenv # type: ignore

PROJECT_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '../../'))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

if hasattr(sys.stdout, 'reconfigure'):
    sys.stdout.reconfigure(encoding='utf-8')  # type: ignore

load_dotenv(dotenv_path=os.path.join(os.path.dirname(__file__), '../../ai_engine/.env'))

from ai_engine.core.logger import get_printer  # type: ignore
print = get_printer(9)  # Magenta

DATABASE_URL   = os.getenv("DATABASE_URL")
NEO4J_URI      = os.getenv("NEO4J_URI")
NEO4J_USER     = os.getenv("NEO4J_USER")
NEO4J_PASSWORD = os.getenv("NEO4J_PASSWORD")

neo4j_driver = GraphDatabase.driver(
    NEO4J_URI or "",
    auth=(NEO4J_USER or "", NEO4J_PASSWORD or "")
)
SLEEP_INTERVAL = 20  # seconds between sweeps


# ─────────────────────────────────────────────────────────────────────────────
# EVOLVES handler
# ─────────────────────────────────────────────────────────────────────────────

def handle_evolves(session, pg_cur, new_claim: dict, matched_id: str, similarity: float):
    """
    Retire the old claim and link new → old with SUPERSEDES.
    """
    now_iso = datetime.now(timezone.utc).isoformat()
    # 1. Retire old claim in Neo4j
    session.run("""
        MATCH (old:Claim {id: $old_id})
        SET old.valid_until  = datetime($now),
            old.is_current   = false,
            old.lifecycle    = 'SUPERSEDED'
        WITH old
        MATCH (new:Claim {id: $new_id})
        MERGE (new)-[r:SUPERSEDES]->(old)
        ON CREATE SET r.effective_date = datetime($now),
                      r.similarity = $sim
    """, old_id=str(matched_id), new_id=str(new_claim["id"]),
         now=now_iso, sim=float(similarity or 0))

    # 2. Retire only the old claim's PREDICATE edge.
    session.run("""
        MATCH (old:Claim {id: $old_id})-[:HAS_SUBJECT]->(s:Entity),
              (old)-[:HAS_OBJECT]->(o:Entity)
        MATCH (s)-[r:PREDICATE]->(o)
        WHERE r.type = old.predicate AND r.is_current = true
          AND (
              r.claim_id = old.id
              OR (r.claim_id IS NULL AND (r.claim_key = old.claim_key OR r.claim_key IS NULL))
          )
        SET r.is_current = false, r.valid_until = $now
    """, old_id=str(matched_id), now=now_iso)

    # 3. Mark old PG claim as SUPERSEDED
    pg_cur.execute("""
        UPDATE extracted_claims
        SET lifecycle   = 'SUPERSEDED',
            valid_until = %s
        WHERE id::text = %s
    """, (datetime.now(timezone.utc), str(matched_id)))

    print(f"    [EVOLVES] Claim {matched_id} retired. "
          f"Claim {new_claim['id']} is now ACTIVE truth.")

    # 4. Boost source trust (correctly predicted evolution)
    adjust_source_trust(pg_cur, new_claim.get("source_id"), +0.01)


# ─────────────────────────────────────────────────────────────────────────────
# ENRICHES handler
# ─────────────────────────────────────────────────────────────────────────────

def handle_enriches(session, pg_cur, new_claim: dict, matched_id: str):
    now_iso = datetime.now(timezone.utc).isoformat()

    # 1. Retire old claim in Neo4j
    session.run("""
        MATCH (old:Claim {id: $old_id})
        SET old.valid_until  = datetime($now),
            old.is_current   = false,
            old.lifecycle    = 'ENRICHED_BY'
    """, old_id=str(matched_id), now=now_iso)

    # 2. Retire only the old claim's PREDICATE edge.
    session.run("""
        MATCH (old:Claim {id: $old_id})-[:HAS_SUBJECT]->(s:Entity),
              (old)-[:HAS_OBJECT]->(o:Entity)
        MATCH (s)-[r:PREDICATE]->(o)
        WHERE r.type = old.predicate AND r.is_current = true
          AND (
              r.claim_id = old.id
              OR (r.claim_id IS NULL AND (r.claim_key = old.claim_key OR r.claim_key IS NULL))
          )
        SET r.is_current = false, r.valid_until = datetime($now)
    """, old_id=str(matched_id), now=now_iso)

    # 3. Mark old PG claim as ENRICHED_BY
    pg_cur.execute("""
        UPDATE extracted_claims
        SET lifecycle   = 'ENRICHED_BY',
            valid_until = %s
        WHERE id::text = %s
    """, (datetime.now(timezone.utc), str(matched_id)))

    print(f"    [ENRICHES] Claim {matched_id} enriched by {new_claim['id']}. Old retired.")

    # 4. Boost source trust (for providing better detail)
    adjust_source_trust(pg_cur, new_claim.get("source_id"), +0.01)


# ─────────────────────────────────────────────────────────────────────────────
# CONTRADICTS handler
# ─────────────────────────────────────────────────────────────────────────────

def handle_contradicts(session, pg_cur, new_claim: dict, matched_id: str):
    """Record the conflict; an already approved claim is not sent through review again."""
    now_iso = datetime.now(timezone.utc).isoformat()
    session.run("""
        MATCH (new:Claim {id: $new_id})
        MATCH (old:Claim {id: $old_id})
        SET new.lifecycle = 'DISPUTED',
            old.lifecycle = 'DISPUTED',
            new.is_current = false,
            old.is_current = false,
            new.valid_until = datetime($now),
            old.valid_until = datetime($now)
        MERGE (new)-[r:CONTRADICTS]->(old)
        ON CREATE SET r.detected_at = datetime($now)
        WITH new, old
        OPTIONAL MATCH (sn:Entity)<-[:HAS_SUBJECT]-(new)-[:HAS_OBJECT]->(on:Entity)
        OPTIONAL MATCH (so:Entity)<-[:HAS_SUBJECT]-(old)-[:HAS_OBJECT]->(oo:Entity)
        OPTIONAL MATCH (sn)-[rn:PREDICATE {type: new.predicate}]->(on)
        WHERE rn.claim_id = new.id OR rn.claim_id IS NULL
        OPTIONAL MATCH (so)-[ro:PREDICATE {type: old.predicate}]->(oo)
        WHERE ro.claim_id = old.id OR ro.claim_id IS NULL
        SET rn.is_current = false, rn.valid_until = datetime($now),
            ro.is_current = false, ro.valid_until = datetime($now)
    """, new_id=str(new_claim["id"]), old_id=str(matched_id), now=now_iso)

    session.run("""
        MERGE (cv:Controversy {subject: $subject, predicate: $predicate})
          ON CREATE SET cv.created_at  = datetime($now),
                        cv.claim_count = 0,
                        cv.open        = true,
                        cv.resolved    = false,
                        cv.verdict     = 'HUMAN_REVIEW_PENDING'
          ON MATCH  SET cv.updated_at = datetime($now)
        WITH cv
        MATCH (new:Claim {id: $new_id})
        MATCH (old:Claim {id: $old_id})
        MERGE (cv)-[:INCLUDES {role: 'DISPUTED'}]->(new)
        MERGE (cv)-[:INCLUDES {role: 'DISPUTED'}]->(old)
        WITH cv
        OPTIONAL MATCH (cv)-[:INCLUDES]->(included:Claim)
        WITH cv, count(DISTINCT included) AS included_count
        SET cv.claim_count = included_count
    """, subject=new_claim["subject"], predicate=new_claim["predicate"],
         now=now_iso, new_id=str(new_claim["id"]), old_id=str(matched_id))

    pg_cur.execute("""
        UPDATE extracted_claims
        SET status = CASE
                WHEN id = %s AND %s THEN status
                ELSE 'HUMAN_REVIEW'
            END,
            lifecycle = 'DISPUTED'
        WHERE id = %s OR id::text = %s
    """, (
        new_claim["id"],
        new_claim.get("human_review_approved") is True,
        new_claim["id"],
        str(matched_id),
    ))
    if new_claim.get("human_review_approved") is True:
        print(
            f"    [CONTRADICTS] Claims {new_claim['id']} & {matched_id} → DISPUTED; "
            f"claim {new_claim['id']} remains graph committed."
        )
    else:
        print(f"    [CONTRADICTS] Claims {new_claim['id']} & {matched_id} → HUMAN_REVIEW.")


# ─────────────────────────────────────────────────────────────────────────────
# SOURCE TRUST FEEDBACK
# ─────────────────────────────────────────────────────────────────────────────

def adjust_source_trust(pg_cur, source_id, delta: float):
    """
    Clamp trust to [0.0, 1.0] after applying delta.
    Prescribed thresholds:
      RETRACTED claim      → -0.05
      CORROBORATED (5x)   → +0.02
      EVOLVES correct     → +0.01
    """
    if source_id is None:
        return
    pg_cur.execute("""
        UPDATE sources
        SET epistemic_trust_score = LEAST(1.0, GREATEST(0.0,
              epistemic_trust_score + %s)),
            trust_updated_at = CURRENT_TIMESTAMP
        WHERE id = %s
    """, (delta, source_id))


def handle_retracted(session, pg_cur, claim_id: int, source_id: int):
    """
    When a source officially retracts a claim — called externally from
    the Human Review API after a reviewer marks a claim RETRACTED.
    """
    session.run("""
        MATCH (c:Claim {id: $claim_id})
        SET c.lifecycle    = 'RETRACTED',
            c.is_current   = false,
            c.valid_until  = datetime()
        WITH c
        MERGE (c)-[:RETRACTED {retracted_at: datetime()}]->(:RetractedFlag)
    """, claim_id=str(claim_id))

    pg_cur.execute("""
        UPDATE extracted_claims
        SET lifecycle = 'RETRACTED', valid_until = CURRENT_TIMESTAMP,
            status = 'RETRACTED'
        WHERE id = %s
    """, (claim_id,))

    # Heavy source trust penalty for retracted content
    adjust_source_trust(pg_cur, source_id, -0.05)
    print(f"    [RETRACTED] Claim {claim_id} retracted. Source trust -0.05.")


def handle_confirmed(session, pg_cur, claim_id: int, confirming_source_url: str,
                     corroboration_count: int):
    """
    When a third-party official source confirms a claim.
    At 5+ corroborations, boost source trust by +0.02.
    """
    session.run("""
        MERGE (conf:Source {url: $src_url})
          ON CREATE SET conf.name = $src_url, conf.created_at = datetime()
        WITH conf
        MATCH (c:Claim {id: $claim_id})
        MERGE (c)-[:CONFIRMED_BY {confirmed_at: datetime()}]->(conf)
    """, claim_id=str(claim_id), src_url=confirming_source_url)

    if corroboration_count >= 5:
        pg_cur.execute("""
            UPDATE sources s
            SET epistemic_trust_score = LEAST(1.0, epistemic_trust_score + 0.02),
                trust_updated_at = CURRENT_TIMESTAMP
            FROM extracted_claims ec
            JOIN raw_articles ra ON ec.article_id = ra.id
            JOIN raw_urls ru ON ra.url_id = ru.id
            WHERE ru.source_id = s.id AND ec.id = %s
        """, (claim_id,))
        print(f"    [CONFIRMED x{corroboration_count}] Source trust +0.02.")


def process_evolution_claim(
    session,
    pg_conn,
    pg_cur,
    claim: dict,
    stance: str,
    matched_id: str | None,
    similarity: float | None,
    source_id,
) -> None:
    """Commit graph changes before acknowledging them in PostgreSQL."""
    try:
        with session.begin_transaction() as tx:
            if stance in ("EVOLVES", "ENRICHES", "CONTRADICTS") and not matched_id:
                raise RuntimeError(
                    f"Claim {claim['id']} has stance {stance} without a matched claim id"
                )
            for graph_claim_id in (claim["id"], matched_id if stance in (
                "EVOLVES", "ENRICHES", "CONTRADICTS"
            ) else None):
                if graph_claim_id is None:
                    continue
                graph_claim = tx.run(
                    "MATCH (c:Claim {id: $claim_id}) RETURN c.id AS id",
                    claim_id=str(graph_claim_id),
                ).single()
                if graph_claim is None:
                    raise RuntimeError(
                        f"Claim {graph_claim_id} is missing from Neo4j during {stance} processing"
                    )

            if stance == "EVOLVES" and matched_id:
                handle_evolves(tx, pg_cur, claim, matched_id, similarity or 0.0)
            elif stance == "ENRICHES" and matched_id:
                handle_enriches(tx, pg_cur, claim, matched_id)
            elif stance == "CONTRADICTS" and matched_id:
                handle_contradicts(tx, pg_cur, claim, matched_id)
            elif stance == "CORROBORATES":
                adjust_source_trust(pg_cur, source_id, +0.005)
                print(
                    f"    [CORROBORATES] Claim {matched_id} acknowledged. "
                    "Source trust +0.005."
                )

            pg_cur.execute("""
                UPDATE claim_provenance
                SET evolution_processed_at = CURRENT_TIMESTAMP
                WHERE claim_id = %s
            """, (claim["id"],))
        pg_conn.commit()
    except Exception:
        pg_conn.rollback()
        raise


# ─────────────────────────────────────────────────────────────────────────────
# MAIN SWEEP
# ─────────────────────────────────────────────────────────────────────────────

def evolution_sweep():
    """Single sweep over all GRAPH_COMMITTED claims with stance != NOVEL/ORIGINAL."""
    try:
        with psycopg2.connect(DATABASE_URL) as pg_conn:
            pg_conn.autocommit = False
            with pg_conn.cursor() as pg_cur:
                pg_cur.execute("""
                    SELECT ec.id, ec.subject, ec.predicate, ec.object_entity,
                           ec.epistemic_score, ec.temporal_anchor, ec.spatial_anchor,
                           cp.neo4j_stance, cp.neo4j_matched_claim_id, cp.neo4j_similarity,
                           ru.source_id,
                           COALESCE(
                               ec.ai_metadata->'human_review_approved' = 'true'::jsonb,
                               FALSE
                           )
                    FROM extracted_claims ec
                    JOIN claim_provenance cp ON cp.claim_id = ec.id
                    JOIN raw_articles ra     ON ec.article_id = ra.id
                    JOIN raw_urls ru         ON ra.url_id = ru.id
                    WHERE ec.pipeline_stage = 'COMPLETE'
                      AND ec.lifecycle = 'ACTIVE'
                      AND cp.neo4j_stance IN ('EVOLVES', 'CONTRADICTS', 'CORROBORATES', 'ENRICHES')
                      AND ec.status = 'GRAPH_COMMITTED'
                      AND cp.evolution_processed_at IS NULL
                    LIMIT 50;
                """)
                rows = pg_cur.fetchall()

                if not rows:
                    return 0

                print(f"  [Stage 9] Processing {len(rows)} stance-resolved claims...")

                with neo4j_driver.session() as session:
                    for row in rows:
                        (claim_id, subj, pred, obj, score, temporal, spatial,
                         stance, matched_id, similarity, source_id,
                         human_review_approved) = row

                        claim = dict(id=claim_id, subject=subj, predicate=pred,
                                     object_entity=obj, epistemic_score=score,
                                     temporal_anchor=temporal, spatial_anchor=spatial,
                                     source_id=source_id,
                                     human_review_approved=human_review_approved)

                        with psycopg2.connect(DATABASE_URL) as claim_conn:
                            claim_conn.autocommit = False
                            with claim_conn.cursor() as claim_cur:
                                process_evolution_claim(
                                    session, claim_conn, claim_cur, claim,
                                    stance, matched_id, similarity, source_id,
                                )

                return len(rows)

    except Exception as e:
        print(f"  [Stage 9 ERROR] {e}")
        return 0


def run_evolution_engine():
    print(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] "
          "Starting Stage 9: Truth Evolution Engine (Single Pass)")

    try:
        processed = evolution_sweep()
        if processed:
            print(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] "
                  f"Evolution sweep done — {processed} claims processed.")
        else:
            print(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] "
                  "No stance-resolved claims. Exiting.")
    except KeyboardInterrupt:
        neo4j_driver.close()
        print("Stopping Truth Evolution Engine.")
    except Exception as e:
        print(f"Fatal error: {e}")


if __name__ == "__main__":
    run_evolution_engine()
