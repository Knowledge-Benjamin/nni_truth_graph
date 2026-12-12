"""
ai_engine/orchestrator/lead_agent.py
─────────────────────────────────────────────────────────────────────────────
Sub-Agent: Claims a single PENDING lead from investigation_leads using
FOR UPDATE SKIP LOCKED (prevents any two concurrent agents from working
the same lead), generates targeted SearXNG queries, and injects the
resulting URLs into raw_urls tagged with the investigation_id.

One instance of this module is a single sub-agent worker.
The Orchestrator spawns up to MAX_CONCURRENT_AGENTS of these concurrently.
"""

import os
import sys
import time
import json
import re
import hashlib
import requests
import psycopg2
from psycopg2.extras import Json, RealDictCursor
from pydantic import BaseModel, Field

PROJECT_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '../../../'))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

from ai_engine.core.searxng_client import SearXNGUnavailable, request_searxng_rotating
from ai_engine.core.source_utils import resolve_source_for_url
from .investigation_ledger import finish_search, register_search

SEARXNG_USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
MAX_SEARCH_ATTEMPTS = 5
SEARCH_RETRY_BASE_SECONDS = 30
SEARCH_RETRY_MAX_SECONDS = 600


def _search_retry_delay(attempt_number: int) -> int:
    return min(SEARCH_RETRY_BASE_SECONDS * (2 ** max(attempt_number - 1, 0)), SEARCH_RETRY_MAX_SECONDS)


def _search_retry_plan(attempt_number: int) -> tuple[str, int]:
    if attempt_number >= MAX_SEARCH_ATTEMPTS:
        return "IRRELEVANT", 0
    return "PENDING", _search_retry_delay(attempt_number)


def create_searxng_headers(secret: str = "") -> dict:
    headers = {
        "User-Agent": SEARXNG_USER_AGENT,
        "Accept": "application/json",
    }
    if secret:
        headers["Authorization"] = f"Bearer {secret}"
        headers["X-API-KEY"] = secret
    return headers


def build_searxng_params(query: str) -> dict:
    return {
        "q": query,
        "format": "json",
    }


def extract_searxng_html_links(html_text: str) -> list[str]:
    urls = []
    for match in re.finditer(r'<article[^>]*class=["\'][^"\']*result[^"\']*["\'][^>]*>(.*?)</article>', html_text, re.S | re.I):
        article_html = match.group(1)
        href_match = re.search(r'href=["\'](https?://[^"\']+)["\']', article_html, re.I)
        if href_match:
            urls.append(href_match.group(1))
    if not urls:
        urls = re.findall(r'href=["\'](https?://[^"\']+)["\']', html_text, re.I)
    return urls


def _normalize_query_bounds(query: str) -> str:
    """Collapse duplicated whitespace and trim stray punctuation from a query."""
    if not query:
        return ""
    clean = re.sub(r'\s+', ' ', query).strip()
    clean = clean.strip('"\'\'`')
    return clean


def _anchor_query_to_target(query: str, investigation_target: str, entity: str, lead_context: str = "") -> str:
    """Force a query to remain attached to the investigation target and lead context."""
    clean = _normalize_query_bounds(query)
    if not clean:
        return clean

    target_phrase = f'"{investigation_target.strip()}"'
    entity_phrase = f'"{entity.strip()}"' if entity else ""
    pieces = []

    if investigation_target and investigation_target.lower() not in clean.lower():
        pieces.append(target_phrase)

    if entity and entity.lower() not in clean.lower():
        pieces.append(entity_phrase)

    if lead_context:
        context_tokens = [part.strip() for part in lead_context.split(';') if part.strip()][:2]
        for token in context_tokens:
            if token and token.lower() not in clean.lower():
                pieces.append(token)

    if pieces:
        clean = " ".join(pieces + [clean])

    return _normalize_query_bounds(clean)


