"""
ai_engine/orchestrator/report_writer.py
─────────────────────────────────────────────────────────────────────────────
Living Investigation Report Writer

Called by the orchestrator on every tick for each ACTIVE investigation.
Incrementally builds a multi-chapter dossier as new claims arrive.

Architecture:
  - Mirrors article_worker.py's MD5 hash-diff logic so only changed chapters
    are re-generated (unchanged chapters are preserved as-is).
  - Uses self-hosted Ollama (gemma-4-e4b) exclusively via llm_pool.
  - Evidence Dossier is auto-paginated into sub-chapters of PAGE_SIZE claims.
  - Report is stored as structured JSON in investigations.report and also
    written as a human-readable Markdown file to disk.

Chapter Map:
  Chapter 1:  Executive Situation Report (updated live, finalized at close)
  Chapter 2:  Target Profile & Background
  Chapter 3:  Chronological Event Timeline
  Chapter 4:  Key Actors & Network Map
  Chapter 5:   Source Intelligence Assessment
  Chapter 6:   Lead Threads & OSINT Coverage
  Chapter 7:   Search Coverage & Pre-registered Predictions
  Chapter 8:   Contradictions & Disputes
  Chapter 9:   Knowledge Gaps & Open Questions
  Chapter 10+: Evidence Dossier (auto-paginated, 1 sub-chapter per PAGE_SIZE)
"""

import os
import sys
import json
import hashlib
import re
import time
from datetime import date, datetime, timezone
from typing import Optional
from pydantic import BaseModel, Field

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), '../../../')))
from ai_engine.core.llm_router import llm_pool

PAGE_SIZE = 80       # Claims per Evidence Dossier sub-chapter page
MAX_CHAPTERS = 200   # Hard cap on total pages


def _is_recoverable_db_error(exc: Exception) -> bool:
    """Return True when the database error suggests a dropped or stale socket."""
    if exc is None:
        return False
    message = str(exc).lower()
    return any(token in message for token in (
        "ssl connection has been closed unexpectedly",
        "connection reset",
        "connection aborted",
        "server closed the connection unexpectedly",
        "broken pipe",
        "could not receive data",
        "connection is closed",
        "connection closed",
        "closed unexpectedly",
        "connection lost",
    ))


def _connect_postgres(database_url: Optional[str] = None):
    """Create a fresh Postgres connection with conservative timeout settings."""
    import psycopg2

    dsn = database_url or os.getenv("DATABASE_URL")
    conn = psycopg2.connect(
        dsn,
        connect_timeout=10,
        keepalives=1,
        keepalives_idle=30,
        keepalives_interval=10,
        keepalives_count=5,
    )
    conn.autocommit = False
    return conn


def _ensure_pg_connection(pg_conn, database_url: Optional[str] = None):
    """Return a usable Postgres connection, recreating it when a prior socket is stale."""
    if pg_conn is None:
        return _connect_postgres(database_url)

    try:
        if getattr(pg_conn, "closed", False):
            raise RuntimeError("connection is closed")
        with pg_conn.cursor() as cur:
            cur.execute("SELECT 1")
        return pg_conn
    except Exception as exc:
        if _is_recoverable_db_error(exc):
            try:
                pg_conn.close()
            except Exception:
                pass
            return _connect_postgres(database_url)
        raise


# ─────────────────────────────────────────────────────────────────────────────
# Pydantic schema for LLM output
# ─────────────────────────────────────────────────────────────────────────────

class ChapterSection(BaseModel):
    content: str = Field(
        description="Narrative markdown text for this chapter section. "
                    "Professional, structured, sourced. No preamble. No commentary."
    )


# ─────────────────────────────────────────────────────────────────────────────
# Data Fetchers
# ─────────────────────────────────────────────────────────────────────────────

def _ensure_report_schema(pg_conn) -> None:
    """Add report fields required by the writer to legacy databases."""
    with pg_conn.cursor() as cur:
        cur.execute(
            "ALTER TABLE extracted_claims "
            "ADD COLUMN IF NOT EXISTS claim_statement TEXT"
        )
    pg_conn.commit()

def _fetch_investigation_claims(pg_conn, investigation_id: int) -> list[dict]:
    """Pull all pipeline-completed claims for this investigation."""
    with pg_conn.cursor() as cur:
        cur.execute("""
            SELECT
                ec.id            AS claim_id,
                ec.subject,
                ec.claim_statement,
                ec.predicate,
                ec.object_entity,
                ec.temporal_anchor,
                ec.spatial_anchor,
                ec.quote_context,
                ec.epistemic_score,
                ec.extraction_confidence,
                ec.status        AS claim_status,
                COALESCE((
                    SELECT COUNT(DISTINCT COALESCE(
                        NULLIF(origin_src.source_origin_key, ''),
                        NULLIF(LOWER(origin_src.domain), ''),
                        origin_src.id::text
                    ))
                    FROM extracted_claims sub
                    JOIN raw_articles sub_ra ON sub_ra.id = sub.article_id
                    JOIN raw_urls sub_ru ON sub_ru.id = sub_ra.url_id
                    JOIN sources origin_src ON origin_src.id = sub_ru.source_id
                    WHERE sub.spo_fingerprint = ec.spo_fingerprint
                      AND ec.spo_fingerprint IS NOT NULL
                      AND sub.status IN ('GRAPH_COMMITTED', 'AUTO_APPROVE')
                      AND COALESCE(sub.lifecycle, 'ACTIVE') NOT IN ('RETRACTED', 'REJECTED')
                      AND (sub_ru.metadata->>'investigation_id')::int = %s
                ), 1) AS corroboration_count,
                ra.title         AS article_title,
                ra.publish_date,
                ra.author,
                ra.scraped_at AS captured_at,
                ra.content_sha256,
                ra.snapshot_path,
                ru.url           AS source_url,
                ru.ingested_at,
                ru.archive_url,
                s.name           AS source_name,
                s.epistemic_trust_score,
                ec.model_version,
                ec.prompt_version,
                COALESCE(
                    (ec.ai_metadata->>'source_passage_verbatim')::boolean,
                    ec.quote_context <> ''
                        AND POSITION(ec.quote_context IN ra.raw_text) > 0,
                    FALSE
                ) AS passage_is_exact,
                COALESCE(ec.ai_metadata->>'source_passage_origin', 'LEGACY_UNVERIFIED')
                    AS passage_origin,
                cp.internet_original_url   AS original_url,
                cp.internet_original_source AS original_source,
                cp.neo4j_stance,
                cp.neo4j_matched_claim_id,
                cp.neo4j_similarity,
                cp.stance_method,
                cp.stance_model_version,
                cp.stance_prompt_version,
                cp.stance_assessed_at
            FROM extracted_claims ec
            JOIN raw_articles ra ON ec.article_id = ra.id
            JOIN raw_urls     ru ON ra.url_id = ru.id
            JOIN sources       s ON ru.source_id = s.id
            LEFT JOIN claim_provenance cp ON cp.claim_id = ec.id
            WHERE (ru.metadata->>'investigation_id')::int = %s
              AND ec.status IN ('GRAPH_COMMITTED', 'AUTO_APPROVE')
              AND COALESCE(ec.lifecycle, 'ACTIVE') NOT IN ('RETRACTED', 'REJECTED')
            ORDER BY corroboration_count DESC, ec.epistemic_score DESC
            LIMIT 5000
        """, (investigation_id, investigation_id))
        cols = [d[0] for d in cur.description]
        return [dict(zip(cols, row)) for row in cur.fetchall()]


def _fetch_investigation_leads(pg_conn, investigation_id: int) -> list[dict]:
    """Pull all leads (explored, pending, skipped) for this investigation."""
    with pg_conn.cursor() as cur:
        cur.execute("""
            SELECT entity_name, lead_type, priority, status, created_at
            FROM investigation_leads
            WHERE investigation_id = %s
            ORDER BY priority DESC, created_at ASC
        """, (investigation_id,))
        cols = [d[0] for d in cur.description]
        return [dict(zip(cols, row)) for row in cur.fetchall()]


def _fetch_investigation_sources(pg_conn, investigation_id: int) -> list[dict]:
    """Pull all unique sources used in this investigation."""
    with pg_conn.cursor() as cur:
        cur.execute("""
            SELECT DISTINCT s.name, s.domain, s.epistemic_trust_score,
                   COUNT(ec.id) AS claim_count
            FROM extracted_claims ec
            JOIN raw_articles ra ON ec.article_id = ra.id
            JOIN raw_urls     ru ON ra.url_id = ru.id
            JOIN sources       s ON ru.source_id = s.id
            WHERE (ru.metadata->>'investigation_id')::int = %s
              AND ec.status IN ('GRAPH_COMMITTED', 'AUTO_APPROVE')
              AND COALESCE(ec.lifecycle, 'ACTIVE') NOT IN ('RETRACTED', 'REJECTED')
            GROUP BY s.name, s.domain, s.epistemic_trust_score
            ORDER BY claim_count DESC, s.epistemic_trust_score DESC
            LIMIT 200
        """, (investigation_id,))
        cols = [d[0] for d in cur.description]
        return [dict(zip(cols, row)) for row in cur.fetchall()]


