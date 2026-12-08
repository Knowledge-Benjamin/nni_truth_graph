# pyre-ignore-all-errors
"""
Stage 7: Epistemic Cross-Reference & Stance Detection Engine

For claims reaching STAGE_7_CROSS_REF, this engine:
1. Queries the Neo4j graph for existing claims with a matching subject.
2. Uses Groq to determine the epistemic STANCE between the new claim and
   any existing ones: NOVEL | SUPPORTS | CONTRADICTS | EVOLVES.
3. Updates the Epistemic Trust Score using contradiction weights from the graph.
4. Routes the claim to the final scoring queue (STAGE_8_SCORING).
"""

import os
import sys
import time
import math
import json
from datetime import datetime, timezone
import psycopg2  # type: ignore
import math
from concurrent.futures import ThreadPoolExecutor
from neo4j import GraphDatabase  # type: ignore
from dotenv import load_dotenv  # type: ignore

PROJECT_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '../../'))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

if hasattr(sys.stdout, 'reconfigure'):
    sys.stdout.reconfigure(encoding='utf-8')  # type: ignore

load_dotenv(dotenv_path=os.path.join(os.path.dirname(__file__), '../../ai_engine/.env'))

from ai_engine.core.epistemic_trust import EpistemicTrustScorer  # type: ignore
from ai_engine.core.claim_assessment_audit import record_claim_assessment
from ai_engine.core.json_utils import parse_json_object
from ai_engine.core.logger import get_printer  # type: ignore
print = get_printer(7)  # Cyan

DATABASE_URL   = os.getenv("DATABASE_URL")
NEO4J_URI      = os.getenv("NEO4J_URI")
NEO4J_USER     = os.getenv("NEO4J_USER")
NEO4J_PASSWORD = os.getenv("NEO4J_PASSWORD")
from ai_engine.core.llm_router import llm_pool  # type: ignore

neo4j_driver = GraphDatabase.driver(
    NEO4J_URI or "",
    auth=(NEO4J_USER or "", NEO4J_PASSWORD or "")
)
_scorer      = EpistemicTrustScorer()
# Cross-ref is LLM + Neo4j heavy; keep concurrency low on HF Spaces.
MAX_WORKERS = 6

STANCE_MODEL_ROUTE = "TIER_LIGHT"
STANCE_PROMPT_VERSION = "claim-relation-v1"


def detect_stance(new_claim: dict, existing_claim: dict) -> str:
    """Asks Groq to classify the epistemic relationship between two claims."""
    prompt = f"""You are an epistemic stance detection engine for a Knowledge Graph.

Given an EXISTING claim already in the graph and a NEW claim, classify how the new claim relates to the existing one.

EXISTING: Subject="{existing_claim['subject']}", Predicate="{existing_claim['predicate']}", Object="{existing_claim['object']}", Score={existing_claim['score']:.2f}
NEW:      Subject="{new_claim['subject']}", Predicate="{new_claim['predicate']}", Object="{new_claim['object_entity']}", When="{new_claim['temporal_anchor']}", Where="{new_claim['spatial_anchor']}"

Classification rules:
- SUPPORTS:    New claim confirms or strengthens the existing claim.
- CONTRADICTS: New claim is logically incompatible with the existing claim.
- EVOLVES:     New claim is an update or refinement that supersedes the existing claim.
- NOVEL:       New claim has no meaningful epistemic relationship with the existing claim.

Reply with exactly one word: SUPPORTS, CONTRADICTS, EVOLVES, or NOVEL."""
    try:
        resp = llm_pool.chat_completions_create(
            model=STANCE_MODEL_ROUTE,
            messages=[
                {"role": "system", "content": "You are an epistemic stance detection engine. Reply with exactly one word: SUPPORTS, CONTRADICTS, EVOLVES, or NOVEL."},
                {"role": "user", "content": prompt}
            ],
            temperature=0.0
        )
        content = resp.choices[0].message.content
        if not content or not content.strip():
            raise ValueError("Stance detector returned an empty response")
        word = content.strip().upper().split()[0]
        if word not in ("SUPPORTS", "CONTRADICTS", "EVOLVES", "NOVEL"):
            raise ValueError(f"Stance detector returned an invalid label: {word!r}")
        return word
    except Exception as e:
        print(f"    [STANCE ERROR] {e}")
        raise RuntimeError("Stance detection failed; claim must be retried") from e