def _filter_and_anchor_queries(queries: list[str], investigation_target: str, entity: str, lead_context: str = "") -> list[str]:
    """Rewrite lead queries so they remain anchored to the case context."""
    anchored = []
    seen = set()
    for query in queries:
        clean = _anchor_query_to_target(query, investigation_target, entity, lead_context)
        if not clean:
            continue
        if investigation_target.lower() not in clean.lower() and not any(token.lower() in clean.lower() for token in (entity.lower(), lead_context.lower())):
            clean = f'"{investigation_target}" {clean}'
        if clean not in seen:
            anchored.append(clean)
            seen.add(clean)
        if len(anchored) >= 6:
            break
    return anchored


def _extract_search_grounding(results: list[dict], max_items: int = 8) -> str:
    """Summarize high-signal clues from prior results for the next query pass."""
    clues = []
    seen = set()
    for result in results:
        if not isinstance(result, dict):
            continue
        title = re.sub(r'\s+', ' ', str(result.get('title') or '')).strip()
        content = re.sub(r'\s+', ' ', str(result.get('content') or '')).strip()
        published = str(result.get('publishedDate') or result.get('published_date') or '').strip()
        url = str(result.get('url') or '').strip()
        domain = re.sub(r'^https?://(www\.)?', '', url).split('/', 1)[0]
        parts = [part for part in (title, content[:240], published, domain) if part]
        clue = ' | '.join(parts)
        fingerprint = clue.lower()
        if clue and fingerprint not in seen:
            clues.append(clue)
            seen.add(fingerprint)
        if len(clues) >= max_items:
            break
    return '\n'.join(f'- {clue}' for clue in clues)


def _generate_grounded_followups(
    investigation_target: str,
    goal_type: str,
    entity: str,
    lead_type: str,
    lead_context: str,
    grounding: str,
    objective: str = "",
    primary_subject_type: str = "",
    primary_subject_type_source: str = "",
) -> list[str]:
    """Generate a small second query batch grounded in observed search evidence."""
    if not grounding:
        return []
    try:
        plan: LeadQueryPlan = llm_pool.chat_completions_create(
            model="TIER_HEAVY",
            messages=[
                {
                    "role": "system",
                    "content": (
                        "You are an OSINT query refinement analyst. Generate follow-up searches from observed result clues. "
                        "Use concrete places, countries, dates, institutions, aliases, and relationships found in the clues. "
                        "Do not invent facts, and keep every query anchored to the investigation target and lead entity."
                    ),
                },
                {
                    "role": "user",
                    "content": (
                        f"Investigation target: {investigation_target}\n"
                        f"Investigation objective: {objective or 'Not supplied'}\n"
                        f"Primary subject type: {primary_subject_type or 'Unspecified'} "
                        f"(provenance: {primary_subject_type_source or 'Not recorded'})\n"
                        f"Goal type: {goal_type}\n"
                        f"Lead entity: {entity} (type: {lead_type})\n"
                        f"Stored lead context: {lead_context or 'None'}\n\n"
                        "Observed clues from the first search pass:\n"
                        f"{grounding}\n\n"
                        "Generate 2-3 narrower follow-up queries. Use the clues to resolve geography, time, institution, or relationship context. "
                        "Every query must contain the target or lead entity and must remain relevant to this investigation."
                    ),
                },
            ],
            response_model=LeadQueryPlan,
            temperature=0.2,
        )
        return _filter_and_anchor_queries(plan.queries, investigation_target, entity, lead_context)[:3]
    except Exception as exc:
        print(f"[LeadAgent] Grounded follow-up generation failed: {exc}")
        return []

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), '../../../')))
from ai_engine.core.llm_router import llm_pool

from .tools import (
    get_whois, get_dns_resolution, get_shodan, get_censys,
    get_hibp_breaches, get_virustotal,
    search_opencorporates, search_edgar,
    get_eth_balance, get_btc_balance
)


# ── Pydantic schema for the query generation LLM call ───────────────────────

