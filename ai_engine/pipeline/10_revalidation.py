"""
Stage 10: Claim Revalidation Daemon

Runs on a 24-hour schedule. For every ACTIVE claim older than REVALIDATION_THRESHOLD_DAYS:
  1. Generates a fresh Serper search for the claim's SPO fingerprint.
  2. Parses results for date signals.
  3. If a contradicting or superseding article is found:
     → Fires it into the Stage 1 ingestion queue (raw_urls).
     → The new article will flow through all pipeline stages and Stage 9
       will handle the EVOLVES/CONTRADICTS resolution.
  4. If corroborating articles are found, records them as independent evidence
     and recomputes the score from the complete evidence set.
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

from ai_engine.core.groq_pool import groq_pool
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


def llm_assess_revalidation(claim_spo: str, search_snippet: str) -> str:
    """
    Returns: CORROBORATES | SUPERSEDES | CONTRADICTS | UNRELATED
    """
    prompt = f"""You are a fact-checking engine for a Living Truth Knowledge Graph.

Original claim: "{claim_spo}"
Newly found web snippet: "{search_snippet[:500]}"

Does the snippet:
- CORROBORATES: confirm the claim is still true
- SUPERSEDES: describe an updated state that replaces the claim
- CONTRADICTS: directly oppose the claim's truth
- UNRELATED: not meaningfully related

Reply with exactly one word."""
    try:
        resp = groq_pool.chat_completions_create(
            model='TIER_LIGHT',
            messages=[
                {"role": "system", "content": "You are a fact-checking engine. Reply with exactly one word: CORROBORATES, SUPERSEDES, CONTRADICTS, or UNRELATED."},
                {"role": "user", "content": prompt}
            ],
            temperature=0.0
        )
        word = resp.choices[0].message.content.strip().upper().split()[0]
        return word if word in ("CORROBORATES", "SUPERSEDES",
                                "CONTRADICTS", "UNRELATED") else "UNRELATED"
    except Exception as exc:
        raise RuntimeError("LLM revalidation assessment failed") from exc


def fire_new_ingestion(pg_cur, url: str, source_name: str,
                       revalidation_of_claim_id: int) -> bool:
    """Queue a newly discovered URL for full pipeline processing."""
    domain = urlsplit(url).hostname
    if not domain:
        raise ValueError(f"Invalid revalidation evidence URL: {url!r}")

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
        INSERT INTO raw_urls (source_id, url, metadata, status)
        VALUES (%s, %s, %s, 'PENDING_SCRAPE')
        ON CONFLICT (url) DO NOTHING;
    """, (source_id, url, json.dumps({
        "origin": "revalidation",
        "revalidating_claim_id": revalidation_of_claim_id
    })))
    queued = pg_cur.rowcount == 1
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
    corroborating_evidence = []
    fired_new = False

    for r in results[:5]:
        snippet  = r.get("snippet", "")
        link     = r.get("link", "")
        verdict  = llm_assess_revalidation(spo_text, snippet)

        if verdict == "CORROBORATES" and link:
            try:
                domain = (urlsplit(link).hostname or "").lower().removeprefix("www.")
            except ValueError:
                domain = ""
            if domain:
                corroborating_evidence.append((link, domain, snippet))
        elif verdict in ("SUPERSEDES", "CONTRADICTS") and link:
            fired_new = fire_new_ingestion(
                pg_cur,
                link,
                r.get("source", "Unknown"),
                claim_id,
            ) or fired_new

    for evidence_url, evidence_source, snippet in corroborating_evidence:
        pg_cur.execute("""
            SELECT id, epistemic_trust_score, tier
            FROM sources
            WHERE lower(domain) = %s OR url = %s
            ORDER BY CASE WHEN lower(domain) = %s THEN 0 ELSE 1 END
            LIMIT 1
        """, (evidence_source, evidence_url, evidence_source))
        source_row = pg_cur.fetchone()
        evidence_source_id = source_row[0] if source_row else None
        evidence_trust = (
            source_row[1] if source_row and source_row[1] is not None else 0.40
        )
        try:
            evidence_tier = (
                int(str(source_row[2]).lower().replace("tier", ""))
                if source_row else 3
            )
        except (TypeError, ValueError):
            evidence_tier = _scorer.source_tier_for_reliability(evidence_trust)
        if evidence_tier not in (1, 2, 3):
            evidence_tier = _scorer.source_tier_for_reliability(evidence_trust)

        pg_cur.execute("""
            INSERT INTO claim_corroborations
                (claim_id, evidence_url, evidence_source, source_id, quote_context,
                 source_tier, source_trust, discovered_at)
            VALUES (%s, %s, %s, %s, %s, %s, %s, CURRENT_TIMESTAMP)
            ON CONFLICT (claim_id, evidence_url)
                WHERE evidence_url IS NOT NULL DO NOTHING
        """, (
            claim_id, evidence_url, evidence_source, evidence_source_id,
            snippet[:1000], evidence_tier, evidence_trust,
        ))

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
    new_score = _scorer.calculate_epistemic_score(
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

    if corroborating_evidence:
        print(
            f"      -> CORROBORATED ({len(corroborating_evidence)} result(s)); "
            f"evidence score recomputed: {new_score:.3f}."
        )

    else:
        pg_cur.execute("""
            SELECT COUNT(*)
            FROM claim_corroborations
            WHERE claim_id = %s
              AND discovered_at >= CURRENT_TIMESTAMP - (%s * INTERVAL '1 day')
        """, (claim_id,))
        recent_evidence_count = pg_cur.fetchone()[0]
        if days_old > STALE_THRESHOLD_DAYS and not recent_evidence_count and not fired_new:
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
            print(f"      -> No new corroboration. Evidence score: {new_score:.3f}.")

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
                    WHERE ec.lifecycle IN ('ACTIVE', 'EVOLUTION_PROCESSED')
                      AND ec.pipeline_stage = 'COMPLETE'
                      AND ec.status = 'GRAPH_COMMITTED'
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
