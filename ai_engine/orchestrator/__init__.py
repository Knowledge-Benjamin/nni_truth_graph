"""
ai_engine/orchestrator/__init__.py
─────────────────────────────────────────────────────────────────────────────
Main Orchestrator Loop — The Lead Detective.

Called by worker.py on the S11 interval. For every ACTIVE investigation:
  1. Run triage if this is the first tick (no leads yet)
  2. Spawn up to MAX_CONCURRENT_AGENTS parallel sub-agent threads
     each claiming a PENDING lead and injecting URLs
  3. Run the harvester to read completed pipeline output and score new leads
  4. Run the terminator to check all four stopping conditions
  5. If terminated, write the final summary and mark COMPLETED

Backward compatibility: touches ONLY new tables (investigations, investigation_leads)
and raw_urls.metadata (additive JSONB field). No existing schema is modified.
"""

import os
import sys
import time
import json
import threading
import psycopg2
from psycopg2.extras import RealDictCursor, Json
from dotenv import load_dotenv

PROJECT_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '../../'))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

load_dotenv(dotenv_path=os.path.join(os.path.dirname(__file__), '../../.env'))

DATABASE_URL = os.getenv("DATABASE_URL")
from ai_engine.core.searxng_client import SearXNGUnavailable, get_searxng_urls, request_searxng_rotating

SEARXNG_URLS = get_searxng_urls()
SEARXNG_URL  = SEARXNG_URLS[0] if SEARXNG_URLS else ""

from .triage    import triage_target, persist_triage, ensure_primary_target_lead
from .lead_agent import run_lead_agent
from .harvester  import run_harvester
from .evidence_assessment import refresh_investigation_assessment
from .investigation_ledger import finish_search, register_search
from .terminator import check_termination, complete_investigation
from .report_writer import run_report_tick, _ensure_pg_connection
from ai_engine.core.license_manager import validate_license
from ai_engine.core.source_utils import resolve_source_for_url

_has_run_startup_recovery = False


def _ensure_orchestrator_connection(pg_conn, database_url: str | None = None):
    """Return a healthy orchestrator connection and recreate stale sockets safely."""
    return _ensure_pg_connection(pg_conn, database_url or DATABASE_URL)


def _checkpoint_investigation_state(pg_conn, investigation_id: int, findings: dict, phase: str, extra: dict | None = None) -> None:
    """Persist the current orchestration checkpoint to DB so a crash can resume safely."""
    payload = dict(findings or {})
    payload["last_tick_phase"] = phase
    payload["last_tick_checkpoint_at"] = time.time()
    if extra:
        payload.update(extra)

    with pg_conn.cursor() as cur:
        cur.execute(
            """
            UPDATE investigations
            SET findings = findings || %s::jsonb
            WHERE id = %s
            """,
            (
                Json(payload),
                investigation_id,
            ),
        )
    pg_conn.commit()


def _get_or_create_searxng_source(pg_conn) -> int:
    """Ensures a 'SearXNG OSINT Ingest' source row exists and returns its ID."""
    with pg_conn.cursor() as cur:
        cur.execute(
            """
            INSERT INTO sources (name, url, domain, category, epistemic_trust_score)
            VALUES ('SearXNG OSINT Ingest', %s, 'searxng.local', 'OSINT', 0.5)
            ON CONFLICT (url) DO NOTHING;
            """,
            (SEARXNG_URL or "https://searxng.local",)
        )
        cur.execute(
            "SELECT id FROM sources WHERE url = %s",
            (SEARXNG_URL or "https://searxng.local",)
        )
        row = cur.fetchone()
    pg_conn.commit()
    return row[0] if row else 1


