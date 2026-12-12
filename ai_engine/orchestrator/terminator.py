"""
ai_engine/orchestrator/terminator.py
─────────────────────────────────────────────────────────────────────────────
Terminator: Checks all four termination conditions for an active investigation
and marks it COMPLETED if any condition is met.

Conditions:
  1. Goal Achieved  — LLM flagged goal_achieved=True in last harvest
  2. Exhaustion     — No PENDING or CLAIMED leads remain
  3. Diminishing Returns — novel_discoveries in last N harvests < threshold
  4. Hard Limits    — leads_explored >= max_leads OR age > max_days
"""

import os
import sys
from datetime import datetime, timezone
from psycopg2.extras import Json, RealDictCursor

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), '../../../')))
from ai_engine.core.license_manager import decrement_investigation_credit


DIMINISHING_THRESHOLD = 3   # if fewer than this many novel leads appear after a harvest, count it
DIMINISHING_WINDOW    = 3   # how many consecutive 'dry' harvests before terminating


def check_termination(investigation_id: int, pg_conn) -> tuple[bool, str]:
    """
    Returns (should_terminate: bool, reason: str).
    If should_terminate is True, the caller should mark the investigation COMPLETED.
    """
    with pg_conn.cursor(cursor_factory=RealDictCursor) as cur:
        cur.execute(
            """
            SELECT status, goal_type, findings, max_leads, max_days,
                   leads_explored, novel_discoveries, created_at
            FROM investigations
            WHERE id = %s
            """,
            (investigation_id,)
        )
        inv = cur.fetchone()

    if not inv or inv["status"] != "ACTIVE":
        return False, "Not active"

    findings = inv["findings"] or {}

    # ── Condition 2: Exhaustion ──────────────────────────────────────────────
    # Only fire if: 0 pending/claimed leads AND a meaningful number of leads
    # were actually explored AND no pipeline work is still in-flight.
    with pg_conn.cursor() as cur:
        cur.execute(
            """
            SELECT COUNT(*) FROM investigation_leads
            WHERE investigation_id = %s AND status IN ('PENDING', 'CLAIMED')
            """,
            (investigation_id,)
        )
        pending_count = cur.fetchone()[0]

        # Check for in-flight pipeline work tagged to this investigation
        cur.execute(
            """
            SELECT COUNT(*) FROM raw_urls ru
            WHERE (ru.metadata->>'investigation_id')::int = %s
              AND ru.status IN ('PENDING_SCRAPE', 'SCRAPING', 'PENDING_VIDEO')
            """,
            (investigation_id,)
        )
        in_flight_urls = cur.fetchone()[0]

        cur.execute(
            """
            SELECT COUNT(*) FROM raw_articles ra
            JOIN raw_urls ru ON ra.url_id = ru.id
            WHERE (ru.metadata->>'investigation_id')::int = %s
              AND ra.status IN ('PENDING_CLASSIFICATION', 'PROCESSING_CLASSIFICATION', 'PENDING_EXTRACTION', 'PROCESSING_EXTRACTION')
            """,
            (investigation_id,)
        )
        in_flight_articles = cur.fetchone()[0]
        
        # Check claims that are extracted but not yet committed/resolved
        cur.execute(
            """
            SELECT COUNT(*) FROM extracted_claims ec
            JOIN raw_articles ra ON ec.article_id = ra.id
            JOIN raw_urls ru ON ra.url_id = ru.id
            WHERE (ru.metadata->>'investigation_id')::int = %s
              AND ec.status IN ('PROCESSING', 'AUTO_APPROVE')
            """,
            (investigation_id,)
        )
        in_flight_claims = cur.fetchone()[0]

    in_flight_total = in_flight_urls + in_flight_articles + in_flight_claims
    MIN_LEADS_FOR_EXHAUSTION = 10  # Must explore at least 10 leads before exhaustion can fire

    # A positive harvest assessment must not discard leads or evidence still
    # moving through the pipeline. The goal can close once that work is drained.
    if findings.get("goal_achieved") is True:
        if pending_count == 0 and in_flight_total == 0:
            return True, "GOAL_ACHIEVED"
        print(
            f"[Terminator] #{investigation_id}: goal marked achieved, but "
            f"{pending_count} leads and {in_flight_total} pipeline items remain — holding."
        )

    if (pending_count == 0
            and inv["leads_explored"] >= MIN_LEADS_FOR_EXHAUSTION
            and in_flight_total == 0):
        return True, "EXHAUSTION"

    # If 0 pending but pipeline still working, just log and continue
    if pending_count == 0 and in_flight_total > 0:
        print(f"[Terminator] #{investigation_id}: 0 pending leads but {in_flight_total} items still in pipeline — holding.")

    # ── Condition 3: Diminishing Returns ────────────────────────────────────
    # We track this in findings as a list of recent harvest novel counts
    dry_harvests = findings.get("dry_harvests", 0)
    last_novel   = findings.get("last_harvest_novel_count", 999)
    
    if last_novel >= DIMINISHING_THRESHOLD:
        dry_harvests = 0
    elif pending_count == 0 and in_flight_total == 0:
        dry_harvests += 1
    else:
        print(
            f"[Terminator] #{investigation_id}: "
            f"{pending_count} pending leads and {in_flight_total} pipeline items; "
            "pausing dry harvest clock."
        )

    if dry_harvests >= DIMINISHING_WINDOW:
        return True, "DIMINISHING_RETURNS"

    # ── Condition 4: Hard Limits ─────────────────────────────────────────────
    if inv["leads_explored"] >= (inv["max_leads"] or 500):
        return True, "HARD_LIMIT_LEADS"

    created_at = inv["created_at"]
    if created_at:
        if created_at.tzinfo is None:
            created_at = created_at.replace(tzinfo=timezone.utc)
        age_days = (datetime.now(timezone.utc) - created_at).days
        if age_days >= (inv["max_days"] or 14):
            return True, "HARD_LIMIT_DAYS"

    # Update the dry_harvests counter in findings
    with pg_conn.cursor() as cur:
        cur.execute(
            "UPDATE investigations SET findings = findings || %s::jsonb WHERE id = %s",
            (Json({"dry_harvests": dry_harvests}), investigation_id)
        )
    pg_conn.commit()

    return False, "CONTINUE"