class LeadQueryPlan(BaseModel):
    queries: list[str] = Field(
        description=(
            "3-6 targeted SearXNG search queries for this specific lead entity. "
            "Use OSINT operator syntax where applicable."
        )
    )
    rationale: str = Field(description="One sentence: what we expect to find.")


# ── Core lead agent function ─────────────────────────────────────────────────

def run_lead_agent(
    investigation_id: int,
    investigation_target: str,
    goal_type: str,
    searxng_url: str,
    pg_conn,
    searxng_source_id: int,
    objective: str = "",
    primary_subject_type: str = "",
    primary_subject_type_source: str = "",
) -> bool:
    """
    Atomically claims one PENDING lead, generates search queries,
    and injects URLs. Returns True if a lead was processed, False if none found.
    """
    claimed_lead = None

    with pg_conn.cursor(cursor_factory=RealDictCursor) as cur:
        # Atomic claim: SELECT ... FOR UPDATE SKIP LOCKED
        # This is the same pattern used by existing worker.py and outbox_worker.js
        cur.execute(
            """
            SELECT l.id, l.entity_name, l.lead_type, l.priority, l.context, l.search_attempts,
                   i.organization_id, i.project_id
            FROM investigation_leads l
            JOIN investigations i ON i.id = l.investigation_id
            WHERE l.investigation_id = %s
              AND i.status = 'ACTIVE'
              AND i.organization_id IS NOT NULL
              AND i.project_id IS NOT NULL
              AND l.status = 'PENDING'
              AND (l.next_search_at IS NULL OR l.next_search_at <= NOW())
            ORDER BY l.priority DESC, l.created_at ASC
            LIMIT 1
            FOR UPDATE SKIP LOCKED
            """,
            (investigation_id,)
        )
        row = cur.fetchone()

        if not row:
            return False  # No pending leads for this investigation

        lead_id    = row["id"]
        entity     = row["entity_name"]
        lead_type  = row["lead_type"]
        lead_context = row.get("context") or ""
        attempt_number = (row.get("search_attempts") or 0) + 1

        # Mark as CLAIMED immediately so no other agent touches it
        cur.execute(
            """
            UPDATE investigation_leads
            SET status = 'CLAIMED',
                claimed_at = NOW(),
                search_attempts = search_attempts + 1,
                next_search_at = NULL,
                last_search_error = NULL
            WHERE id = %s
            """,
            (lead_id,)
        )
        pg_conn.commit()
        claimed_lead = {
            "id": lead_id,
            "entity": entity,
            "lead_type": lead_type,
            "context": lead_context,
            "attempt_number": attempt_number,
            "organization_id": row["organization_id"],
            "project_id": row["project_id"],
        }

    if not claimed_lead:
        return False

    entity    = claimed_lead["entity"]
    organization_id = claimed_lead["organization_id"]
    project_id = claimed_lead["project_id"]
    lead_id   = claimed_lead["id"]
    lead_type = claimed_lead["lead_type"]
    lead_context = claimed_lead.get("context") or ""
    attempt_number = claimed_lead["attempt_number"]

    print(
        f"[LeadAgent] Claimed lead #{lead_id} [{lead_type}] "
        f"(search attempt {attempt_number}/{MAX_SEARCH_ATTEMPTS}): '{entity}'"
    )

    # ── Execute Domain-Specific Tools ────────────────────────────────────────
    # Based on lead_type, we execute specific OSINT APIs to gather structured data.
    tool_results = []
    
    if lead_type == "IP":
        tool_results.append(get_shodan(entity))
        tool_results.append(get_censys(entity))
        tool_results.append(get_virustotal(entity, "IP"))
    
    elif lead_type == "DOMAIN":
        tool_results.append(get_whois(entity))
        tool_results.append(get_dns_resolution(entity))
        tool_results.append(get_censys(entity))
        tool_results.append(get_virustotal(entity, "DOMAIN"))
        
    elif lead_type == "EMAIL":
        tool_results.append(get_hibp_breaches(entity))
        
    elif lead_type == "ORGANISATION":
        tool_results.append(search_opencorporates(entity))
        tool_results.append(search_edgar(entity))
        
    elif lead_type == "WALLET":
        tool_results.append(get_eth_balance(entity))
        tool_results.append(get_btc_balance(entity))
        
    # Filter out empty or error-only results if we want to save space
    valid_results = [r for r in tool_results if r and "[Error]" not in r]
    
    injected = 0
    if valid_results:
        # Join all the tool results into one large text blob
        combined_text = f"=== SYNTHETIC OSINT REPORT FOR {entity} ===\n\n" + "\n\n".join(valid_results)

        # ── Forensic Hash of API data ────────────────────────────────────
        # Give synthetic API data the same cryptographic auditability as scraped HTML.
        osint_sha256 = hashlib.sha256(combined_text.encode('utf-8', errors='replace')).hexdigest()
        
        with pg_conn.cursor() as cur:
            # 1. Insert synthetic URL to maintain foreign key structures
            synthetic_url = f"api://osint/lead/{lead_id}/{time.time()}"
            cur.execute(
                """
                INSERT INTO raw_urls
                    (source_id, url, metadata, status, organization_id, project_id, investigation_id)
                VALUES (%s, %s, %s, 'SCRAPED', %s, %s, %s)
                RETURNING id
                """,
                (
                    searxng_source_id, 
                    synthetic_url,
                    Json({
                        "investigation_id": investigation_id,
                        "lead_id": lead_id,
                        "lead_entity": entity,
                        "synthetic_osint": True
                    }),
                    organization_id,
                    project_id,
                    investigation_id,
                )
            )
            syn_url_id = cur.fetchone()[0]
            
            # 2. Insert directly into raw_articles with the text blob + forensic hash
            cur.execute(
                """
                INSERT INTO raw_articles
                    (url_id, title, author, publish_date, raw_text,
                     status, content_sha256)
                VALUES (%s, %s, %s, NOW(), %s, 'PENDING_CLASSIFICATION', %s)
                """,
                (
                    syn_url_id,
                    f"OSINT API Data for {entity}",
                    "LeadAgent Tools",
                    combined_text,
                    osint_sha256
                )
            )
            # Mark it for extraction immediately
            cur.execute("UPDATE raw_urls SET status = 'EXTRACTING' WHERE id = %s", (syn_url_id,))
        pg_conn.commit()
        injected += 1
        print(f"[LeadAgent] Injected API tool data for {entity} | SHA-256: {osint_sha256[:16]}...")

    # ── Ask the LLM to generate precise SearXNG queries for this lead ────────
    try:
        plan: LeadQueryPlan = llm_pool.chat_completions_create(
            model="TIER_HEAVY",
            messages=[
                {
                    "role": "system",
                    "content": (
                        "You are an expert OSINT analyst generating targeted search queries. "
                        "Given an investigation goal, a specific lead entity, and the lead's stored context, "
                        "treat an automated primary-subject classification as provisional, not as a confirmed fact. "
                        "produce precise search queries that remain anchored to the investigation target. "
                        "Prefer queries that combine the target name, geography, institution, or known relations "
                        "with the lead entity so the search remains relevant and not generic. "
                        "Use exact-phrase operators, country/location filters, and one or two high-signal modifiers. "
                        "Every query must contain the investigation target or a clear target-country anchor. "
                        "Never emit a query that is just the lead entity in isolation, such as 'Parliament' or 'Deputy Speaker'."
                    ),
                },
                {
                    "role": "user",
                    "content": (
                        f"Investigation target: {investigation_target}\n"
                        f"Investigation objective: {objective or 'Not supplied'}\n"
                        f"Primary subject type: {primary_subject_type or 'Unspecified'} "
                        f"(provenance: {primary_subject_type_source or 'Not recorded'})\n"
                        f"Goal type: {goal_type}\n"
                        f"Lead entity: {entity} (type: {lead_type})\n"
                        f"Lead context: {lead_context or 'No stored lead context provided.'}\n\n"
                        "Generate 3-6 targeted SearXNG queries to surface intelligence about this lead. "
                        "Each query must stay anchored to the investigation target and the known context; "
                        "do not emit generic broad-topic queries such as 'Parliament' or 'Deputy Speaker' without the target's country or institution context. "
                        "A good pattern is: \"<target>\" \"<lead entity>\" <country/institution/context>."
                    ),
                },
            ],
            response_model=LeadQueryPlan,
            temperature=0.3,
        )
        queries = _filter_and_anchor_queries(plan.queries, investigation_target, entity, lead_context)[:3]
        print(f"[LeadAgent] Lead #{lead_id}: generated {len(queries)} anchored queries")
    except Exception as e:
        print(f"[LeadAgent] LLM query generation failed for lead #{lead_id}: {e}")
        queries = [
            f'"{investigation_target}" "{entity}"',
            f'"{investigation_target}" "{entity}" site:gov OR site:org',
        ]

    # ── Execute queries on SearXNG and inject URLs into raw_urls ────────────
    search_results_seen: list[dict] = []
    already_attached = 0
    search_failures: list[str] = []
    followups_generated = False
    query_index = 0
    while query_index < len(queries) and query_index < 6:
        query = queries[query_index]
        query_index += 1
        search_id = register_search(
            pg_conn,
            investigation_id,
            lead_id,
            query,
            "searxng",
        )
        try:
            resp, active_searxng_url = request_searxng_rotating(
                None,
                params=build_searxng_params(query),
                headers=create_searxng_headers(os.getenv("SEARXNG_SECRET_KEY", "")),
                method="get",
                timeout=10,
                retries=2,
            )
            if resp.status_code != 200:
                raise RuntimeError(f"SearXNG returned HTTP {resp.status_code}")

            results = []
            if not resp.headers.get("Content-Type", "").startswith("text/html"):
                payload = resp.json()
                if not isinstance(payload, dict) or not any(
                    key in payload for key in ("results", "data", "hits")
                ):
                    raise ValueError("SearXNG returned an invalid results payload")
                results = payload.get("results") or payload.get("data") or payload.get("hits") or []
            if isinstance(results, dict):
                results = results.get("results") or results.get("data") or []
            if not isinstance(results, list):
                raise ValueError("SearXNG results must be a list")

            if not results:
                print(f"[LeadAgent] SearXNG returned 0 results for lead #{lead_id}, query {query_index}")

            if not results and resp.headers.get("Content-Type", "").startswith("text/html"):
                fallback_urls = extract_searxng_html_links(resp.text)
                if fallback_urls:
                    results = [{"url": url} for url in fallback_urls]

            search_results_seen.extend(r for r in results if isinstance(r, dict))
            query_url_count = sum(
                1 for result in results
                if isinstance(result, dict) and isinstance(result.get("url"), str)
                and result["url"].strip()
            )
            query_inserted = 0
            query_already_attached = 0

            with pg_conn.cursor() as cur:
                for r in results:
                    if not isinstance(r, dict):
                        continue
                    url = r.get("url", "")
                    if not isinstance(url, str) or not url.strip():
                        continue
                    source_id = resolve_source_for_url(
                        cur,
                        url,
                        name=r.get("title") or r.get("engine") or "Discovered Source",
                        category="Discovered",
                    )
                    if source_id is None:
                        source_id = searxng_source_id
                    cur.execute(
                        """
                        INSERT INTO raw_urls
                            (source_id, url, metadata, status, organization_id, project_id, investigation_id)
                        VALUES (%s, %s, %s, 'PENDING_SCRAPE', %s, %s, %s)
                        ON CONFLICT DO NOTHING
                        RETURNING id
                        """,
                        (
                            source_id,
                            url,
                            Json({
                                "investigation_id": investigation_id,
                                "lead_id":          lead_id,
                                "lead_entity":      entity,
                                "osint_query":      query,
                                "gateway":          "searxng",
                                "gateway_url":      active_searxng_url,
                                "gateway_source_id": searxng_source_id,
                            }),
                            organization_id,
                            project_id,
                            investigation_id,
                        )
                    )
                    if cur.fetchone() is not None:
                        injected += 1
                        query_inserted += 1
                    else:
                        cur.execute(
                            """
                            SELECT metadata ->> 'investigation_id'
                            FROM raw_urls
                            WHERE url = %s AND project_id = %s
                            """,
                            (url, project_id),
                        )
                        existing = cur.fetchone()
                        if existing and existing[0] == str(investigation_id):
                            already_attached += 1
                            query_already_attached += 1
            pg_conn.commit()

            if query_index == 1 and not followups_generated and search_results_seen:
                grounding = _extract_search_grounding(search_results_seen)
                followups = _generate_grounded_followups(
                    investigation_target,
                    goal_type,
                    entity,
                    lead_type,
                    lead_context,
                    grounding,
                    objective,
                    primary_subject_type,
                    primary_subject_type_source,
                )
                for followup in followups:
                    if followup not in queries:
                        queries.append(followup)
                followups_generated = True
                if followups:
                    print(f"[LeadAgent] Lead #{lead_id}: added {len(followups)} evidence-grounded follow-up queries")

        except SearXNGUnavailable as e:
            pg_conn.rollback()
            print(f"[LeadAgent] Search unavailable for '{query}'; URLs were not inserted: {e}")
            search_failures.append("SearXNG unavailable")
            finish_search(
                pg_conn, search_id, status="FAILED",
                error=f"SearXNG unavailable: {e}",
            )
            continue
        except Exception as e:
            pg_conn.rollback()
            print(f"[LeadAgent] SearXNG query failed for '{query}': {e}")
            search_failures.append(type(e).__name__)
            finish_search(
                pg_conn, search_id, status="FAILED",
                error=f"{type(e).__name__}: {e}",
            )
            continue

        finish_search(
            pg_conn,
            search_id,
            status="COMPLETED",
            result_count=len(results),
            url_count=query_url_count,
            attached_url_count=query_inserted + query_already_attached,
        )
        time.sleep(0.5)  # polite gap between SearXNG calls

    attached_url_count = injected + already_attached
    with pg_conn.cursor() as cur:
        if attached_url_count:
            cur.execute(
                """
                UPDATE investigation_leads
                SET status = 'EXPLORED',
                    explored_at = NOW(),
                    last_search_error = NULL
                WHERE id = %s
                """,
                (lead_id,)
            )
            cur.execute(
                """
                UPDATE investigations
                SET leads_explored = leads_explored + 1
                WHERE id = %s
                """,
                (investigation_id,)
            )
            outcome = "EXPLORED"
        else:
            reason = (
                "SearXNG unavailable or returned no attachable URLs"
                if search_failures
                else "Search returned no attachable URLs"
            )
            retry_status, retry_delay = _search_retry_plan(attempt_number)
            if retry_status == "IRRELEVANT":
                cur.execute(
                    """
                    UPDATE investigation_leads
                    SET status = 'IRRELEVANT',
                        explored_at = NOW(),
                        next_search_at = NULL,
                        last_search_error = %s
                    WHERE id = %s
                    """,
                    (reason, lead_id),
                )
                outcome = "IRRELEVANT (retry limit reached)"
            else:
                cur.execute(
                    """
                    UPDATE investigation_leads
                    SET status = 'PENDING',
                        claimed_at = NULL,
                        explored_at = NULL,
                        next_search_at = NOW() + (%s * INTERVAL '1 second'),
                        last_search_error = %s
                    WHERE id = %s
                    """,
                    (retry_delay, reason, lead_id),
                )
                outcome = f"deferred for retry in {retry_delay}s"
    pg_conn.commit()
    print(
        f"[LeadAgent] Lead #{lead_id} {outcome} — "
        f"{injected} new URLs, {already_attached} already attached"
    )
    return True