def _fetch_investigation_evidence_counts(pg_conn, investigation_id: int) -> dict:
    """Return evidence volume and uncalibrated path/prediction support metrics."""
    with pg_conn.cursor() as cur:
        cur.execute("""
            SELECT
                COUNT(DISTINCT ec.article_id) AS document_count,
                COUNT(DISTINCT ru.source_id) AS source_count,
                COUNT(DISTINCT cc.raw_article_id) AS corroborating_article_count,
                COUNT(DISTINCT ec.id) AS reference_count
            FROM extracted_claims ec
            JOIN raw_articles ra ON ec.article_id = ra.id
            JOIN raw_urls ru ON ra.url_id = ru.id
            LEFT JOIN claim_corroborations cc ON cc.claim_id = ec.id
            WHERE (ru.metadata->>'investigation_id')::int = %s
              AND ec.status IN ('GRAPH_COMMITTED', 'AUTO_APPROVE')
              AND COALESCE(ec.lifecycle, 'ACTIVE') NOT IN ('RETRACTED', 'REJECTED')
        """, (investigation_id,))
        row = cur.fetchone()
        cols = [d[0] for d in cur.description]
        if not row:
            data = {
                "document_count": 0,
                "source_count": 0,
                "corroborating_article_count": 0,
                "reference_count": 0,
            }
        else:
            data = dict(zip(cols, row))

        cur.execute(
            "SELECT findings->'evidence_assessment' FROM investigations WHERE id = %s",
            (investigation_id,),
        )
        assessment_row = cur.fetchone()
        assessment = assessment_row[0] if assessment_row else {}
        assessment = assessment if isinstance(assessment, dict) else {}
        cur.execute(
            """
            SELECT status, COUNT(*)
            FROM investigation_predictions
            WHERE investigation_id = %s
            GROUP BY status
            """,
            (investigation_id,),
        )
        prediction_counts = {status: int(count) for status, count in cur.fetchall()}
        return {
            "document_count": int(data.get('document_count') or 0),
            "source_count": int(data.get('source_count') or 0),
            "corroborating_article_count": int(data.get('corroborating_article_count') or 0),
            "reference_count": int(data.get('reference_count') or 0),
            "hard_anchor_path_count": int(assessment.get('hard_anchor_path_count') or 0),
            "soft_anchor_path_count": int(assessment.get('soft_anchor_path_count') or 0),
            "path_search_truncated": bool(assessment.get('path_search_truncated', False)),
            "confirmed_predictions": prediction_counts.get('CONFIRMED', 0),
            "refuted_predictions": prediction_counts.get('REFUTED', 0),
            "inconclusive_predictions": prediction_counts.get('INCONCLUSIVE', 0),
        }


def _fetch_investigation_ledger(pg_conn, investigation_id: int) -> tuple[list[dict], list[dict]]:
    """Fetch the complete search and prediction records for report provenance."""
    with pg_conn.cursor() as cur:
        cur.execute(
            """
            SELECT id, lead_id, query, provider, status, started_at, completed_at,
                   result_count, url_count, attached_url_count, error
            FROM investigation_searches
            WHERE investigation_id = %s
            ORDER BY started_at ASC, id ASC
            """,
            (investigation_id,),
        )
        columns = [column[0] for column in cur.description]
        searches = [dict(zip(columns, row)) for row in cur.fetchall()]

        cur.execute(
            """
            SELECT id, prediction, verification_plan, status, registered_at,
                   checked_at, outcome_notes, verification_search_id
            FROM investigation_predictions
            WHERE investigation_id = %s
            ORDER BY registered_at ASC, id ASC
            """,
            (investigation_id,),
        )
        columns = [column[0] for column in cur.description]
        predictions = [dict(zip(columns, row)) for row in cur.fetchall()]
    return searches, predictions