def _independent_stance_evidence(
    stance_evidence: list[tuple[int, str, float]],
    source_by_claim_id: dict[int, str],
) -> tuple[int, list[float]]:
    supporting_sources: set[str] = set()
    contradiction_by_source: dict[str, float] = {}

    for claim_id, stance, score in stance_evidence:
        source_key = source_by_claim_id.get(claim_id)
        if not source_key:
            continue
        if stance == "SUPPORTS":
            supporting_sources.add(source_key)
        elif stance == "CONTRADICTS":
            contradiction_by_source[source_key] = max(
                contradiction_by_source.get(source_key, 0.0),
                score,
            )

    return len(supporting_sources), list(contradiction_by_source.values())


def _route_claim(
    final_stance: str,
    routing: str,
    ai_data: dict,
    media_synthetic_prob: float | None = None,
) -> tuple[str, str]:
    if ai_data.get("human_review_approved") is True:
        return "PROCESSING", "STAGE_8_MUTATION_QUEUE"
    if final_stance == "CONTRADICTS":
        return "PROCESSING", "STAGE_8_MUTATION_QUEUE"
    if media_synthetic_prob is not None:
        try:
            synthetic_probability = float(media_synthetic_prob)
        except (TypeError, ValueError):
            return "HUMAN_REVIEW", "STAGE_HELD_FOR_REVIEW"
        if (
            not math.isfinite(synthetic_probability)
            or not 0.0 <= synthetic_probability <= 1.0
            or synthetic_probability > 0.85
        ):
            return "HUMAN_REVIEW", "STAGE_HELD_FOR_REVIEW"
    if routing != "AUTO_APPROVE":
        return "HUMAN_REVIEW", "STAGE_HELD_FOR_REVIEW"
    return "AUTO_APPROVE", "STAGE_8_MUTATION_QUEUE"


def _requires_sensitive_entity_review(ai_data: dict, investigation_id) -> bool:
    if ai_data.get("human_review_approved") is True:
        return False

    entity_types = [
        str(ai_data.get("subject_entity_type") or "UNKNOWN").strip().upper(),
        str(ai_data.get("object_entity_type") or "UNKNOWN").strip().upper(),
    ]
    if any(entity_type in {"PERSON", "ORGANIZATION", "ORGANISATION"} for entity_type in entity_types):
        return True

    recognized_types = {"PERSON", "ORGANIZATION", "ORGANISATION", "PLACE", "CONCEPT", "OTHER"}
    return investigation_id is not None and any(
        entity_type not in recognized_types for entity_type in entity_types
    )


