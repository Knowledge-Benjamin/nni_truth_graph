"""
Stage 10: Claim Revalidation Daemon

Runs on a 24-hour schedule. Search hits are discovery candidates only:
  1. Search for sources related to each due claim.
  2. Store snippets as explicitly unverified search assertions.
  3. Queue candidate URLs for normal capture, extraction, and review.
  4. Recompute the evidence/routing score only from captured, linked evidence.
  5. If no recent corroboration is found after 90 days, marks the claim STALE;
     lifecycle is not used as a score adjustment.
"""

import os
import sys
import time
import json
import requests
import psycopg2
from datetime import datetime, timezone, timedelta
from typing import Optional
from urllib.parse import urlsplit
from neo4j import GraphDatabase
from dotenv import load_dotenv

PROJECT_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '../../'))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

if hasattr(sys.stdout, 'reconfigure'):
    sys.stdout.reconfigure(encoding='utf-8')

load_dotenv(dotenv_path=os.path.join(os.path.dirname(__file__), '../../ai_engine/.env'))

from ai_engine.core.logger import get_printer
from ai_engine.core.epistemic_trust import EpistemicTrustScorer
print = get_printer(10)  # Green

DATABASE_URL   = os.getenv("DATABASE_URL")
NEO4J_URI      = os.getenv("NEO4J_URI", "bolt://localhost:7687")
NEO4J_USER     = os.getenv("NEO4J_USER", "neo4j")
NEO4J_PASSWORD = os.getenv("NEO4J_PASSWORD", "password")
SERPER_API_KEY = os.getenv("SERPER_API_KEY")

neo4j_driver = GraphDatabase.driver(NEO4J_URI, auth=(NEO4J_USER, NEO4J_PASSWORD))
_scorer = EpistemicTrustScorer()

SERPER_URL                 = "https://google.serper.dev/search"
REVALIDATION_THRESHOLD_DAYS = 30   # Claims older than this get revalidated
STALE_THRESHOLD_DAYS        = 90   # Claims with no corroboration become STALE
RUN_INTERVAL_HOURS          = 24   # How often the daemon runs


def serper_search(query: str) -> list[dict]:
    if not SERPER_API_KEY:
        raise RuntimeError("SERPER_API_KEY is required for claim revalidation")
    headers = {"X-API-KEY": SERPER_API_KEY, "Content-Type": "application/json"}
    payload = {"q": query, "num": 10, "tbs": "qdr:m"}
    response = requests.post(SERPER_URL, headers=headers, json=payload, timeout=10)
    response.raise_for_status()
    results = response.json().get("organic", [])
    if not isinstance(results, list):
        raise ValueError("Serper returned an invalid organic-results payload")
    return results


def fire_new_ingestion(pg_cur, url: str, source_name: str,
                       revalidation_of_claim_id: int,
                       search_snippet: Optional[str] = None,
                       search_title: Optional[str] = None,
                       search_source: Optional[str] = None,
                       search_query: Optional[str] = None) -> bool:
    """Queue a search candidate; its snippet is retained as unverified metadata."""
    parsed_url = urlsplit(url)
    if parsed_url.scheme not in ("http", "https") or not parsed_url.hostname or parsed_url.username:
        raise ValueError(f"Invalid revalidation evidence URL: {url!r}")
    domain = parsed_url.hostname
    source_name = source_name.strip() if isinstance(source_name, str) and source_name.strip() else "Unknown"

    pg_cur.execute("""
        INSERT INTO sources (name, url, domain, category, epistemic_trust_score)
        VALUES (%s, %s, %s, 'Revalidation', 0.50)
        ON CONFLICT (url) DO NOTHING RETURNING id;
    """, (source_name, url, domain.lower()))
    row = pg_cur.fetchone()
    if not row:
        pg_cur.execute("SELECT id FROM sources WHERE url = %s", (url,))
        row = pg_cur.fetchone()
    if not row:
        raise RuntimeError(f"Unable to resolve source row for revalidation URL {url!r}")
    source_id = row[0]

    pg_cur.execute("""
        SELECT ru.organization_id, ru.project_id
        FROM extracted_claims ec
        JOIN raw_articles ra ON ra.id = ec.article_id
        JOIN raw_urls ru ON ru.id = ra.url_id
        WHERE ec.id = %s
    """, (revalidation_of_claim_id,))
    scope = pg_cur.fetchone()
    if not scope:
        raise RuntimeError(f"Unable to resolve project scope for claim {revalidation_of_claim_id}")
    organization_id, project_id = scope

    discovery = {
        "type": "UNVERIFIED_SEARCH_ASSERTION",
        "provider": "serper",
        "title": search_title,
        "source": search_source,
        "url": url,
        "query": search_query,
        "snippet": search_snippet,
        "discovered_at": datetime.now(timezone.utc).isoformat(),
    }
    pg_cur.execute("""
        INSERT INTO raw_urls
            (source_id, url, metadata, status, organization_id, project_id)
        VALUES (%s, %s, %s, 'PENDING_SCRAPE', %s, %s)
        ON CONFLICT DO NOTHING;
    """, (source_id, url, json.dumps({
        "origin": "revalidation",
        "revalidating_claim_id": revalidation_of_claim_id,
        "discovery": discovery,
    }), organization_id, project_id))
    queued = pg_cur.rowcount == 1
    if not queued:
        pg_cur.execute("""
            UPDATE raw_urls
            SET metadata = jsonb_set(
                COALESCE(metadata, '{}'::jsonb),
                '{revalidation_discoveries}',
                COALESCE(metadata->'revalidation_discoveries', '[]'::jsonb)
                    || jsonb_build_array(%s::jsonb),
                true
            )
            WHERE url = %s
              AND organization_id IS NOT DISTINCT FROM %s
              AND project_id IS NOT DISTINCT FROM %s
        """, (json.dumps(discovery), url, organization_id, project_id))
        if pg_cur.rowcount != 1:
            raise RuntimeError(f"Unable to preserve revalidation discovery for URL {url!r}")
    if queued:
        print(f"      [INGESTION FIRED] {url[:60]}")
    return queued