from typing import Any

def complete_investigation(investigation_id: int, reason: str, pg_conn, neo4j_driver=None) -> None:
    """
    Marks the investigation as COMPLETED, writes the final summary to findings,
    and optionally queries Neo4j for a final subgraph snapshot.
    """
    final_summary: dict[str, Any] = {"termination_reason": reason, "completed_at": datetime.now(timezone.utc).isoformat()}

    # For EXHAUSTIVE_COLLECTION: pull the final subgraph predicate mapping from Neo4j
    if neo4j_driver:
        try:
            with pg_conn.cursor(cursor_factory=RealDictCursor) as cur:
                cur.execute(
                    "SELECT findings->>'exhaust_predicate' AS pred, findings->>'canonical_target' AS tgt FROM investigations WHERE id = %s",
                    (investigation_id,)
                )
                row = cur.fetchone()
            if row and row["pred"] and row["tgt"]:
                pred = row["pred"]
                tgt  = row["tgt"]
                with neo4j_driver.session() as session:
                    result = session.run(
                        """
                        MATCH (claim:Claim)-[:DISCOVERED_DURING]->(
                            :Investigation {id: $investigation_id}
                        )
                        MATCH (claim)-[:HAS_SUBJECT]->(e:Entity)
                        MATCH (claim)-[:HAS_OBJECT]->(target:Entity)
                        WHERE claim.predicate = $pred
                          AND toLower(target.name) CONTAINS toLower($tgt)
                        RETURN e.name AS entity, claim.predicate AS relation,
                               target.name AS target_entity
                        LIMIT 500
                        """,
                        {
                            "pred": pred,
                            "tgt": tgt,
                            "investigation_id": investigation_id,
                        }
                    )
                    records = [{"entity": r["entity"], "relation": r["relation"], "target": r["target_entity"]}
                               for r in result]
                    final_summary["final_graph_snapshot"] = records
                    final_summary["total_mapped"] = len(records)
                    print(f"[Terminator] Final graph snapshot: {len(records)} nodes found for predicate {pred}")
        except Exception as e:
            print(f"[Terminator] Neo4j final snapshot failed (non-fatal): {e}")

    with pg_conn.cursor() as cur:
        cur.execute(
            """
            UPDATE investigations
            SET status = 'COMPLETED',
                completed_at = NOW(),
                findings = findings || %s::jsonb
            WHERE id = %s
            """,
            (Json(final_summary), investigation_id)
        )
    pg_conn.commit()
    print(f"[Terminator] Investigation #{investigation_id} COMPLETED — reason: {reason}")

    # ── Compile & export the final sealed investigation report ───────────────
    try:
        from ai_engine.orchestrator.report_compiler import compile_final_report
        compile_final_report(
            investigation_id  = investigation_id,
            termination_reason= reason,
            pg_conn           = pg_conn,
        )
    except Exception as report_e:
        print(f"[Terminator] Report compilation failed (non-fatal): {report_e}")

    # Securely deduct 1 compute credit upon successful completion
    try:
        decrement_investigation_credit(pg_conn, investigation_id)
    except Exception as e:
        print(f"[Terminator] ERROR deducting credit for #{investigation_id}: {e}")