def cross_ref_worker(worker_id: int):
    try:
        # ── Two-phase queue: investigation items first, background second ──
        # Phase 2 (background items) is skipped when an investigation is active
        # so downstream investigation content is not starved by background work.
        phases = [
            (100, "AND ru.metadata->>'investigation_id' IS NOT NULL"),
        ]
        with psycopg2.connect(DATABASE_URL) as _inv_check:
            with _inv_check.cursor() as _inv_cur:
                _inv_cur.execute("SELECT COUNT(*) FROM investigations WHERE status = 'ACTIVE'")
                active_inv_row = _inv_cur.fetchone()
                if active_inv_row is None:
                    raise RuntimeError("Active-investigation count query returned no row")
                _active_inv = active_inv_row[0]
            
        if _active_inv == 0:
            phases.append((50, "AND ru.metadata->>'investigation_id' IS NULL"))
            
        for __phase, (__limit, __filter_clause) in enumerate(phases):
            items_processed = 0

            while items_processed < __limit:
                try:
                    claim_id = None
                    subj = None
                    pred = None
                    obj = None
                    temporal = None
                    spatial = None
                    conf = None
                    enrich_target = None
                    src_trust = None
                    claim_created_at = None
                    ai_metadata = None

                    with psycopg2.connect(DATABASE_URL) as pg_conn:
                        with pg_conn.cursor() as cur:
                            cur.execute(f"""
                                SELECT ec.id, ec.subject, ec.predicate, ec.object_entity,
                                       ec.temporal_anchor, ec.spatial_anchor, ec.extraction_confidence,
                                       ec.created_at,
                                       ec.enrichment_target_neo4j_id,
                                       s.epistemic_trust_score,
                                       ec.ai_metadata,
                                       ru.metadata->>'investigation_id'
                                FROM extracted_claims ec
                                JOIN raw_articles ra ON ec.article_id = ra.id
                                JOIN raw_urls ru     ON ra.url_id = ru.id
                                JOIN sources s       ON ru.source_id = s.id
                                WHERE ec.pipeline_stage = 'STAGE_7_CROSS_REF'
                                  AND ec.status = 'PROCESSING'
                                {__filter_clause}
                                    ORDER BY ec.id ASC
                                LIMIT 1
                                FOR UPDATE OF ec SKIP LOCKED;
                            """)
                            row = cur.fetchone()
                            if not row:
                                pg_conn.rollback()
                                break

                            (
                                claim_id, subj, pred, obj, temporal, spatial, conf,
                                claim_created_at, enrich_target, src_trust, ai_metadata,
                                investigation_id,
                            ) = row
                            cur.execute("UPDATE extracted_claims SET pipeline_stage = 'STAGE_7_CROSS_REF_IN_PROGRESS' WHERE id = %s", (claim_id,))
                            pg_conn.commit()

                    if claim_id is None or subj is None or pred is None or obj is None:
                        break

                    try:
                        ai_data = parse_json_object(ai_metadata)
                    except (TypeError, ValueError) as metadata_error:
                        print(f"    [METADATA ERROR] Claim {claim_id}: {metadata_error}")
                        ai_data = {}
                    epistemic_domain = ai_data.get("epistemic_domain", "EMPIRICAL")

                    new_claim = {"subject": subj, "predicate": pred, "object_entity": obj, "temporal_anchor": temporal, "spatial_anchor": spatial}

                    print(f"  [W-{worker_id}] Cross-Ref: [{pred}] {subj[:25]} -> {obj[:25]}")

                    stances = []
                    stance_evidence = []
                    final_matched_id = None

                    if enrich_target:
                        stances.append("ENRICHES")
                        final_matched_id = str(enrich_target)
                        print(f"      -> [W-{worker_id}] ENRICHMENT pass-through. Target: {enrich_target}")
                    else:
                        with neo4j_driver.session() as session:
                            records = session.run("""
                                MATCH (c:Claim)
                                WHERE (toLower(c.subject) CONTAINS toLower($subject)
                                   OR toLower(c.object) CONTAINS toLower($subject))
                                  AND coalesce(c.epistemic_domain, 'EMPIRICAL') = $domain
                                RETURN c.id AS id, c.subject AS subject,
                                       c.predicate AS predicate, c.object AS object,
                                       c.epistemic_score AS score
                                ORDER BY c.epistemic_score DESC
                                LIMIT 20
                            """, subject=subj[:50], domain=epistemic_domain).data()

                            for rec in records:
                                if not rec.get("predicate") or rec.get("id") is None:
                                    continue
                                existing = {
                                    "subject": rec["subject"] or "",
                                    "predicate": rec["predicate"] or "",
                                    "object": rec["object"] or "",
                                    "score": float(
                                        rec["score"] if rec["score"] is not None else 0.5
                                    )
                                }
                                stance = detect_stance(new_claim, existing)
                                stances.append(stance)
                                if stance in ("SUPPORTS", "CONTRADICTS", "EVOLVES"):
                                    try:
                                        stance_evidence.append(
                                            (int(rec["id"]), stance, existing["score"])
                                        )
                                    except (TypeError, ValueError):
                                        print(
                                            f"    [STANCE PROVENANCE] Non-numeric claim id "
                                            f"{rec['id']!r}; excluded from evidence count."
                                        )

                    if "ENRICHES" in stances:
                        final_stance = "ENRICHES"
                    elif "CONTRADICTS" in stances:
                        final_stance = "CONTRADICTS"
                    elif "EVOLVES" in stances:
                        final_stance = "EVOLVES"
                    elif "SUPPORTS" in stances:
                        final_stance = "SUPPORTS"
                    else:
                        final_stance = "NOVEL"

                    if enrich_target is None:
                        matched_stance = next(
                            (stance for stance in ("CONTRADICTS", "EVOLVES", "SUPPORTS")
                             if stance in stances),
                            None,
                        )
                        if matched_stance:
                            for stance_claim_id, stance, _ in stance_evidence:
                                if stance == matched_stance:
                                    final_matched_id = str(stance_claim_id)
                                    break

                    if enrich_target is not None:
                        assessment_method = "ENRICHMENT_LINK"
                        assessment_model_version = None
                        assessment_prompt_version = None
                    elif stances:
                        assessment_method = "MODEL_INFERRED"
                        assessment_model_version = (
                            f"{STANCE_MODEL_ROUTE} (provider model not reported)"
                        )
                        assessment_prompt_version = STANCE_PROMPT_VERSION
                    else:
                        assessment_method = "NO_MATCHING_CLAIMS"
                        assessment_model_version = None
                        assessment_prompt_version = None

                    src_tier = _scorer.source_tier_for_reliability(src_trust)
                    if claim_created_at and claim_created_at.tzinfo is None:
                        claim_created_at = claim_created_at.replace(tzinfo=timezone.utc)
                    claim_age_days = (
                        max(0, (datetime.now(timezone.utc) - claim_created_at).days)
                        if claim_created_at else 0
                    )
                    with psycopg2.connect(DATABASE_URL) as pg_conn:
                        with pg_conn.cursor() as cur:
                            cur.execute("""
                                SELECT cc.discovered_at, cc.source_tier, cc.source_trust,
                                       COALESCE(ru.source_id, cc.source_id),
                                       cc.raw_article_id, cc.evidence_source,
                                       NULLIF(LOWER(s.domain), '')
                                FROM claim_corroborations cc
                                LEFT JOIN raw_articles ra ON cc.raw_article_id = ra.id
                                LEFT JOIN raw_urls ru ON ra.url_id = ru.id
                                LEFT JOIN sources s ON s.id = COALESCE(ru.source_id, cc.source_id)
                                WHERE cc.claim_id = %s
                            """, (claim_id,))
                            corroboration_records = [
                                {
                                    "timestamp": r[0],
                                    "source_tier": r[1],
                                    "source_trust": r[2],
                                    "source_key": r[6] or (
                                        f"source-id:{r[3]}" if r[3] is not None
                                        else r[5] if r[5] is not None else r[4]
                                    ),
                                }
                                for r in cur.fetchall()
                            ]

                            matched_ids = [
                                claim_id for claim_id, _, _ in stance_evidence
                            ]
                            source_by_claim_id = {}
                            if matched_ids:
                                cur.execute("""
                                    SELECT ec.id,
                                           COALESCE(
                                               NULLIF(LOWER(s.domain), ''),
                                               'source-id:' || ru.source_id::text
                                           ) AS source_key
                                    FROM extracted_claims ec
                                    JOIN raw_articles ra ON ec.article_id = ra.id
                                    JOIN raw_urls ru ON ra.url_id = ru.id
                                    LEFT JOIN sources s ON ru.source_id = s.id
                                    WHERE ec.id = ANY(%s)
                                """, (matched_ids,))
                                source_by_claim_id = {
                                    int(row[0]): row[1]
                                    for row in cur.fetchall()
                                    if row[1]
                                }

                    support_count, contradiction_weights = _independent_stance_evidence(
                        stance_evidence, source_by_claim_id
                    )

                    new_score = _scorer.calculate_epistemic_score(
                        extraction_confidence=conf,
                        source_tier=src_tier,
                        support_count=support_count,
                        contradiction_weights=contradiction_weights,
                        days_since_extracted=claim_age_days,
                        historical_source_reliability=src_trust,
                        corroboration_records=corroboration_records,
                    )

                    routing = _scorer.determine_routing(new_score)

                    media_synthetic_prob = ai_data.get("synthetic_probability")
                    new_status, out_stage = _route_claim(
                        final_stance, routing, ai_data, media_synthetic_prob
                    )
                    sensitive_entity_review = _requires_sensitive_entity_review(
                        ai_data, investigation_id
                    )
                    if sensitive_entity_review:
                        ai_data["human_review_reason"] = (
                            "Named entity type requires human review before graph mutation"
                        )
                        new_status, out_stage = "HUMAN_REVIEW", "STAGE_HELD_FOR_REVIEW"

                    with psycopg2.connect(DATABASE_URL) as pg_conn:
                        with pg_conn.cursor() as cur:
                            cur.execute("""
                                UPDATE extracted_claims
                                SET epistemic_score = %s,
                                    status = %s,
                                    pipeline_stage = %s,
                                    ai_metadata = CASE WHEN %s
                                        THEN COALESCE(ai_metadata, '{}'::jsonb) || %s::jsonb
                                        ELSE ai_metadata
                                    END
                                WHERE id = %s
                            """, (
                                new_score, new_status, out_stage, sensitive_entity_review,
                                json.dumps({"human_review_reason": ai_data["human_review_reason"]})
                                if sensitive_entity_review else "{}",
                                claim_id,
                            ))

                            cur.execute("""
                                INSERT INTO claim_provenance (
                                    claim_id, neo4j_stance, neo4j_matched_claim_id,
                                    stance_method, stance_model_version, stance_prompt_version,
                                    stance_assessed_at
                                )
                                VALUES (%s, %s, %s, %s, %s, %s, CURRENT_TIMESTAMP)
                                ON CONFLICT (claim_id) DO UPDATE SET
                                    neo4j_stance = EXCLUDED.neo4j_stance,
                                    neo4j_matched_claim_id = EXCLUDED.neo4j_matched_claim_id,
                                    evolution_processed_at = NULL,
                                    stance_method = EXCLUDED.stance_method,
                                    stance_model_version = EXCLUDED.stance_model_version,
                                    stance_prompt_version = EXCLUDED.stance_prompt_version,
                                    stance_assessed_at = EXCLUDED.stance_assessed_at
                            """, (
                                claim_id, final_stance, final_matched_id,
                                assessment_method, assessment_model_version,
                                assessment_prompt_version,
                            ))
                            record_claim_assessment(
                                cur,
                                claim_id=claim_id,
                                stage="STAGE_7",
                                stance=final_stance,
                                matched_claim_id=final_matched_id,
                                similarity=None,
                                method=assessment_method,
                                model_version=assessment_model_version,
                                prompt_version=assessment_prompt_version,
                            )
                            pg_conn.commit()

                    print(
                        f"      -> [W-{worker_id}] {final_stance} | Score: {new_score:.3f} "
                        f"| Score route: {routing} | Pipeline: {new_status} -> {out_stage} "
                        f"| Inputs: extraction_confidence={conf!r}, source_trust={src_trust!r}, "
                        f"cross_modal_similarity={ai_data.get('cross_modal_similarity')!r}, "
                        f"synthetic_probability={media_synthetic_prob!r}"
                    )
                    items_processed += 1
                    time.sleep(0.2)

                except Exception as loop_err:
                    print(f"  [ERROR W-{worker_id}] {loop_err}. Rolling back to keep in queue.")
                    try:
                        if claim_id is not None:
                            with psycopg2.connect(DATABASE_URL) as retry_conn:
                                with retry_conn.cursor() as retry_cur:
                                    retry_cur.execute("""
                                        UPDATE extracted_claims
                                        SET pipeline_stage = 'STAGE_7_CROSS_REF'
                                        WHERE id = %s
                                          AND pipeline_stage = 'STAGE_7_CROSS_REF_IN_PROGRESS'
                                          AND status = 'PROCESSING'
                                    """, (claim_id,))
                                retry_conn.commit()
                    except Exception as retry_error:
                        print(
                            f"  [REQUEUE ERROR W-{worker_id}] Claim {claim_id}: "
                            f"{retry_error}"
                        )
                    time.sleep(10)
    except Exception as fatal:
        print(f"[FATAL W-{worker_id}] {fatal}")