def revalidate_claim(pg_cur, claim_id: int, subject: str,
                     predicate: str, obj: str, created_at):
    """Run one claim through the revalidation process."""
    if created_at is None:
        raise ValueError(f"Claim {claim_id} has no creation timestamp")
    if created_at.tzinfo is None:
        created_at = created_at.replace(tzinfo=timezone.utc)
    days_old = max(0, (datetime.now(timezone.utc) - created_at.astimezone(timezone.utc)).days)
    spo_text = f"{subject} {predicate.replace('_',' ')} {obj}"

    print(f"  [Revalidating | {days_old}d old] [{predicate}] "
          f"{subject[:20]} -> {obj[:20]}")

    results = serper_search(spo_text)
    candidate_count = 0
    for result in results[:5]:
        if not isinstance(result, dict):
            continue
        link = result.get("link")
        if not isinstance(link, str) or not link.strip():
            continue
        snippet = result.get("snippet")
        candidate_count += 1
        fire_new_ingestion(
            pg_cur,
            link,
            result.get("source", "Unknown"),
            claim_id,
            snippet if isinstance(snippet, str) else None,
            result.get("title") if isinstance(result.get("title"), str) else None,
            result.get("source") if isinstance(result.get("source"), str) else None,
            spo_text,
        )

    pg_cur.execute("""
        SELECT ec.extraction_confidence, s.epistemic_trust_score, ec.created_at
        FROM extracted_claims ec
        JOIN raw_articles ra ON ec.article_id = ra.id
        JOIN raw_urls ru ON ra.url_id = ru.id
        JOIN sources s ON ru.source_id = s.id
        WHERE ec.id = %s
    """, (claim_id,))
    claim_row = pg_cur.fetchone()
    if not claim_row:
        raise RuntimeError(f"Unable to load scoring inputs for claim {claim_id}")
    extraction_confidence, source_trust, claim_created_at = claim_row
    if claim_created_at is None:
        raise RuntimeError(f"Claim {claim_id} has no creation timestamp")

    pg_cur.execute("""
        SELECT cc.discovered_at, cc.source_tier, cc.source_trust,
               COALESCE(ru.source_id, cc.source_id), cc.evidence_source,
               cc.raw_article_id, NULLIF(LOWER(s.domain), '')
        FROM claim_corroborations cc
        LEFT JOIN raw_articles ra ON cc.raw_article_id = ra.id
        LEFT JOIN raw_urls ru ON ra.url_id = ru.id
        LEFT JOIN sources s ON s.id = COALESCE(ru.source_id, cc.source_id)
        WHERE cc.claim_id = %s
    """, (claim_id,))
    corroboration_records = [
        {
            "timestamp": row[0],
            "source_tier": row[1],
            "source_trust": row[2],
            "source_key": row[6] or (
                f"source-id:{row[3]}" if row[3] is not None
                else row[4] if row[4] is not None else row[5]
            ),
        }
        for row in pg_cur.fetchall()
    ]

    claim_age_days = max(
        0,
        (datetime.now(timezone.utc) - (
            claim_created_at.replace(tzinfo=timezone.utc)
            if claim_created_at.tzinfo is None else claim_created_at
        )).days,
    )
    new_score = _scorer.calculate_evidence_routing_score(
        extraction_confidence=extraction_confidence,
        source_tier=_scorer.source_tier_for_reliability(source_trust),
        historical_source_reliability=source_trust,
        corroboration_records=corroboration_records,
        days_since_extracted=claim_age_days,
    )

    pg_cur.execute("""
        UPDATE extracted_claims
        SET epistemic_score = %s,
            last_revalidated_at = CURRENT_TIMESTAMP
        WHERE id = %s
    """, (new_score, claim_id))
    with neo4j_driver.session() as session:
        session.run("""
            MATCH (c:Claim {id: $claim_id})
            SET c.epistemic_score = $score
        """, claim_id=str(claim_id), score=new_score)

    if candidate_count:
        print(
            f"      -> {candidate_count} search candidate(s) discovered; snippets remain unverified. "
            f"Evidence/routing score recomputed from captured evidence only: {new_score:.3f}."
        )

    else:
        pg_cur.execute("""
            SELECT COUNT(*)
            FROM claim_corroborations
            WHERE claim_id = %s
              AND discovered_at >= CURRENT_TIMESTAMP - (%s * INTERVAL '1 day')
        """, (claim_id,))
        recent_evidence_count = pg_cur.fetchone()[0]
        if days_old > STALE_THRESHOLD_DAYS and not recent_evidence_count:
            pg_cur.execute("""
                UPDATE extracted_claims
                SET lifecycle = 'STALE'
                WHERE id = %s
            """, (claim_id,))
            with neo4j_driver.session() as session:
                session.run("""
                    MATCH (c:Claim {id: $cid})
                    SET c.lifecycle = 'STALE'
                """, cid=str(claim_id))
            print(f"      -> STALE after {days_old} days with no recent corroboration.")
        else:
            print(f"      -> No search candidates. Evidence/routing score: {new_score:.3f}.")

    time.sleep(1.5)  # Serper rate limit


