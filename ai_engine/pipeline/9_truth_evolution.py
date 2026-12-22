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
  epistemic_trust_score in PostgreSQL and projects the resulting score to Neo4j.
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
from ai_engine.core.graph_projection import enqueue_graph_projection_event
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
    effective_at = datetime.now(timezone.utc).isoformat()
    pg_cur.execute("""
        UPDATE extracted_claims
        SET lifecycle   = 'SUPERSEDED',
            valid_until = %s
        WHERE id::text = %s
    """, (effective_at, str(matched_id)))
    enqueue_graph_projection_event(pg_cur, new_claim["id"], {
        "event_type": "CLAIM_EVOLUTION",
        "claim_id": new_claim["id"],
        "old_claim_id": matched_id,
        "lifecycle": "SUPERSEDED",
        "effective_at": effective_at,
        "similarity": float(similarity or 0),
    })

    print(f"    [EVOLVES] Claim {matched_id} retired. "
          f"Claim {new_claim['id']} is now ACTIVE truth.")

    adjust_source_trust(pg_cur, new_claim.get("source_id"), +0.01, new_claim["id"])


# ─────────────────────────────────────────────────────────────────────────────
# ENRICHES handler
# ─────────────────────────────────────────────────────────────────────────────

def handle_enriches(session, pg_cur, new_claim: dict, matched_id: str):
    effective_at = datetime.now(timezone.utc).isoformat()
    pg_cur.execute("""
        UPDATE extracted_claims
        SET lifecycle   = 'ENRICHED_BY',
            valid_until = %s
        WHERE id::text = %s
    """, (effective_at, str(matched_id)))
    enqueue_graph_projection_event(pg_cur, new_claim["id"], {
        "event_type": "CLAIM_EVOLUTION",
        "claim_id": new_claim["id"],
        "old_claim_id": matched_id,
        "lifecycle": "ENRICHED_BY",
        "effective_at": effective_at,
        "similarity": 0.0,
    })

    print(f"    [ENRICHES] Claim {matched_id} enriched by {new_claim['id']}. Old retired.")

    adjust_source_trust(pg_cur, new_claim.get("source_id"), +0.01, new_claim["id"])


# ─────────────────────────────────────────────────────────────────────────────
# CONTRADICTS handler
# ─────────────────────────────────────────────────────────────────────────────

def handle_contradicts(session, pg_cur, new_claim: dict, matched_id: str):
    """Record the conflict; an already approved claim is not sent through review again."""
    detected_at = datetime.now(timezone.utc).isoformat()
    pg_cur.execute("""
        UPDATE extracted_claims
        SET status = CASE
                WHEN id = %s AND %s THEN status
                ELSE 'HUMAN_REVIEW'
            END,
            pipeline_stage = CASE
                WHEN id = %s AND NOT %s THEN 'STAGE_HELD_FOR_REVIEW'
                ELSE pipeline_stage
            END,
            lifecycle = 'DISPUTED'
        WHERE id = %s OR id::text = %s
    """, (
        new_claim["id"],
        new_claim.get("human_review_approved") is True,
        new_claim["id"],
        new_claim.get("human_review_approved") is True,
        new_claim["id"],
        str(matched_id),
    ))
    enqueue_graph_projection_event(pg_cur, new_claim["id"], {
        "event_type": "CLAIM_CONTRADICTION",
        "claim_id": new_claim["id"],
        "old_claim_id": matched_id,
        "subject": new_claim["subject"],
        "predicate": new_claim["predicate"],
        "detected_at": detected_at,
    })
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

def adjust_source_trust(pg_cur, source_id, delta: float, claim_id: int | None = None):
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
              COALESCE(epistemic_trust_score, 0.5) + %s)),
            trust_updated_at = CURRENT_TIMESTAMP
        WHERE id = %s
        RETURNING name, epistemic_trust_score
    """, (delta, source_id))
    row = pg_cur.fetchone()
    if row:
        if claim_id is None:
            raise ValueError("claim_id is required to project a source trust update")
        enqueue_graph_projection_event(pg_cur, claim_id, {
            "event_type": "SOURCE_TRUST",
            "claim_id": claim_id,
            "source_name": row[0],
            "trust": float(row[1]),
        })


def handle_retracted(session, pg_cur, claim_id: int, source_id: int):
    """
    When a source officially retracts a claim — called externally from
    the Human Review API after a reviewer marks a claim RETRACTED.
    """
    retracted_at = datetime.now(timezone.utc).isoformat()
    pg_cur.execute("""
        UPDATE extracted_claims
        SET lifecycle = 'RETRACTED', valid_until = %s,
            status = 'RETRACTED'
        WHERE id = %s
    """, (retracted_at, claim_id))
    enqueue_graph_projection_event(pg_cur, claim_id, {
        "event_type": "CLAIM_RETRACTED",
        "claim_id": claim_id,
        "retracted_at": retracted_at,
    })

    # Heavy source trust penalty for retracted content
    adjust_source_trust(pg_cur, source_id, -0.05, claim_id)
    print(f"    [RETRACTED] Claim {claim_id} retracted. Source trust -0.05.")


def handle_confirmed(session, pg_cur, claim_id: int, confirming_source_url: str,
                     corroboration_count: int):
    """
    When a third-party official source confirms a claim.
    At 5+ corroborations, boost source trust by +0.02.
    """
    confirmed_at = datetime.now(timezone.utc).isoformat()
    enqueue_graph_projection_event(pg_cur, claim_id, {
        "event_type": "CLAIM_CONFIRMED",
        "claim_id": claim_id,
        "source_url": confirming_source_url,
        "confirmed_at": confirmed_at,
    })

    if corroboration_count >= 5:
        pg_cur.execute("""
            UPDATE sources s
            SET epistemic_trust_score = LEAST(
                    1.0, GREATEST(0.0, COALESCE(epistemic_trust_score, 0.5) + 0.02)
                ),
                trust_updated_at = CURRENT_TIMESTAMP
            FROM extracted_claims ec
            JOIN raw_articles ra ON ec.article_id = ra.id
            JOIN raw_urls ru ON ra.url_id = ru.id
            WHERE ru.source_id = s.id AND ec.id = %s
            RETURNING s.name, s.epistemic_trust_score
        """, (claim_id,))
        source_row = pg_cur.fetchone()
        if source_row:
            enqueue_graph_projection_event(pg_cur, claim_id, {
                "event_type": "SOURCE_TRUST",
                "claim_id": claim_id,
                "source_name": source_row[0],
                "trust": float(source_row[1]),
            })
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
                adjust_source_trust(pg_cur, source_id, +0.005, claim["id"])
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
        raise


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
        raise


if __name__ == "__main__":
    run_evolution_engine()