def process_cross_ref_queue():
    print(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] Starting Stage 7: Cross-Reference & Stance Detection Engine (Single Pass)")

    try:
        conn = psycopg2.connect(DATABASE_URL)
        conn.autocommit = True
        cur = conn.cursor()
        cur.execute("""
            UPDATE extracted_claims
            SET pipeline_stage = 'STAGE_7_CROSS_REF'
            WHERE pipeline_stage = 'STAGE_7_CROSS_REF_IN_PROGRESS'
              AND status = 'PROCESSING'
        """)
        recovered = cur.rowcount
        if recovered:
            print(f"[Stage 7] Requeued {recovered} interrupted cross-reference claim(s).")

        cur.execute("SELECT COUNT(*) FROM investigations WHERE status = 'ACTIVE'")
        active_inv_row = cur.fetchone()
        if active_inv_row is None:
            raise RuntimeError("Active-investigation count query returned no row")
        active_inv = active_inv_row[0]

        if active_inv > 0:
            cur.execute("""
                SELECT COUNT(*) FROM extracted_claims ec
                JOIN raw_articles ra ON ec.article_id = ra.id
                JOIN raw_urls ru ON ra.url_id = ru.id
                WHERE ec.pipeline_stage = 'STAGE_7_CROSS_REF' AND ec.status = 'PROCESSING'
                  AND ru.metadata->>'investigation_id' IS NOT NULL;
            """)
        else:
            cur.execute("""
                SELECT COUNT(*) FROM extracted_claims
                WHERE pipeline_stage = 'STAGE_7_CROSS_REF' AND status = 'PROCESSING';
            """)
        row = cur.fetchone()
        pending = row[0] if row else 0
        cur.close()
        conn.close()

        if pending == 0:
            print(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] Queue empty. Exiting.")
            return

        workers = min(MAX_WORKERS, max(1, pending))
        print(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {pending} claims. Spinning {workers} stance-detection threads...")

        with ThreadPoolExecutor(max_workers=workers) as executor:
            futures = [executor.submit(cross_ref_worker, i) for i in range(workers)]  # type: ignore
            for f in futures:
                f.result()

        print(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] Cross-ref batch complete.")

    except KeyboardInterrupt:
        neo4j_driver.close()
        print("Stopping Cross-Reference Engine.")
    except Exception as e:
        print(f"Fatal error: {e}")


if __name__ == "__main__":
    process_cross_ref_queue()