def revalidation_sweep():
    """Full sweep of all ACTIVE claims older than REVALIDATION_THRESHOLD_DAYS."""
    try:
        with psycopg2.connect(DATABASE_URL) as pg_conn:
            pg_conn.autocommit = False
            with pg_conn.cursor() as pg_cur:
                threshold = datetime.now(timezone.utc) - \
                            timedelta(days=REVALIDATION_THRESHOLD_DAYS)

                pg_cur.execute("""
                    SELECT ec.id, ec.subject, ec.predicate, ec.object_entity,
                           ec.created_at
                    FROM extracted_claims ec
                    JOIN raw_articles ra ON ra.id = ec.article_id
                    JOIN raw_urls ru ON ru.id = ra.url_id
                    WHERE ec.lifecycle IN ('ACTIVE', 'EVOLUTION_PROCESSED')
                      AND ec.pipeline_stage = 'COMPLETE'
                      AND ec.status = 'GRAPH_COMMITTED'
                      AND ru.project_id IS NULL
                      AND COALESCE(ec.last_revalidated_at, ec.created_at) < %s
                    ORDER BY COALESCE(ec.last_revalidated_at, ec.created_at) ASC
                    LIMIT 100;
                """, (threshold,))
                rows = pg_cur.fetchall()

                print(f"[Revalidation] {len(rows)} claims due for revalidation.")

                for row in rows:
                    claim_id, subj, pred, obj, claim_created_at = row
                    with psycopg2.connect(DATABASE_URL) as claim_conn:
                        claim_conn.autocommit = False
                        with claim_conn.cursor() as claim_cur:
                            revalidate_claim(claim_cur, claim_id, subj, pred, obj,
                                             claim_created_at)
                            claim_conn.commit()

                return len(rows)

    except Exception as e:
        print(f"[Stage 10 ERROR] {e}")
        return 0


def run_revalidation_daemon():
    print(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] "
          "Starting Stage 10: Claim Revalidation Daemon (Single Pass) ")

    try:
        count = revalidation_sweep()
        print(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] "
              f"Revalidation cycle done. {count} claims checked.")
    except KeyboardInterrupt:
        neo4j_driver.close()
        print("Stopping Revalidation Daemon.")
    except Exception as e:
        print(f"Fatal error: {e}")


if __name__ == "__main__":
    run_revalidation_daemon()