def _format_report_time(value: object) -> str:
    if isinstance(value, datetime):
        timestamp = value if value.tzinfo else value.replace(tzinfo=timezone.utc)
        return timestamp.astimezone(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    return str(value) if value is not None else "time not recorded"


def _one_report_line(value: object, max_length: int = 500) -> str:
    text = re.sub(r"\s+", " ", str(value or "")).strip()
    return text[:max_length]


def _build_search_prediction_ledger(searches: list[dict], predictions: list[dict]) -> str:
    """Render auditable search misses and registered prediction outcomes without synthesis."""
    lines = [
        "Search records describe what was queried and what the provider returned; "
        "a zero-result search is a recorded miss, not proof that something does not exist.",
        "",
        "## Search log",
    ]
    if searches:
        for search in searches:
            result_count = search.get("result_count")
            result_summary = (
                "zero results (search miss; not proof of absence)"
                if result_count == 0
                else f"{result_count} results"
                if result_count is not None
                else "result count not recorded"
            )
            metrics = [
                f"{result_summary}; provider: {_one_report_line(search.get('provider')) or 'unknown'}",
                f"URLs: {search.get('url_count') if search.get('url_count') is not None else 'not recorded'}",
                f"attached: {search.get('attached_url_count') if search.get('attached_url_count') is not None else 'not recorded'}",
            ]
            query = _one_report_line(search.get("query"))
            line = (
                f"- Search #{search.get('id')} · {_format_report_time(search.get('started_at'))} · "
                f"{_one_report_line(search.get('status')) or 'UNKNOWN'} · {query} — "
                + ", ".join(metrics)
            )
            if search.get("completed_at"):
                line += f" · completed {_format_report_time(search.get('completed_at'))}"
            if search.get("error"):
                line += f" · error: {_one_report_line(search.get('error'), 300)}"
            lines.append(line)
    else:
        lines.append("- No searches have been logged; search coverage cannot be assessed.")

    lines.extend(["", "## Pre-registered predictions"])
    searches_by_id = {str(search.get("id")): search for search in searches}
    if predictions:
        for prediction in predictions:
            line = (
                f"- Prediction #{prediction.get('id')} · registered "
                f"{_format_report_time(prediction.get('registered_at'))} · "
                f"{_one_report_line(prediction.get('status')) or 'UNKNOWN'}: "
                f"{_one_report_line(prediction.get('prediction'))}"
            )
            plan = _one_report_line(prediction.get("verification_plan"))
            if plan:
                line += f" · verification plan: {plan}"
            if prediction.get("checked_at"):
                line += f" · checked {_format_report_time(prediction.get('checked_at'))}"
            if prediction.get("outcome_notes"):
                line += f" · outcome: {_one_report_line(prediction.get('outcome_notes'))}"
            verification_id = prediction.get("verification_search_id")
            if verification_id is not None:
                search = searches_by_id.get(str(verification_id))
                if search:
                    line += (
                        f" · verification search #{verification_id} "
                        f"({_format_report_time(search.get('started_at'))}; "
                        f"{_one_report_line(search.get('query'))})"
                    )
                else:
                    line += f" · verification search #{verification_id} is not present in the search log"
            lines.append(line)
    else:
        lines.append("- No pre-registered predictions have been recorded.")
    return "\n".join(lines)


# ─────────────────────────────────────────────────────────────────────────────
# Utilities
# ─────────────────────────────────────────────────────────────────────────────

def _chapter_hash(
    items: object,
    support_metrics: Optional[dict] = None,
    target: Optional[str] = None,
) -> str:
    """Hash all report inputs that can change a chapter, not only its claim IDs."""
    payload = {
        "version": 2,
        "items": items,
        "support_metrics": support_metrics or {},
        "target": target,
    }
    serialized = json.dumps(payload, sort_keys=True, default=str, separators=(",", ":"))
    return hashlib.sha256(serialized.encode("utf-8")).hexdigest()


_TIMELINE_DATE_FORMATS = (
    "%Y-%m-%d",
    "%Y-%m",
    "%Y",
    "%d %B %Y",
    "%d %b %Y",
    "%B %d, %Y",
    "%b %d, %Y",
    "%B %Y",
    "%b %Y",
)


def _parse_temporal_anchor(value: object) -> Optional[datetime]:
    """Parse common date anchors; keep unparseable or relative dates explicitly unordered."""
    if isinstance(value, datetime):
        return value.astimezone(timezone.utc).replace(tzinfo=None) if value.tzinfo else value
    if isinstance(value, date):
        return datetime(value.year, value.month, value.day)
    if value is None:
        return None

    text = str(value).strip()
    if not text:
        return None
    iso_text = text[:-1] + "+00:00" if text.endswith("Z") else text
    try:
        parsed = datetime.fromisoformat(iso_text)
        return parsed.astimezone(timezone.utc).replace(tzinfo=None) if parsed.tzinfo else parsed
    except ValueError:
        pass

    for date_format in _TIMELINE_DATE_FORMATS:
        try:
            return datetime.strptime(text, date_format)
        except ValueError:
            continue

    year_match = re.search(r"\b((?:19|20)\d{2})\b", text)
    if year_match:
        return datetime(int(year_match.group(1)), 1, 1)
    return None


def _timeline_sort_key(claim: dict) -> tuple:
    anchor = claim.get("temporal_anchor")
    parsed = _parse_temporal_anchor(anchor)
    return (
        parsed is None,
        parsed or datetime.max,
        str(anchor or "").casefold(),
        str(claim.get("claim_id") or ""),
    )


def _load_chapter_relevance_state(report: dict, chapter_key: str) -> dict:
    """Return a per-chapter relevance cache that is independent across chapters."""
    states = report.get('_chapter_evidence_state', {}) if isinstance(report, dict) else {}
    state = states.get(chapter_key, {}) if isinstance(states, dict) else {}
    return {
        "relevant_claim_ids": [str(cid) for cid in state.get("relevant_claim_ids", []) if cid is not None],
        "ignored_claim_ids": [str(cid) for cid in state.get("ignored_claim_ids", []) if cid is not None],
        "context_claim_ids": [str(cid) for cid in state.get("context_claim_ids", []) if cid is not None],
    }


def _save_chapter_relevance_state(report: dict, chapter_key: str, state: dict):
    """Persist the chapter-level relevance cache in the report object."""
    if not isinstance(report, dict):
        return
    states = report.setdefault('_chapter_evidence_state', {})
    states[chapter_key] = {
        "relevant_claim_ids": sorted(set(str(cid) for cid in state.get("relevant_claim_ids", []))),
        "ignored_claim_ids": sorted(set(str(cid) for cid in state.get("ignored_claim_ids", []))),
        "context_claim_ids": sorted(set(str(cid) for cid in state.get("context_claim_ids", []))),
    }


def _plan_chapter_evidence(claims: list[dict], final_content: str, chapter_state: Optional[dict] = None):
    """Split chapter inputs into existing / new / context-only buckets using chapter-local relevance state."""
    chapter_state = chapter_state or {
        "relevant_claim_ids": [],
        "ignored_claim_ids": [],
        "context_claim_ids": [],
    }
    relevant_ids = {str(cid) for cid in chapter_state.get("relevant_claim_ids", [])}
    ignored_ids = {str(cid) for cid in chapter_state.get("ignored_claim_ids", [])}
    context_ids = {str(cid) for cid in chapter_state.get("context_claim_ids", [])}

    existing_content_ids = {
        str(c.get('claim_id'))
        for c in claims
        if c.get('claim_id') and f"[REF:{c.get('claim_id')}]" in (final_content or "")
    }

    new_claims = []
    existing_claims = []
    context_claims = []

    for claim in claims:
        cid = str(claim.get('claim_id'))
        if not cid:
            continue
        if cid in existing_content_ids:
            existing_claims.append(claim)
        elif cid in ignored_ids or cid in context_ids:
            context_claims.append(claim)
        else:
            new_claims.append(claim)

    # If the chapter has already marked these claims relevant in a prior pass,
    # they are still fundamentally new to the current draft and should not be
    # silently suppressed as context-only. That preserves chapter-local relevance.
    if relevant_ids:
        prior_relevant_ids = {cid for cid in relevant_ids if cid not in existing_content_ids and cid not in ignored_ids}
        if prior_relevant_ids:
            out_of_band = [c for c in claims if str(c.get('claim_id')) in prior_relevant_ids]
            new_claims = [c for c in new_claims if str(c.get('claim_id')) not in prior_relevant_ids] + out_of_band

    return new_claims, existing_claims, context_claims


def _extract_open_intelligence_gaps(report_text: str) -> list[dict]:
    """Parse report content for Open Intelligence Gap lines and return normalized lead candidates."""
    if not report_text:
        return []

    matches = []
    pattern = re.compile(
        r"Open Intelligence Gap:\s*\[(?P<lead_type>[^\]]+)\]\s*\*\*(?P<entity_name>.+?)\*\*\s*\(priority\s*(?P<priority>\d+)\)",
        re.IGNORECASE,
    )
    for line in report_text.splitlines():
        m = pattern.search(line)
        if not m:
            continue
        lead_type = (m.group("lead_type") or "GENERAL").strip().upper()
        entity = (m.group("entity_name") or "").strip()
        priority = int(m.group("priority") or 0)
        if entity:
            matches.append({
                "entity_name": entity,
                "lead_type": lead_type,
                "priority": priority,
                "context": f"Re-seeded from Open Intelligence Gaps chapter: {line.strip()}",
            })
    return matches


def _persist_open_intelligence_gaps(pg_conn, investigation_id: int, report: dict) -> int:
    """Upsert any Open Intelligence Gaps found in the live report back into investigation_leads."""
    leads_to_insert: list[dict] = []
    for chapter in report.values():
        if not isinstance(chapter, dict):
            continue
        content = chapter.get("content") or ""
        for gap in _extract_open_intelligence_gaps(content):
            leads_to_insert.append(gap)

    if not leads_to_insert:
        return 0

    unique_by_entity: dict[str, dict] = {}
    for gap in leads_to_insert:
        unique_by_entity[gap["entity_name"]] = gap

    conn = _ensure_pg_connection(pg_conn)
    owns_connection = conn is not pg_conn
    inserted = 0
    try:
        with conn.cursor() as cur:
            for gap in unique_by_entity.values():
                cur.execute(
                    """
                    INSERT INTO investigation_leads
                        (investigation_id, entity_name, lead_type, priority, status, context)
                    VALUES (%s, %s, %s, %s, 'PENDING', %s)
                    ON CONFLICT (investigation_id, entity_name)
                    DO UPDATE SET
                        lead_type = EXCLUDED.lead_type,
                        priority = GREATEST(investigation_leads.priority, EXCLUDED.priority),
                        context = EXCLUDED.context
                    WHERE investigation_leads.status = 'PENDING'
                    """,
                    (
                        investigation_id,
                        gap["entity_name"],
                        gap["lead_type"],
                        gap["priority"],
                        gap["context"],
                    ),
                )
                inserted += cur.rowcount
        conn.commit()
        return inserted
    finally:
        if owns_connection:
            try:
                conn.close()
            except Exception:
                pass


def _normalize_response_content(response: object) -> str:
    """Accept common LLM response shapes and return the text body if available."""
    if response is None:
        return ""
    if isinstance(response, str):
        return response
    if isinstance(response, dict):
        for key in ("content", "text", "message", "output", "response", "value"):
            value = response.get(key)
            if isinstance(value, str):
                return value
            if isinstance(value, dict):
                nested = _normalize_response_content(value)
                if nested:
                    return nested
        if len(response) == 1:
            return _normalize_response_content(next(iter(response.values())))
        return ""
    for attr in ("content", "text", "output_text"):
        value = getattr(response, attr, None)
        if isinstance(value, str) and value:
            return value
    if hasattr(response, "message"):
        message = getattr(response, "message")
        if isinstance(message, str):
            return message
        if isinstance(message, dict):
            return _normalize_response_content(message)
        content = getattr(message, "content", None)
        if isinstance(content, str):
            return content
    if hasattr(response, "model_dump"):
        try:
            dumped = response.model_dump()
            if isinstance(dumped, dict):
                return _normalize_response_content(dumped)
        except Exception:
            pass
    return ""


def _claim_line(c: dict) -> str:
    """Format a claim with its uncalibrated score, source-origin count, and stance."""
    corroboration = int(c.get('corroboration_count') or 1)
    stored_score = c.get('evidence_routing_score', c.get('epistemic_score'))
    evidence_routing_score = float(0.5 if stored_score is None else stored_score)
    pred  = str(c.get('predicate') or '').replace('_', ' ').lower()
    statement = str(c.get('claim_statement') or '').strip()
    fallback_statement = f"{c['subject']} {pred} {c['object_entity']}"
    line  = f"[REF:{c['claim_id']}] {statement or fallback_statement}"
    if c.get('temporal_anchor'): line += f" (event date as recorded: {c['temporal_anchor']})"
    if c.get('spatial_anchor'):  line += f" (where: {c['spatial_anchor']})"
    if c.get('quote_context'):
        exact = c.get('passage_is_exact') is True
        origin = c.get('passage_origin') or 'LEGACY_UNVERIFIED'
        if origin == 'CAPTURED_TRANSCRIPT':
            passage_label = "Speech-to-text transcript (not verbatim-verified against original audio)"
        elif origin == 'TRANSLATED_TRANSCRIPT':
            passage_label = "Translated speech-to-text transcript (not verbatim-verified against original audio)"
        elif origin == 'MODEL_GENERATED_VISUAL_NARRATIVE':
            passage_label = "Model-generated visual description (not source text)"
        elif exact:
            passage_label = "Exact passage match in captured source text"
        else:
            passage_label = "Unverified model-selected passage (not an exact source match)"
        line += f'\n   {passage_label}: "{str(c["quote_context"])}"'
    src = c.get('original_source') or c.get('source_name') or 'Unknown'
    url = c.get('original_url') or c.get('source_url') or 'N/A'
    stance = str(c.get('neo4j_stance') or '').upper()
    matched = c.get('neo4j_matched_claim_id')
    similarity = c.get('neo4j_similarity')
    stance_suffix = ""
    if stance:
        stance_suffix = (
            f" | Stance: {stance.lower()} (automated relation assessment; "
            f"{c.get('stance_method') or 'method unknown; legacy record'})"
        )
        if matched:
            stance_suffix += f" | Matched claim: {matched}"
        if similarity is not None:
            stance_suffix += f" | Similarity: {round(float(similarity), 2)}"
        stance_suffix += " | Not source verification or human confirmation"
        if c.get('stance_model_version'):
            stance_suffix += f" | Model: {c['stance_model_version']}"
        if c.get('stance_prompt_version'):
            stance_suffix += f" | Prompt: {c['stance_prompt_version']}"
    line += (
        f"\n   Source: {src} | URL: {url} | "
        f"Author: {str(c.get('author') or 'Unknown')} | "
        f"Source publication date: {str(c.get('publish_date') or 'Unknown')} | "
        f"Ingested: {str(c.get('ingested_at') or 'Unknown')} | "
        f"Captured: {str(c.get('captured_at') or 'Unknown')} | "
        f"Document SHA-256: {str(c.get('content_sha256') or 'Unknown')} | "
        f"Snapshot: {str(c.get('snapshot_path') or 'Unavailable')} | "
        f"Extraction model/prompt: {c.get('model_version') or 'Unknown'}/{c.get('prompt_version') or 'Unknown'} | "
        f"Evidence/routing score (uncalibrated heuristic, not probability): {round(evidence_routing_score, 2)} | "
        f"Distinct source origins: {corroboration}{stance_suffix}"
    )
    return line


def _reference_record(claim: dict) -> dict:
    stored_score = claim.get('evidence_routing_score', claim.get('epistemic_score'))
    evidence_routing_score = float(0.5 if stored_score is None else stored_score)
    return {
        "claim_id": str(claim.get('claim_id') or ''),
        "source_name": claim.get('original_source') or claim.get('source_name') or 'Unknown',
        "source_url": claim.get('original_url') or claim.get('source_url') or '',
        "publish_date": str(claim.get('publish_date') or ''),
        "author": claim.get('author') or '',
        "captured_at": str(claim.get('captured_at') or ''),
        "ingested_at": str(claim.get('ingested_at') or ''),
        "archive_url": claim.get('archive_url') or '',
        "content_sha256": claim.get('content_sha256') or '',
        "snapshot_path": claim.get('snapshot_path') or '',
        "passage_is_exact": claim.get('passage_is_exact') is True,
        "passage_origin": claim.get('passage_origin') or 'LEGACY_UNVERIFIED',
        "model_version": claim.get('model_version') or '',
        "prompt_version": claim.get('prompt_version') or '',
        "article_title": claim.get('article_title') or '',
        "quote_context": claim.get('quote_context') or '',
        "evidence_routing_score": evidence_routing_score,
        "epistemic_score": evidence_routing_score,
        "corroboration_count": claim.get('corroboration_count', 1),
        "stance": claim.get('neo4j_stance') or '',
        "stance_method": claim.get('stance_method') or '',
        "stance_model_version": claim.get('stance_model_version') or '',
        "stance_prompt_version": claim.get('stance_prompt_version') or '',
        "stance_assessed_at": str(claim.get('stance_assessed_at') or ''),
    }


def _fetch_evidence_context(pg_conn, claims: list[dict], max_claims: int = 12) -> list[str]:
    """Pull compact article text context for claims that lack clear quotation context."""
    if not pg_conn or not claims:
        return []

    claim_ids = [c.get('claim_id') for c in claims if c.get('claim_id')]
    if not claim_ids:
        return []

    with pg_conn.cursor() as cur:
        cur.execute("""
            SELECT ec.id, ra.raw_text
            FROM extracted_claims ec
            JOIN raw_articles ra ON ec.article_id = ra.id
            WHERE ec.id = ANY(%s)
        """, (claim_ids,))
        rows = cur.fetchall()

    context_rows = []
    for claim_id, raw_text in rows:
        if not raw_text:
            continue
        compact = re.sub(r"\s+", " ", str(raw_text))[:900]
        context_rows.append((claim_id, compact))

    if not context_rows:
        return []

    return [
        f"[REF:{claim_id}] Article context: {text}"
        for claim_id, text in context_rows[:max_claims]
    ]


def _select_relevant_context(claims_used: list[dict], evidence_context: list[str]) -> list[str]:
    """Return only evidence context tied to ambiguous or weakly supported claims."""
    if not claims_used or not evidence_context:
        return []

    relevant: list[str] = []
    ambiguous_claim_ids = {
        str(c.get('claim_id'))
        for c in claims_used
        if c.get('claim_id') and not (c.get('quote_context') or c.get('source_url') or c.get('original_url') or c.get('source_name') or c.get('original_source'))
    }

    for ctx in evidence_context:
        if any(f"[REF:{claim_id}]" in ctx for claim_id in ambiguous_claim_ids):
            relevant.append(ctx)

    if relevant:
        return relevant

    claim_ids = {str(c.get('claim_id')) for c in claims_used if c.get('claim_id')}
    for ctx in evidence_context:
        if any(f"[REF:{claim_id}]" in ctx for claim_id in claim_ids):
            relevant.append(ctx)

    return relevant[:6]


# ─────────────────────────────────────────────────────────────────────────────
# LLM Section Generator (self-hosted only)
# ─────────────────────────────────────────────────────────────────────────────

def _build_support_summary(claims: list[dict], support_metrics: Optional[dict] = None) -> str:
    """Create a compact evidence-support block for the chapter prompt."""
    document_count = int((support_metrics or {}).get('document_count') or 0)
    source_count = int((support_metrics or {}).get('source_count') or 0)
    corroborating_article_count = int(
        (support_metrics or {}).get('corroborating_article_count') or 0
    )
    reference_count = int((support_metrics or {}).get('reference_count') or 0)
    hard_paths = int((support_metrics or {}).get('hard_anchor_path_count') or 0)
    soft_paths = int((support_metrics or {}).get('soft_anchor_path_count') or 0)

    if not any([
        document_count,
        source_count,
        corroborating_article_count,
        reference_count,
    ]):
        document_count = len({c.get('article_id') for c in claims if c.get('article_id')})
        source_count = len({c.get('source_id') or c.get('source_name') or c.get('original_source') or c.get('source_url') for c in claims if c.get('source_id') or c.get('source_name') or c.get('original_source') or c.get('source_url')})
        reference_count = len(claims)

    return "\n".join([
        "### Evidence Support Summary",
        f"- Documents: {document_count}",
        f"- Source records: {source_count}",
        f"- Corroborating articles: {corroborating_article_count}",
        f"- Claim references: {reference_count}",
        f"- Independent hard-anchor paths found: {hard_paths}",
        f"- Soft-anchor paths found: {soft_paths}",
        f"- Pre-registered predictions confirmed: {int((support_metrics or {}).get('confirmed_predictions') or 0)}",
        f"- Pre-registered predictions refuted: {int((support_metrics or {}).get('refuted_predictions') or 0)}",
        f"- Pre-registered predictions inconclusive: {int((support_metrics or {}).get('inconclusive_predictions') or 0)}",
        f"- Path search truncated: {bool((support_metrics or {}).get('path_search_truncated', False))}",
        "- Path counts come from a bounded greedy search and are not guaranteed maximum counts.",
        "- No calibrated probability is available.",
    ])


def _generate_chapter(
    investigation_target: str,
    chapter_title: str,
    instruction: str,
    facts: list[str],
    existing_content: Optional[str] = None,
    max_facts: int = 40,
    evidence_context: Optional[list[str]] = None,
    new_facts: Optional[list[str]] = None,
    existing_facts: Optional[list[str]] = None,
    support_metrics: Optional[dict] = None,
) -> str:
    """Revise an existing chapter in place using the local LLM."""
    support_summary = (
        _build_support_summary([], support_metrics)
        if support_metrics is not None
        else "Not supplied for this chapter. Do not treat missing metrics as zero or infer support."
    )

    parts = [
        f"You are writing a formal intelligence investigation dossier about: \"{investigation_target}\".",
        f"Write the chapter titled: \"{chapter_title}\".",
        "",
        "MISSION:",
        instruction,
        "",
        "EVIDENCE SUPPORT SUMMARY:",
        support_summary,
        "",
        "STRICT RULES:",
        "1. Write impartially in precise, third-person report prose. Distinguish recorded claims from analyst assessment.",
        "2. Revise the existing chapter in place. Preserve what remains accurate and useful, but remove or rewrite anything that is stale, unsupported, or out of context.",
        "3. Do not repeat material already covered elsewhere. Update only what this chapter owns and remove stale or superseded content.",
        "4. Be concise but sufficient to substantiate the findings. Prioritize material facts and avoid filler, repeated summaries, and unsupported context.",
        "5. Explain the reasoning from evidence to assessment; label inference, uncertainty, and alternative explanations instead of presenting them as observed facts.",
        "6. Where an analytical judgment is useful, include a concise Assessment that explains why this matters and what remains uncertain.",
        "7. Compare NEW EVIDENCE TO INCORPORATE with ALREADY INTEGRATED EVIDENCE; include only material information relevant to this chapter.",
        "8. Every factual statement MUST include an inline citation immediately after the sentence or clause using [REF:<id>]. Do not leave factual claims uncited.",
        "9. Do not rely on a chapter-end references section alone. The paragraph itself must be verifiable on the fly.",
        "10. Do not duplicate a references section in each chapter; citations resolve to the dossier's shared References list.",
        "11. Use markdown: ## for section headers, **bold** for key names.",
        "12. DO NOT hallucinate. Only use the provided facts. Do not invent claims.",
        "13. If a claim is unclear or needs additional context, use the optional evidence context provided below and avoid speculation.",
        "14. When a claim has few distinct source origins, no independent anchor path, or unresolved contradictions, state that limitation explicitly.",
        "15. Use support language such as 'evidence suggests', 'strongly supported by N independent chains', or 'insufficient evidence'; do not convert internal epistemic scores into probabilities.",
        "16. Never describe a claim as proven or verified solely because it is present in the graph or has a high internal score.",
        "17. If multiple claims point to the same pattern, explain the implication and the reasoning trail from evidence to conclusion.",
        "18. Where relevant, surface connected entities, source-origin diversity, typed anchor paths, pre-registered prediction outcomes, search limitations, and contradictions.",
        "19. Use the Evidence Support Summary as context; report only metrics that materially clarify this chapter and do not repeat the full block in every chapter.",
        "20. Use clear headings, short paragraphs, and lists when they improve scanning; do not rely on emoji or color alone to convey status.",
        "21. OUTPUT: Return only raw JSON matching the schema. No code blocks. No commentary.",
    ]

    objective = (support_metrics or {}).get("investigation_objective")
    goal_type = (support_metrics or {}).get("investigation_goal_type")
    subject_type = (support_metrics or {}).get("investigation_subject_type")
    subject_type_source = (support_metrics or {}).get("subject_type_source")
    if objective or goal_type or subject_type:
        parts += [
            "",
            "INVESTIGATION SCOPE:",
            f"- Analyst-selected investigation type: {goal_type or 'Not specified'}",
            f"- Analyst-stated objective: {objective or 'Not supplied'}",
            f"- Primary subject type: {subject_type or 'Unspecified'}",
            f"- Subject type provenance: {subject_type_source or 'Not recorded'}",
            "Use this scope to prioritize relevant evidence; do not broaden the case or silently redefine its objective.",
            "Treat an automated subject type as a suggestion, not as a factual finding.",
        ]

    if existing_content:
        parts += ["", "=== EXISTING CONTENT (REVISE IN PLACE; KEEP WHAT IS STILL TRUE, DELETE OR UPDATE WHAT IS OUTDATED) ===", existing_content, ""]

    if evidence_context:
        parts += ["", "=== OPTIONAL EVIDENCE CONTEXT (USE WHEN A CLAIM IS AMBIGUOUS OR NEEDS SUPPORT) ==="]
        for ctx in evidence_context:
            parts.append(ctx)
        parts.append("")

    if new_facts:
        parts += ["", "=== NEW EVIDENCE TO INCORPORATE ==="]
        for f in new_facts[:max_facts]:
            parts.append(f)
        parts.append("")

    if existing_facts:
        parts += ["", "=== ALREADY INTEGRATED EVIDENCE ==="]
        for f in existing_facts[:max_facts]:
            parts.append(f)
        parts.append("")

    parts.append("=== EVIDENCE BASE ===")
    for f in facts[:max_facts]:
        parts.append(f)

    prompt = "\n".join(parts)
    
    try:
        resp = llm_pool.chat_completions_create(
            model='TIER_HEAVY',
            messages=[{"role": "user", "content": prompt}],
            response_model=ChapterSection,
            temperature=0.3,
        )
        return _normalize_response_content(resp)
    except Exception as e:
        print(f"  [ReportWriter] LLM error in '{chapter_title}': {e}")
        return ""


# ─────────────────────────────────────────────────────────────────────────────
# Chapter Builders
# ─────────────────────────────────────────────────────────────────────────────

def _build_sitrep(target: str, claims: list[dict], leads: list[dict],
                  inv_meta: dict, existing: Optional[str],
                  evidence_context: Optional[list[str]] = None,
                  new_facts: Optional[list[str]] = None,
                  existing_facts: Optional[list[str]] = None,
                  support_metrics: Optional[dict] = None) -> str:
    """Chapter 1: Executive Situation Report (live-updated)."""
    if not claims:
        return f"No claims have been committed for this investigation of {target} yet."
    explored  = sum(1 for l in leads if l['status'] == 'EXPLORED')
    pending   = sum(1 for l in leads if l['status'] == 'PENDING')
    total_cls = len(claims)
    contra    = sum(1 for c in claims if c['claim_status'] == 'CONTRADICTED')
    top_facts = [_claim_line(c) for c in claims[:15]]
    
    instruction = (
        f"Write an executive situation report (SITREP) for this active investigation. "
        f"Cover: (1) what is being investigated and why, (2) current status summary, "
        f"(3) most significant findings so far, (4) outstanding threads. "
        f"Stats: {total_cls} claims extracted, {explored} leads explored, "
        f"{pending} leads pending, {contra} contradicted claims."
    )
    return _generate_chapter(target, "Executive Situation Report", instruction, top_facts, existing, evidence_context=evidence_context, new_facts=new_facts, existing_facts=existing_facts, support_metrics=support_metrics)


def _build_target_profile(target: str, claims: list[dict], existing: Optional[str],
                          evidence_context: Optional[list[str]] = None,
                          new_facts: Optional[list[str]] = None,
                          existing_facts: Optional[list[str]] = None,
                          support_metrics: Optional[dict] = None) -> str:
    """Chapter 2: Target Profile & Background."""
    if not claims:
        return f"No profile evidence about {target} has been committed yet."
    # Filter for identity/classification claims
    profile_preds = {'IS_A','SUBCLASS_OF','IS_TYPE_OF','WAS_BORN_IN','FOUNDED_IN',
                     'ALIAS_OF','ALSO_KNOWN_AS','HAS_NATIONALITY','IS_MEMBER_OF',
                     'HAS_ROLE','HAS_POSITION','IS_AFFILIATED_WITH'}
    profile_claims = [c for c in claims if str(c.get('predicate','')).upper() in profile_preds]
    all_claims = profile_claims[:40] or claims[:40]
    facts = [_claim_line(c) for c in all_claims]
    instruction = (
        "Write an evidence-based profile of the primary investigation subject. "
        "Describe the subject as an organization, person, event, or technical identifier only when "
        "the recorded subject classification and source evidence support that framing. Cover the "
        "relevant identity, background, dates, locations, affiliations, roles, or technical attributes. "
        "Do not force person-biographical sections onto an organization, event, or identifier."
    )
    return _generate_chapter(target, "Target Profile & Background", instruction, facts, existing, evidence_context=evidence_context, new_facts=new_facts, existing_facts=existing_facts, support_metrics=support_metrics)


def _build_timeline(target: str, claims: list[dict], existing: Optional[str],
                    evidence_context: Optional[list[str]] = None,
                    new_facts: Optional[list[str]] = None,
                    existing_facts: Optional[list[str]] = None,
                    support_metrics: Optional[dict] = None) -> str:
    """Chapter 3: Chronological Event Timeline."""
    timed = [c for c in claims if c.get('temporal_anchor') and str(c['temporal_anchor']).strip()]
    timed.sort(key=_timeline_sort_key)
    facts = [_claim_line(c) for c in timed[:60]]
    if not facts:
        return ""
    instruction = (
        "Analyze the temporal evolution of the investigation in a strict chronological timeline of all dated events and facts. "
        "Sort by event date, not source publication date. Preserve approximate or ambiguous dates as recorded and distinguish them from exact dates. "
        "Treat missing years as unobserved, not as proof that nothing happened, and do not invent intermediate events. "
        "Format each entry as: **[DATE]** — Event description [REF:id]. "
        "Use concise entries with the source citation adjacent to each event. "
        "Cover the full span of the investigation from earliest to most recent."
    )
    return _generate_chapter(target, "Chronological Event Timeline", instruction, facts, existing, evidence_context=evidence_context, new_facts=new_facts, existing_facts=existing_facts, support_metrics=support_metrics)


def _build_actors_map(target: str, claims: list[dict], existing: Optional[str],
                      evidence_context: Optional[list[str]] = None,
                      new_facts: Optional[list[str]] = None,
                      existing_facts: Optional[list[str]] = None,
                      support_metrics: Optional[dict] = None) -> str:
    """Chapter 4: Key Actors & Network Map."""
    if not claims:
        return f"No actor or relationship evidence about {target} has been committed yet."
    actor_preds = {'WORKS_FOR','IS_FUNDED_BY','IS_ASSOCIATED_WITH','CONTROLS','OWNS',
                   'IS_DIRECTOR_OF','IS_CEO_OF','IS_MEMBER_OF','COLLABORATED_WITH',
                   'IS_PARTNER_OF','HIRED','APPOINTED','WAS_ARRESTED_BY'}
    actor_claims = [c for c in claims if str(c.get('predicate','')).upper() in actor_preds]
    all_claims = actor_claims[:50] or claims[:30]
    facts = [_claim_line(c) for c in all_claims]
    instruction = (
        "Write the key actors and network map section. "
        "Identify and describe all named individuals, organisations, and entities "
        "involved with the target. Describe each actor's role and relationship. "
        "Use **Actor Name** (Role) format for each person or organisation. "
        "Where a relationship chain is salient, include a compact inline diagram line using the form: GRAPH: Person ↓ Organizations ↓ Companies ↓ Events ↓ Locations."
    )
    return _generate_chapter(target, "Key Actors & Network Map", instruction, facts, existing, evidence_context=evidence_context, new_facts=new_facts, existing_facts=existing_facts, support_metrics=support_metrics)


def _build_evidence_page(target: str, page_claims: list[dict],
                          page_num: int, total_pages: int,
                          existing: Optional[str],
                          evidence_context: Optional[list[str]] = None,
                          new_facts: Optional[list[str]] = None,
                          existing_facts: Optional[list[str]] = None,
                          support_metrics: Optional[dict] = None) -> str:
    """Chapter 5+: Evidence Dossier — single paginated sub-chapter."""
    facts = [_claim_line(c) for c in page_claims]
    instruction = (
        f"Write Evidence Dossier sub-chapter (page {page_num} of {total_pages}). "
        f"Present each claim as a formal evidential finding. "
        f"Group related claims under ## sub-headings by theme. "
        f"Label CONTRADICTED claims explicitly; do not rely on emoji or color to convey status. "
        f"Identify claims with 3+ distinct source origins, but do not equate origin count with independent evidence paths. "
        f"Every claim MUST have [REF:id] citation."
    )
    return _generate_chapter(
        target, f"Evidence Dossier — Page {page_num} of {total_pages}",
        instruction, facts, existing, max_facts=PAGE_SIZE,
        evidence_context=evidence_context,
        new_facts=new_facts,
        existing_facts=existing_facts,
        support_metrics=support_metrics
    )


def _build_source_assessment(target: str, sources: list[dict], existing: Optional[str],
                              evidence_context: Optional[list[str]] = None,
                              new_facts: Optional[list[str]] = None,
                              existing_facts: Optional[list[str]] = None,
                              support_metrics: Optional[dict] = None) -> str:
    """Chapter: Source Intelligence Assessment."""
    if not sources:
        return "No source records have been committed for this investigation yet."
    src_lines = []
    for s in sources[:60]:
        score = round(float(s.get('epistemic_trust_score') or 0.5), 2)
        src_lines.append(
            f"- **{s['name']}** ({s['domain']}) | Internal source score (uncalibrated): {score} | Claims: {s['claim_count']}"
        )
    instruction = (
        "Write a source intelligence assessment. "
        "Evaluate the quality, diversity, and reliability of sources used. "
        "Distinguish source-level reliability indicators from claim truth. "
        "Do not call internal source scores calibrated confidence or classify them as high, medium, or low."
    )
    return _generate_chapter(target, "Source Intelligence Assessment", instruction, src_lines, existing, evidence_context=evidence_context, new_facts=new_facts, existing_facts=existing_facts, support_metrics=support_metrics)


def _build_leads_coverage(target: str, leads: list[dict], existing: Optional[str],
                          evidence_context: Optional[list[str]] = None,
                          new_facts: Optional[list[str]] = None,
                          existing_facts: Optional[list[str]] = None,
                          support_metrics: Optional[dict] = None) -> str:
    """Chapter: Lead Threads & OSINT Coverage."""
    if not leads:
        return "No investigation leads have been recorded yet."
    explored = [l for l in leads if l['status'] == 'EXPLORED']
    pending  = [l for l in leads if l['status'] == 'PENDING']
    skipped  = [l for l in leads if l['status'] not in ('EXPLORED','PENDING')]
    
    lead_lines = ["**EXPLORED LEADS:**"]
    for l in explored[:50]:
        lead_lines.append(f"  ✅ [{l['lead_type']}] {l['entity_name']} (priority: {l['priority']})")
    lead_lines.append("\n**PENDING LEADS:**")
    for l in pending[:30]:
        lead_lines.append(f"  🔄 [{l['lead_type']}] {l['entity_name']} (priority: {l['priority']})")
    if skipped:
        lead_lines.append("\n**SKIPPED/DEFERRED:**")
        for l in skipped[:20]:
            lead_lines.append(f"  ⏭️ [{l['lead_type']}] {l['entity_name']}")
    
    instruction = (
        "Write the OSINT lead coverage chapter. "
        "Summarise how the investigation was conducted: which leads were followed, "
        "what was found per lead, and what remains unexplored. "
        "This documents the investigative methodology."
    )
    return _generate_chapter(target, "Lead Threads & OSINT Coverage", instruction, lead_lines, existing, evidence_context=evidence_context, new_facts=new_facts, existing_facts=existing_facts, support_metrics=support_metrics)


def _build_contradictions(target: str, claims: list[dict], existing: Optional[str],
                          evidence_context: Optional[list[str]] = None,
                          new_facts: Optional[list[str]] = None,
                          existing_facts: Optional[list[str]] = None,
                          support_metrics: Optional[dict] = None) -> str:
    """Chapter: Contradictions & Disputes."""
    contra = [c for c in claims if c.get('claim_status') == 'CONTRADICTED' or str(c.get('neo4j_stance') or '').upper() == 'CONTRADICTS']
    if not contra:
        return ""
    facts = [_claim_line(c) for c in contra[:60]]
    instruction = (
        "Write the contradictions and disputes chapter as a real evidentiary analysis. "
        "For each dispute, explain the conflicting claims, identify the sources on each side, compare their provenance and source-origin diversity, and assess which version has stronger support. "
        "Do not describe internal scores as calibrated confidence or probabilities. "
        "Treat disagreements as a core investigative finding, not a footnote."
    )
    return _generate_chapter(target, "Contradictions & Disputes", instruction, facts, existing, evidence_context=evidence_context, new_facts=new_facts, existing_facts=existing_facts, support_metrics=support_metrics)


def _build_knowledge_gaps(target: str, leads: list[dict], inv_meta: dict,
                           existing: Optional[str],
                           evidence_context: Optional[list[str]] = None,
                           new_facts: Optional[list[str]] = None,
                           existing_facts: Optional[list[str]] = None,
                           support_metrics: Optional[dict] = None) -> str:
    """Chapter: Knowledge Gaps & Open Questions."""
    pending = [l for l in leads if l.get('status') == 'PENDING']
    gap_lines = []
    for l in pending[:40]:
        entity = l.get('entity_name') or 'Unknown entity'
        lead_type = l.get('lead_type') or 'GENERAL'
        priority = l.get('priority') or 0
        gap_lines.append(
            f"- Open Intelligence Gap: [{lead_type}] **{entity}** (priority {priority}) — the next step is to investigate this unresolved line of inquiry and close the evidence hole."
        )
    if not gap_lines:
        return "No pending leads are recorded. This does not establish that all knowledge gaps have been resolved."
    instruction = (
        "Write the knowledge gaps chapter as an actionable Open Intelligence Gaps register. "
        "Translate unresolved leads into concrete analyst question statements that tell the reader where to investigate next. "
        "Use a dedicated 'Open Intelligence Gaps' section and present each item as a concrete unresolved question or missing evidence category, not just a generic lead name. "
        "Frame the section around the next step: what is unknown, why it matters, and how it should be investigated next."
    )
    return _generate_chapter(target, "Knowledge Gaps & Open Questions", instruction, gap_lines, existing, evidence_context=evidence_context, new_facts=new_facts, existing_facts=existing_facts, support_metrics=support_metrics)


# ─────────────────────────────────────────────────────────────────────────────
# Report Persistence
# ─────────────────────────────────────────────────────────────────────────────

def _load_existing_report(pg_conn, investigation_id: int) -> tuple[dict, dict]:
    """Load existing report JSON and chapter hashes from DB."""
    conn = _ensure_pg_connection(pg_conn)
    with conn.cursor() as cur:
        cur.execute(
            "SELECT report, report_chapter_hashes FROM investigations WHERE id = %s",
            (investigation_id,)
        )
        row = cur.fetchone()
    if not row:
        return {}, {}
    report = row[0] or {}
    hashes = row[1] or {}
    return report, hashes


def _save_report(pg_conn, investigation_id: int, report: dict, hashes: dict):
    """Persist the updated report JSON and hashes to DB."""
    from psycopg2.extras import Json

    conn = _ensure_pg_connection(pg_conn)
    owns_connection = conn is not pg_conn
    try:
        with conn.cursor() as cur:
            cur.execute("""
                UPDATE investigations
                SET report               = %s,
                    report_chapter_hashes = %s,
                    report_updated_at    = NOW()
                WHERE id = %s
            """, (Json(report), Json(hashes), investigation_id))
        conn.commit()
    finally:
        if owns_connection:
            try:
                conn.close()
            except Exception:
                pass


def _checkpoint_report_state(pg_conn, investigation_id: int, report: dict, hashes: dict):
    """Durably checkpoint the current report state to DB so an interrupted tick can resume cleanly."""
    save_conn = _ensure_pg_connection(pg_conn)
    owns_connection = save_conn is not pg_conn
    try:
        _save_report(save_conn, investigation_id, report, hashes)
    except Exception as exc:
        if _is_recoverable_db_error(exc):
            if owns_connection:
                try:
                    save_conn.close()
                except Exception:
                    pass
            save_conn = _connect_postgres()
            owns_connection = True
            _save_report(save_conn, investigation_id, report, hashes)
        else:
            raise
    finally:
        if owns_connection:
            try:
                save_conn.close()
            except Exception:
                pass


def _export_markdown(investigation_id: int, target: str, report: dict, status: str = "ACTIVE") -> str:
    """Serialize the report dict to a Markdown string for file export."""
    lines = [
        "---",
        f"# INVESTIGATION DOSSIER",
        f"**Investigation ID:** #{investigation_id}  ",
        f"**Target:** {target}  ",
        f"**Status:** {status}  ",
        f"**Generated:** {datetime.now(timezone.utc).strftime('%Y-%m-%d %H:%M UTC')}  ",
        "---",
        "",
    ]
    chapter_order = sorted(
        [k for k in report.keys() if not k.startswith('_')],
        key=lambda k: report[k].get('order', 999)
    )
    for key in chapter_order:
        chap = report[key]
        content = chap.get('content', '').strip()
        if not content:
            continue
        lines.append(f"## {chap.get('title', key)}")
        lines.append(f"*Last updated: {chap.get('last_updated', 'N/A')}*")
        lines.append("")
        lines.append(content)
        lines.append("")
        lines.append("---")
        lines.append("")

    # References section
    refs = report.get('_references', [])
    if refs:
        lines.append("## References")
        for ref in refs:
            src  = ref.get('original_source') or ref.get('source_name') or 'Unknown'
            url  = ref.get('source_url') or ref.get('original_url') or ''
            date = str(ref.get('publish_date') or '')[:10]
            title= ref.get('article_title') or ''
            cid  = ref.get('claim_id') or ref.get('uuid') or ''
            link = f"[{src}]({url})" if url else src
            lines.append(f"- [{cid}] {link} — *{title}* ({date})")

    return "\n".join(lines)


# ─────────────────────────────────────────────────────────────────────────────
# Main Entry Point
# ─────────────────────────────────────────────────────────────────────────────

def run_report_tick(
    investigation_id: int,
    investigation_target: str,
    inv_meta: dict = {},
    pg_conn=None,
) -> None:
    """
    Called by the orchestrator on each tick.
    Revisions the investigation report chapters in place using the prior draft,
    the latest evidence, and any extra article context needed to resolve ambiguity.
    """
    print(f"  [ReportWriter] Tick for investigation #{investigation_id}: '{investigation_target[:60]}'")
    
    DATABASE_URL = os.getenv("DATABASE_URL")

    # Reuse the orchestrator's connection when provided; otherwise open a temporary one.
    load_conn = pg_conn
    should_close_conn = False
    if load_conn is None:
        load_conn = _connect_postgres(DATABASE_URL)
        should_close_conn = True
    else:
        load_conn = _ensure_pg_connection(load_conn, DATABASE_URL)

    try:
        _ensure_report_schema(load_conn)
        claims  = _fetch_investigation_claims(load_conn, investigation_id)
        leads   = _fetch_investigation_leads(load_conn, investigation_id)
        sources = _fetch_investigation_sources(load_conn, investigation_id)
        evidence_counts = _fetch_investigation_evidence_counts(load_conn, investigation_id)
        evidence_counts["investigation_objective"] = inv_meta.get("objective") or ""
        evidence_counts["investigation_goal_type"] = inv_meta.get("goal_type") or ""
        findings = inv_meta.get("findings") or {}
        evidence_counts["investigation_subject_type"] = (
            findings.get("target_type") or findings.get("target_type_override") or ""
        )
        evidence_counts["subject_type_source"] = (
            findings.get("target_type_source")
            or ("ANALYST" if findings.get("target_type_override") else "AUTOMATED_SUGGESTION")
        )
        searches, predictions = _fetch_investigation_ledger(load_conn, investigation_id)
        existing_report, existing_hashes = _load_existing_report(load_conn, investigation_id)
        evidence_context = _fetch_evidence_context(load_conn, claims)
    finally:
        if should_close_conn:
            try:
                load_conn.close()
            except Exception:
                pass

    updated_report = dict(existing_report)
    updated_hashes = dict(existing_hashes)
    all_refs = [
        _reference_record(claim)
        for claim in claims
        if claim.get('claim_id')
    ]
    changed = False
    active_chapter_keys: set[str] = set()
    save_conn = _connect_postgres(DATABASE_URL)

    def _write_chapter(key: str, order: int, title: str, content: str,
                        new_hash: str, claims_used: list):
        nonlocal changed, all_refs
        if not content:
            return
        updated_report[key] = {
            "title": title,
            "order": order,
            "content": content,
            "last_updated": datetime.now(timezone.utc).isoformat(),
        }
        updated_hashes[key] = new_hash
        # Accumulate references
        for c in claims_used:
            cid = str(c.get('claim_id', ''))
            if cid:
                existing_index = next(
                    (i for i, ref in enumerate(all_refs) if str(ref.get('claim_id') or '') == cid),
                    None,
                )
                if existing_index is None:
                    all_refs.append(_reference_record(c))
                else:
                    all_refs[existing_index] = _reference_record(c)
        changed = True
        updated_report['_references'] = sorted(
            all_refs,
            key=lambda ref: ref.get('corroboration_count', 0),
            reverse=True,
        )
        _checkpoint_report_state(save_conn, investigation_id, updated_report, updated_hashes)

    def _maybe_write(key: str, order: int, title: str,
                      new_hash: str, generator, claims_used: list):
        nonlocal changed
        existing_content = existing_report.get(key, {}).get('content')
        if existing_content:
            active_chapter_keys.add(key)
        existing_chapter = updated_report.get(key, {})
        if existing_hashes.get(key) == new_hash and existing_content:
            active_chapter_keys.add(key)
            if existing_chapter.get('title') != title or existing_chapter.get('order') != order:
                updated_report[key] = {
                    **existing_chapter,
                    "title": title,
                    "order": order,
                }
                changed = True
                _checkpoint_report_state(save_conn, investigation_id, updated_report, updated_hashes)
            print(f"    [SKIP] Chapter '{title}' unchanged.")
            return

        print(f"    [REV ] Chapter '{title}'...")
        chapter_context = _select_relevant_context(claims_used, evidence_context)
        chapter_state = _load_chapter_relevance_state(updated_report, key)

        remaining_claims = list(claims_used)
        final_content = existing_content or ""
        iterations = 0
        max_iterations = max(2, min(6, len(claims_used) // 10 + 1))
        generation_failed = False

        if not remaining_claims:
            final_content = generator(final_content, chapter_context, [], [])

        while remaining_claims and iterations < max_iterations:
            iterations += 1
            new_claims, existing_claims, context_claims = _plan_chapter_evidence(
                remaining_claims,
                final_content,
                chapter_state,
            )
            new_evidence = [_claim_line(c) for c in new_claims[:20]]
            existing_evidence = [_claim_line(c) for c in existing_claims[:20]]
            context_evidence = [_claim_line(c) for c in context_claims[:20]]

            if not new_evidence and not existing_evidence:
                print(f"      [DONE] Chapter '{title}' exhausted new evidence items; moving to next chapter.")
                generation_failed = True
                break

            if new_evidence:
                print(f"      [ADD ] {len(new_evidence)} new evidence item(s) for chapter '{title}' (iteration {iterations}).")
            if existing_evidence:
                print(f"      [REV ] {len(existing_evidence)} existing evidence item(s) carried forward for chapter '{title}' (iteration {iterations}).")
            if context_evidence:
                print(f"      [CTX ] {len(context_evidence)} chapter-context claim(s) preserved for later relevance checks in '{title}'.")

            content = generator(final_content, chapter_context, new_evidence, existing_evidence)
            if not content:
                generation_failed = True
                print(f"      [WARN] Chapter '{title}' generation returned no content; retaining prior version and hash.")
                break

            final_content = content
            processed_claims = existing_claims[:20] + new_claims[:20]
            remaining_claims = [c for c in remaining_claims if str(c.get('claim_id')) not in {
                str(x.get('claim_id')) for x in processed_claims
            }]
            if not new_claims:
                print(f"      [DONE] Chapter '{title}' exhausted new evidence items after {iterations} iteration(s); moving to next chapter.")
                break

            chapter_state["relevant_claim_ids"] = list(set(chapter_state.get("relevant_claim_ids", [])) | {
                str(c.get('claim_id')) for c in new_claims[:20]
            })
            chapter_state["ignored_claim_ids"] = list(set(chapter_state.get("ignored_claim_ids", [])) | {
                str(c.get('claim_id')) for c in context_claims[:20]
            })
            chapter_state["context_claim_ids"] = list(set(chapter_state.get("context_claim_ids", [])) | {
                str(c.get('claim_id')) for c in context_claims[:20]
            })
            _save_chapter_relevance_state(updated_report, key, chapter_state)

        if generation_failed:
            return
        if not final_content:
            print(f"      [WARN] Chapter '{title}' generated empty content; not marking it current.")
            return

        chapter_state = _load_chapter_relevance_state(updated_report, key)
        chapter_state["relevant_claim_ids"] = list(set(chapter_state.get("relevant_claim_ids", [])) | {str(c.get('claim_id')) for c in claims_used if c.get('claim_id')})
        _save_chapter_relevance_state(updated_report, key, chapter_state)

        _write_chapter(key, order, title, final_content, new_hash, claims_used)
        active_chapter_keys.add(key)
        time.sleep(1)  # pace the LLM calls

    # ── Chapter 1: SITREP ────────────────────────────────────────────────────
    sitrep_hash = _chapter_hash(
        {"claims": claims, "leads": leads},
        evidence_counts,
        investigation_target,
    )
    _maybe_write("ch1_sitrep", 1, "Executive Situation Report", sitrep_hash,
                  lambda ex, ctx, nf, ef: _build_sitrep(investigation_target, claims, leads, inv_meta, ex, ctx, nf, ef, support_metrics=evidence_counts),
                  claims[:20])

    # ── Chapter 2: Target Profile ────────────────────────────────────────────
    profile_claims = claims[:50]
    profile_hash   = _chapter_hash(profile_claims, evidence_counts, investigation_target)
    _maybe_write("ch2_profile", 2, "Target Profile & Background", profile_hash,
                  lambda ex, ctx, nf, ef: _build_target_profile(investigation_target, profile_claims, ex, ctx, nf, ef, support_metrics=evidence_counts),
                  profile_claims)

    # ── Chapter 3: Timeline ──────────────────────────────────────────────────
    timed = [c for c in claims if c.get('temporal_anchor')]
    if timed:
        timed_hash = _chapter_hash(timed, evidence_counts, investigation_target)
        _maybe_write("ch3_timeline", 3, "Chronological Event Timeline", timed_hash,
                      lambda ex, ctx, nf, ef: _build_timeline(investigation_target, claims, ex, ctx, nf, ef, support_metrics=evidence_counts),
                      timed)

    # ── Chapter 4: Actors Map ────────────────────────────────────────────────
    actors_hash = _chapter_hash(claims, evidence_counts, investigation_target)
    _maybe_write("ch4_actors", 4, "Key Actors & Network Map", actors_hash,
                  lambda ex, ctx, nf, ef: _build_actors_map(investigation_target, claims, ex, ctx, nf, ef, support_metrics=evidence_counts),
                  claims[:60])

    # ── Chapters 5+: Evidence Dossier (paginated) ────────────────────────────
    pages = [claims[i:i+PAGE_SIZE] for i in range(0, min(len(claims), MAX_CHAPTERS * PAGE_SIZE), PAGE_SIZE)]
    total_pages = len(pages)
    evidence_order_base = 10
    for page_num, page_claims in enumerate(pages, start=1):
        key = f"ch5_evidence_p{page_num:03d}"
        order = evidence_order_base + page_num - 1
        title = f"Evidence Dossier — Page {page_num} of {total_pages}"
        page_hash = _chapter_hash(
            {"claims": page_claims, "page": page_num, "total_pages": total_pages},
            evidence_counts,
            investigation_target,
        )
        _maybe_write(key, order, title, page_hash,
                      lambda ex, ctx, nf, ef, pc=page_claims, pn=page_num, tp=total_pages:
                          _build_evidence_page(investigation_target, pc, pn, tp, ex, ctx, nf, ef, support_metrics=evidence_counts),
                      page_claims)

    # ── Chapter: Source Assessment ───────────────────────────────────────────
    src_hash = _chapter_hash(sources[:60], evidence_counts, investigation_target)
    _maybe_write("ch_sources", 5, "Source Intelligence Assessment", src_hash,
                  lambda ex, ctx, nf, ef: _build_source_assessment(investigation_target, sources, ex, ctx, nf, ef, support_metrics=evidence_counts),
                  [])

    # ── Chapter: Lead Coverage ───────────────────────────────────────────────
    leads_hash = _chapter_hash(leads, evidence_counts, investigation_target)
    _maybe_write("ch_leads", 6, "Lead Threads & OSINT Coverage", leads_hash,
                  lambda ex, ctx, nf, ef: _build_leads_coverage(investigation_target, leads, ex, ctx, nf, ef, support_metrics=evidence_counts),
                  [])

    # ── Chapter: Search Coverage & Predictions ──────────────────────────────
    ledger_hash = _chapter_hash(
        {"searches": searches, "predictions": predictions},
        evidence_counts,
        investigation_target,
    )
    _maybe_write(
        "ch_search_prediction_ledger",
        7,
        "Search Coverage & Pre-registered Predictions",
        ledger_hash,
        lambda _ex, _ctx, _nf, _ef: _build_search_prediction_ledger(searches, predictions),
        [],
    )

    # ── Chapter: Contradictions ──────────────────────────────────────────────
    contra = [c for c in claims if c.get('claim_status') == 'CONTRADICTED' or str(c.get('neo4j_stance') or '').upper() == 'CONTRADICTS']
    if contra:
        contra_hash = _chapter_hash(contra, evidence_counts, investigation_target)
        _maybe_write("ch_contradictions", 8, "Contradictions & Disputes", contra_hash,
                      lambda ex, ctx, nf, ef: _build_contradictions(investigation_target, contra, ex, ctx, nf, ef, support_metrics=evidence_counts),
                      contra)

    # ── Chapter: Knowledge Gaps ──────────────────────────────────────────────
    pending_leads = [l for l in leads if l['status'] == 'PENDING']
    gaps_hash = _chapter_hash(pending_leads, evidence_counts, investigation_target)
    _maybe_write("ch_gaps", 9, "Knowledge Gaps & Open Questions", gaps_hash,
                  lambda ex, ctx, nf, ef: _build_knowledge_gaps(investigation_target, leads, inv_meta, ex, ctx, nf, ef, support_metrics=evidence_counts),
                  [])

    managed_chapter_pattern = re.compile(
        r"^(?:ch[1-4]_(?:sitrep|profile|timeline|actors)|"
        r"ch5_evidence_p\d{3}|ch_sources|ch_leads|ch_search_prediction_ledger|"
        r"ch_contradictions|ch_gaps)$"
    )
    relevance_state = updated_report.get('_chapter_evidence_state', {})
    for key in list(updated_report):
        if managed_chapter_pattern.fullmatch(key) and key not in active_chapter_keys:
            updated_report.pop(key, None)
            updated_hashes.pop(key, None)
            if isinstance(relevance_state, dict):
                relevance_state.pop(key, None)
            changed = True
    for key in list(updated_hashes):
        if managed_chapter_pattern.fullmatch(key) and key not in active_chapter_keys:
            updated_hashes.pop(key, None)
            changed = True

    if not changed:
        print(f"  [ReportWriter] No changes for #{investigation_id}. All chapters current.")
        try:
            save_conn.close()
        except Exception:
            pass
        return

    # Sort and save references
    active_claim_ids = {str(c.get('claim_id')) for c in claims if c.get('claim_id')}
    all_refs = [ref for ref in all_refs if str(ref.get('claim_id') or '') in active_claim_ids]
    updated_report['_references'] = sorted(all_refs,
                                            key=lambda x: x.get('corroboration_count', 0),
                                            reverse=True)

    try:
        _save_report(save_conn, investigation_id, updated_report, updated_hashes)
        seeded_gaps = _persist_open_intelligence_gaps(save_conn, investigation_id, updated_report)
        if seeded_gaps:
            print(f"  [ReportWriter] Re-seeded {seeded_gaps} Open Intelligence Gap lead(s) for #{investigation_id}.")
    except Exception as exc:
        if _is_recoverable_db_error(exc):
            save_conn = _connect_postgres(DATABASE_URL)
            _save_report(save_conn, investigation_id, updated_report, updated_hashes)
            seeded_gaps = _persist_open_intelligence_gaps(save_conn, investigation_id, updated_report)
            if seeded_gaps:
                print(f"  [ReportWriter] Re-seeded {seeded_gaps} Open Intelligence Gap lead(s) for #{investigation_id}.")
        else:
            raise
    finally:
        try:
            save_conn.close()
        except Exception:
            pass

    print(f"  [ReportWriter] Saved report update for #{investigation_id} "
          f"({len(updated_report)-1} chapters, {len(claims)} claims).")