def _inject_initial_queries(investigation_id: int, queries: list, pg_conn, searxng_source_id: int) -> None:
    """Executes the triage's initial queries immediately and injects URLs into raw_urls."""
    import requests
    from ai_engine.core.searxng_client import request_searxng

    def create_searxng_headers(secret: str = "") -> dict:
        headers = {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
            "Accept": "application/json",
        }
        if secret:
            headers["Authorization"] = f"Bearer {secret}"
            headers["X-API-KEY"] = secret
        return headers

    def build_searxng_params(query: str) -> dict:
        return {"q": query, "format": "json"}

    def extract_searxng_html_links(html_text: str) -> list[str]:
        import re
        urls = []
        for match in re.finditer(r'<article[^>]*class=["\'][^"\']*result[^"\']*["\'][^>]*>(.*?)</article>', html_text, re.S | re.I):
            article_html = match.group(1)
            href_match = re.search(r'href=["\'](https?://[^"\']+)["\']', article_html, re.I)
            if href_match:
                urls.append(href_match.group(1))
        if not urls:
            urls = re.findall(r'href=["\'](https?://[^"\']+)["\']', html_text, re.I)
        return urls

    with pg_conn.cursor() as cur:
        cur.execute(
            "SELECT organization_id, project_id FROM investigations WHERE id = %s",
            (investigation_id,),
        )
        scope = cur.fetchone()
    if not scope or scope[0] is None or scope[1] is None:
        raise RuntimeError(f"Investigation {investigation_id} has no assigned project")
    organization_id, project_id = scope

    print(f"[Orchestrator] Triage initial queries for investigation #{investigation_id}: {queries}")

    for q in queries:
        search_id = register_search(
            pg_conn,
            investigation_id,
            None,
            q,
            "searxng",
        )
        try:
            print(f"[Orchestrator] Running initial query #{queries.index(q)+1}/{len(queries)} for investigation #{investigation_id}: {q}")
            resp, active_searxng_url = request_searxng_rotating(
                SEARXNG_URLS,
                params=build_searxng_params(q),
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
            if not results and resp.headers.get("Content-Type", "").startswith("text/html"):
                fallback_urls = extract_searxng_html_links(resp.text)
                if fallback_urls:
                    results = [{"url": url} for url in fallback_urls]

            print(f"[Orchestrator] SearXNG results for query '{q}' (investigation #{investigation_id}): {results[:10]}")
            if results:
                print(f"[Orchestrator] SearXNG URLs for query '{q}' (investigation #{investigation_id}): {[r.get('url', '') for r in results if isinstance(r, dict) and r.get('url')]}")

            query_url_count = sum(
                1 for result in results
                if isinstance(result, dict) and isinstance(result.get("url"), str)
                and result["url"].strip()
            )
            attached_url_count = 0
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
                            source_id, url,
                            Json({
                                "investigation_id": investigation_id,
                                "osint_query": q,
                                "gateway": "searxng",
                                "gateway_url": active_searxng_url,
                                "gateway_source_id": searxng_source_id,
                            }),
                            organization_id,
                            project_id,
                            investigation_id,
                        )
                    )
                    if cur.fetchone() is not None:
                        attached_url_count += 1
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
                            attached_url_count += 1
            pg_conn.commit()
        except SearXNGUnavailable as e:
            pg_conn.rollback()
            print(f"[Orchestrator] Initial query search unavailable; URLs were not inserted: {e}")
            finish_search(
                pg_conn, search_id, status="FAILED",
                error=f"SearXNG unavailable: {e}",
            )
            continue
        except Exception as e:
            pg_conn.rollback()
            print(f"[Orchestrator] Initial query failed: '{q}': {e}")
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
            attached_url_count=attached_url_count,
        )
        time.sleep(0.5)


