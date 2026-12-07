from __future__ import annotations

from datetime import datetime, timezone
import os
import sys

from psycopg2.extras import Json, RealDictCursor

PROJECT_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "../../../"))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

from ai_engine.core.evidence_paths import EvidenceEdge, evaluate_anchor_paths


def _resolve_start_entity(target: str, entity_names: set[str]) -> tuple[str | None, str]:
    normalized_target = " ".join(target.strip().casefold().split())
    if normalized_target in entity_names:
        return normalized_target, "exact"

    candidates = [
        entity for entity in entity_names
        if len(entity) >= 3 and (entity in normalized_target or normalized_target in entity)
    ]
    if not candidates:
        return None, "unmatched"
    longest = max(len(entity) for entity in candidates)
    best = [entity for entity in candidates if len(entity) == longest]
    if len(best) != 1:
        return None, "ambiguous"
    return best[0], "unique_substring"


def compute_investigation_assessment(pg_conn, investigation_id: int) -> dict:
    with pg_conn.cursor(cursor_factory=RealDictCursor) as cur:
        cur.execute(
            "SELECT target, findings FROM investigations WHERE id = %s",
            (investigation_id,),
        )
        investigation = cur.fetchone()
        if investigation is None:
            raise RuntimeError(f"Investigation {investigation_id} does not exist")

        findings = investigation["findings"] or {}
        target = findings.get("canonical_target") or investigation["target"]
        cur.execute(
            """
            SELECT ec.id::text AS claim_id,
                   ec.subject,
                   ec.object_entity,
                   ec.epistemic_score,
                   ec.extraction_confidence,
                   s.epistemic_trust_score,
                   COALESCE(NULLIF(s.source_origin_key, ''), NULLIF(LOWER(s.domain), '')) AS source_key,
                   s.source_type,
                   s.anchor_type,
                   s.classification_reviewed
            FROM extracted_claims ec
            JOIN raw_articles ra ON ra.id = ec.article_id
            JOIN raw_urls ru ON ru.id = ra.url_id
            JOIN sources s ON s.id = ru.source_id
            WHERE (ru.metadata->>'investigation_id')::int = %s
              AND ec.status IN ('GRAPH_COMMITTED', 'AUTO_APPROVE')
              AND COALESCE(ec.lifecycle, 'ACTIVE') NOT IN ('RETRACTED', 'REJECTED')
            ORDER BY ec.id
            """,
            (investigation_id,),
        )
        rows = cur.fetchall()
        cur.execute(
            """
            SELECT status, COUNT(*) AS count
            FROM investigation_predictions
            WHERE investigation_id = %s
            GROUP BY status
            """,
            (investigation_id,),
        )
        prediction_counts = {
            row["status"].lower(): int(row["count"])
            for row in cur.fetchall()
        }

        edges = []
        entity_names = set()
        for row in rows:
            subject = row["subject"] or ""
            object_entity = row["object_entity"] or ""
            subject_key = " ".join(subject.strip().casefold().split())
            object_key = " ".join(object_entity.strip().casefold().split())
            if subject_key:
                entity_names.add(subject_key)
            if object_key:
                entity_names.add(object_key)

            reliability_values = (
                row["epistemic_score"],
                row["extraction_confidence"],
                row["epistemic_trust_score"],
            )
            reliability = (
                min(float(value) for value in reliability_values)
                if all(value is not None for value in reliability_values)
                else None
            )
            edges.append(EvidenceEdge(
                claim_id=row["claim_id"],
                subject=subject,
                object_entity=object_entity,
                source_key=row["source_key"] or "",
                source_type=row["source_type"] or "UNKNOWN",
                anchor_type=row["anchor_type"] or "NONE",
                classification_reviewed=bool(row["classification_reviewed"]),
                reliability=reliability,
            ))

    start_entity, target_match = _resolve_start_entity(target, entity_names)
    if start_entity is None:
        return {
            "target_entity": None,
            "target_match": target_match,
            "hard_anchor_path_count": 0,
            "soft_anchor_path_count": 0,
            "strength": "NO_ANCHOR_PATH",
            "support_index": 0.0,
            "calibrated_probability": None,
            "path_search_truncated": False,
            "search_states": 0,
            "excluded_unreviewed_claims": 0,
            "excluded_missing_reliability_claims": 0,
            "prediction_outcomes": prediction_counts,
            "hard_paths": [],
            "soft_paths": [],
        }

    entity_keys = sorted(entity_names)
    if entity_keys:
        with pg_conn.cursor() as cur:
            cur.execute(
                """
                SELECT entity, SUM(degree)::int AS degree
                FROM (
                    SELECT LOWER(subject) AS entity, COUNT(*) AS degree
                    FROM extracted_claims
                    WHERE LOWER(subject) = ANY(%s)
                      AND status IN ('GRAPH_COMMITTED', 'AUTO_APPROVE')
                      AND COALESCE(lifecycle, 'ACTIVE') NOT IN ('RETRACTED', 'REJECTED')
                    GROUP BY LOWER(subject)
                    UNION ALL
                    SELECT LOWER(object_entity) AS entity, COUNT(*) AS degree
                    FROM extracted_claims
                    WHERE LOWER(object_entity) = ANY(%s)
                      AND status IN ('GRAPH_COMMITTED', 'AUTO_APPROVE')
                      AND COALESCE(lifecycle, 'ACTIVE') NOT IN ('RETRACTED', 'REJECTED')
                    GROUP BY LOWER(object_entity)
                ) entity_degrees
                GROUP BY entity
                """,
                (entity_keys, entity_keys),
            )
            degrees = {
                " ".join(row[0].strip().casefold().split()): int(row[1])
                for row in cur.fetchall()
            }
    else:
        degrees = {}

    assessment = evaluate_anchor_paths(start_entity, edges, degrees)
    assessment["target_entity"] = start_entity
    assessment["target_match"] = target_match
    assessment["prediction_outcomes"] = prediction_counts
    return assessment


def refresh_investigation_assessment(pg_conn, investigation_id: int) -> dict:
    assessment = compute_investigation_assessment(pg_conn, investigation_id)
    assessment["computed_at"] = datetime.now(timezone.utc).isoformat()
    with pg_conn.cursor() as cur:
        cur.execute(
            """
            UPDATE investigations
            SET findings = findings || %s::jsonb
            WHERE id = %s
            """,
            (Json({"evidence_assessment": assessment}), investigation_id),
        )
        if cur.rowcount != 1:
            raise RuntimeError(f"Failed to persist evidence assessment for {investigation_id}")
    pg_conn.commit()
    return assessment