def run_orchestrator_tick(neo4j_driver=None) -> None:
    """
    Single orchestrator tick. Called by worker.py every S11_INTERVAL seconds.
    Safe to call even if there are no active investigations (early return).
    """
    if not DATABASE_URL:
        print("[Orchestrator] No DATABASE_URL — skipping tick")
        return

    try:
        pg_conn = psycopg2.connect(DATABASE_URL)
        pg_conn.autocommit = False
    except Exception as e:
        print(f"[Orchestrator] DB connection failed: {e}")
        return

    pg_conn = _ensure_orchestrator_connection(pg_conn)

    global _has_run_startup_recovery

    try:
        with pg_conn.cursor(cursor_factory=RealDictCursor) as cur:
            # ── Server Crash Recovery: Reset stuck leads ─────────────────────
            if not _has_run_startup_recovery:
                cur.execute("UPDATE investigation_leads SET status = 'PENDING' WHERE status = 'CLAIMED'")
                recovered = cur.rowcount
                if recovered > 0:
                    print(f"[Orchestrator] Crash Recovery: Reset {recovered} stuck CLAIMED leads back to PENDING.")
                _has_run_startup_recovery = True
            
            cur.execute(
                """
                SELECT id, target, objective, goal_type, findings, concurrent_agents
                FROM investigations
                WHERE status = 'ACTIVE'
                  AND organization_id IS NOT NULL
                  AND project_id IS NOT NULL
                ORDER BY created_at ASC
                """
            )
            active_investigations = cur.fetchall()
        pg_conn.commit()

        if not active_investigations:
            return  # Nothing to do

        print(f"[Orchestrator] Tick: {len(active_investigations)} active investigation(s)")
        searxng_source_id = _get_or_create_searxng_source(pg_conn)

        for inv in active_investigations:
            pg_conn = _ensure_orchestrator_connection(pg_conn)
            inv_id   = inv["id"]
            target   = inv["target"]
            objective = inv.get("objective") or ""
            findings = inv["findings"] or {}
            max_agents = inv["concurrent_agents"] or 5

            print(f"[Orchestrator] Processing investigation #{inv_id}: '{target}'")

            # ── Step 1: Triage on first tick (no leads yet, no initial queries) ──
            needs_triage = not findings.get("initial_queries") and not findings.get("canonical_target")
            if needs_triage:
                print(f"[Orchestrator] Investigation #{inv_id}: Running triage...")
                try:
                    triage = triage_target(
                        target,
                        neo4j_driver=neo4j_driver,
                        pg_conn=pg_conn,
                        investigation_id=inv_id,
                        objective=objective,
                        selected_goal_type=inv["goal_type"] or "PROFILING",
                        target_type_override=findings.get("target_type_override"),
                    )
                    persist_triage(inv_id, triage, pg_conn)
                    findings = dict(findings)
                    findings.update({
                        "canonical_target": triage.canonical_target,
                        "target_type": triage.target_type,
                        "target_type_source": triage._target_type_source,
                        "target_type_override": triage._target_type_override,
                        "initial_queries": triage.initial_queries,
                        "triage_rationale": triage.rationale,
                    })
                    _checkpoint_investigation_state(
                        pg_conn,
                        inv_id,
                        findings,
                        phase="triage",
                        extra={"canonical_target": triage.canonical_target, "target_type": triage.target_type},
                    )
                    if triage.initial_queries and SEARXNG_URL:
                        _inject_initial_queries(inv_id, triage.initial_queries, pg_conn, searxng_source_id)
                except Exception as e:
                    _checkpoint_investigation_state(pg_conn, inv_id, findings, phase="triage_failed", extra={"error": str(e)})
                    print(f"[Orchestrator] Triage failed for #{inv_id}: {e}")
                    continue

            primary_target = findings.get("canonical_target") or target
            primary_type = findings.get("target_type")
            primary_subject_type = primary_type or findings.get("target_type_override")
            primary_subject_type_source = findings.get("target_type_source") or (
                "ANALYST" if findings.get("target_type_override") else "AUTOMATED_SUGGESTION"
            )
            primary_target_action = ensure_primary_target_lead(
                inv_id, primary_target, primary_type, pg_conn
            )
            if primary_target_action:
                print(
                    f"[Orchestrator] {primary_target_action.capitalize()} primary target lead "
                    f"for investigation #{inv_id}: '{primary_target}'"
                )
            if not findings.get("primary_target_lead_seeded"):
                findings = dict(findings)
                findings["primary_target_lead_seeded"] = True
                _checkpoint_investigation_state(
                    pg_conn,
                    inv_id,
                    findings,
                    phase="primary_target_seed",
                    extra={"primary_target_lead_seeded": True},
                )

            # ── Step 2: Harvest — read pipeline output, score new leads ─────────
            try:
                harvest = run_harvester(
                    investigation_id     = inv_id,
                    investigation_target = target,
                    goal_type            = inv["goal_type"] or "PROFILING",
                    exhaust_predicate    = findings.get("exhaust_predicate"),
                    pg_conn              = pg_conn,
                    neo4j_driver         = neo4j_driver,
                    objective            = objective,
                    primary_subject_type = primary_subject_type or "",
                    primary_subject_type_source = primary_subject_type_source,
                )
                _checkpoint_investigation_state(
                    pg_conn,
                    inv_id,
                    findings,
                    phase="harvest",
                    extra={
                        "last_harvest_summary": harvest.get("summary"),
                        "new_leads": harvest.get("new_leads", 0),
                        "last_harvest_novel_count": harvest.get("new_leads", 0),
                        "goal_achieved": harvest.get("goal_achieved", False),
                    },
                )
                if harvest.get("goal_achieved"):
                    with pg_conn.cursor() as cur:
                        cur.execute(
                            "UPDATE investigations SET findings = findings || '{\"goal_achieved\": true}'::jsonb WHERE id = %s",
                            (inv_id,)
                        )
                    pg_conn.commit()
            except Exception as e:
                _checkpoint_investigation_state(pg_conn, inv_id, findings, phase="harvest_failed", extra={"error": str(e)})
                print(f"[Orchestrator] Harvester failed for #{inv_id}: {e}")

            try:
                assessment = refresh_investigation_assessment(pg_conn, inv_id)
                _checkpoint_investigation_state(
                    pg_conn,
                    inv_id,
                    findings,
                    phase="evidence_assessment",
                    extra={
                        "evidence_assessment_summary": {
                            "strength": assessment["strength"],
                            "hard_anchor_path_count": assessment["hard_anchor_path_count"],
                            "soft_anchor_path_count": assessment["soft_anchor_path_count"],
                            "computed_at": assessment["computed_at"],
                        }
                    },
                )
            except Exception as e:
                _checkpoint_investigation_state(
                    pg_conn,
                    inv_id,
                    findings,
                    phase="evidence_assessment_failed",
                    extra={"evidence_assessment_error": str(e)},
                )
                print(f"[Orchestrator] Evidence assessment failed for #{inv_id}: {e}")

            # ── Step 2b: Incrementally update the living investigation report ─────
            report_conn = None
            try:
                report_conn = psycopg2.connect(DATABASE_URL)
                report_conn.autocommit = False
                report_conn = _ensure_orchestrator_connection(report_conn)
                report_inv_meta = dict(inv)
                report_inv_meta["findings"] = findings
                run_report_tick(
                    investigation_id     = inv_id,
                    investigation_target = target,
                    pg_conn              = report_conn,
                    inv_meta             = report_inv_meta,
                )
                report_conn.close()
                pg_conn = _ensure_orchestrator_connection(pg_conn)
                _checkpoint_investigation_state(
                    pg_conn,
                    inv_id,
                    findings,
                    phase="report_tick_complete",
                    extra={"report_writer": "completed"},
                )
            except Exception as e:
                pg_conn = _ensure_orchestrator_connection(pg_conn)
                _checkpoint_investigation_state(pg_conn, inv_id, findings, phase="report_tick_failed", extra={"error": str(e)})
                print(f"[Orchestrator] Report writer failed for #{inv_id} (non-fatal): {e}")
            finally:
                if report_conn is not None:
                    report_conn.close()

            # ── Step 3: Check termination before spinning up agents ───────────────
            should_stop, reason = check_termination(inv_id, pg_conn)
            if should_stop:
                complete_investigation(inv_id, reason, pg_conn, neo4j_driver=neo4j_driver)
                continue

            # ── Step 4: Fan-out — spawn parallel sub-agent threads ───────────────
            if not SEARXNG_URL:
                print(f"[Orchestrator] No SEARXNG_URL — cannot run lead agents for #{inv_id}")
                continue
                
            if not validate_license(pg_conn):
                print(f"[Orchestrator] License invalid or credits exhausted. Halting agent sweep for #{inv_id}.")
                continue

            threads = []
            _goal_type = inv["goal_type"] or "PROFILING"
            for _ in range(max_agents):
                # Each thread gets its own independent DB connection to avoid
                # cursor conflicts between concurrent FOR UPDATE SKIP LOCKED calls.
                # IMPORTANT: pass loop variables as default args to freeze their
                # values — Python closures capture by reference, not by value.
                def agent_thread(
                    _inv_id=inv_id,
                    _target=target,
                    _objective=objective,
                    _primary_subject_type=primary_subject_type or "",
                    _primary_subject_type_source=primary_subject_type_source,
                    _goal_type=_goal_type,
                    _src_id=searxng_source_id
                ):
                    try:
                        agent_conn = psycopg2.connect(DATABASE_URL)
                        agent_conn.autocommit = False
                        try:
                            run_lead_agent(
                                investigation_id     = _inv_id,
                                investigation_target = _target,
                                goal_type            = _goal_type,
                                objective            = _objective,
                                primary_subject_type = _primary_subject_type,
                                primary_subject_type_source = _primary_subject_type_source,
                                searxng_url          = SEARXNG_URL,
                                pg_conn              = agent_conn,
                                searxng_source_id    = _src_id,
                            )
                        finally:
                            agent_conn.close()
                    except Exception as e:
                        print(f"[Orchestrator] Agent thread error: {e}")

                t = threading.Thread(target=agent_thread, daemon=True)
                threads.append(t)

            for t in threads:
                t.start()
            for t in threads:
                t.join(timeout=120)  # 2-min per-agent cap

            print(f"[Orchestrator] Investigation #{inv_id}: agent sweep complete")

            # Broadcast update to the frontend firehose and status listeners.
            findings = inv.get("findings") or {}
            with pg_conn.cursor() as cur:
                payload = json.dumps({
                    "id": inv_id,
                    "target": target,
                    "status": inv.get("status"),
                    "leads_explored": inv.get("leads_explored", 0),
                    "novel_discoveries": inv.get("novel_discoveries", 0),
                    "goal_achieved": findings.get("goal_achieved", False),
                    "last_summary": findings.get("last_harvest_summary"),
                    "timestamp": int(time.time())
                })
                cur.execute("NOTIFY investigation_update, %s", (payload,))
            pg_conn.commit()

    except Exception as e:
        print(f"[Orchestrator] Fatal tick error: {e}")
    finally:
        try:
            pg_conn.close()
        except Exception:
            pass
