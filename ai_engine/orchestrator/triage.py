"""
ai_engine/orchestrator/triage.py
─────────────────────────────────────────────────────────────────────────────
Intake & Triage -- Classifies a raw investigation target into:
  - goal_type   : PROFILING | EXHAUSTIVE_COLLECTION | INFRASTRUCTURE | FINANCIAL
  - target_type : EMAIL | IP | DOMAIN | WALLET | PERSON | ORGANISATION | QUESTION
  - initial seed queries for SearXNG
  - (optionally) seeds the investigation_leads table with typed entities

Uses the existing llm_router singleton. No new API configuration needed.
"""

import re
import json
import psycopg2
from psycopg2.extras import Json
from typing import Optional, Union, Any
from pydantic import BaseModel, Field, PrivateAttr, field_validator

import os
import sys
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), '../../../')))
from ai_engine.core.llm_router import llm_pool


# ── Pydantic schema for the triage LLM response ─────────────────────────────

class TriageResult(BaseModel):
    _target_type_source: str = PrivateAttr(default="AI_SUGGESTION")
    _target_type_override: Optional[str] = PrivateAttr(default=None)

    goal_type: str = Field(
        description=(
            "Classify the investigation goal. "
            "PROFILING = deep footprint on a specific person/entity. "
            "EXHAUSTIVE_COLLECTION = find as many instances of a category as possible (e.g. 'all funders'). "
            "INFRASTRUCTURE = technical/cyber investigation (IPs, domains, servers). "
            "FINANCIAL = follow the money (wallets, shell companies, transactions)."
        )
    )
    target_type: str = Field(
        description=(
            "Type of the raw target string. "
            "One of: EMAIL | IP | DOMAIN | WALLET | PERSON | ORGANISATION | EVENT | QUESTION. "
            "Use QUESTION when evidence is insufficient to identify the subject type."
        )
    )
    canonical_target: str = Field(
        description="The cleaned, canonical version of the target (trim whitespace, lowercase emails, etc.)"
    )
    exhaust_predicate: Optional[str] = Field(
        default=None,
        description=(
            "Only for EXHAUSTIVE_COLLECTION: the Neo4j relationship predicate we are trying to map. "
            "E.g. 'FUNDS', 'IS_AFFILIATED_WITH', 'OPERATES_INFRASTRUCTURE_AT'. "
            "Null for all other goal types."
        )
    )
    initial_queries: list[str] = Field(
        default_factory=list,
        description=(
            "3-7 specific SearXNG search strings to launch the investigation. "
            "Crafted like a professional OSINT analyst: specific, using operators where useful."
        )
    )
    seed_leads: list[dict] = Field(
        default_factory=list,
        description=(
            "If the target decomposes into multiple known entities, list them here. "
            "Each entry: {entity_name: str, lead_type: str, priority: int (0-100), context: str (rationale for relevance)}."
        )
    )
    rationale: str = Field(description="1-2 sentences explaining the triage decisions made.")

    @field_validator('initial_queries', mode='before')
    def _accept_flexible_initial_queries(cls, v: Any) -> list[str]:
        """
        Accept either a list of strings or a list of dicts for `initial_queries`.
        If dicts are provided, extract the best textual representation
        (`entity_name`, `query`, `text`, `name`) or fall back to stringifying
        the dict.
        """
        if v is None:
            return []
        if isinstance(v, str):
            return [v]
        if not isinstance(v, list):
            return [str(v)]

        out: list[str] = []
        for item in v:
            if isinstance(item, str):
                out.append(item)
                continue
            if isinstance(item, dict):
                s = item.get('entity_name') or item.get('query') or item.get('text') or item.get('name')
                if not s:
                    try:
                        # Join values to make a reasonable search string
                        s = ' '.join(str(x) for x in item.values() if x)
                    except Exception:
                        s = json.dumps(item)
                out.append(s)
                continue
            out.append(str(item))
        return out


# ── Regex-based pre-classification (fast, no LLM) ───────────────────────────

_EMAIL_RE  = re.compile(r'^[\w.+\-]+@[\w\-]+\.[\w.]+$')
_IP_RE     = re.compile(r'^\d{1,3}(?:\.\d{1,3}){3}$')
_DOMAIN_RE = re.compile(r'^(?:[a-zA-Z0-9\-]+\.)+[a-zA-Z]{2,}$')
_WALLET_RE = re.compile(r'^(0x[0-9a-fA-F]{40}|[13][a-km-zA-HJ-NP-Z1-9]{25,34}|bc1[a-z0-9]{39,59})$')


def _pre_classify_target_type(target: str) -> Optional[str]:
    t = target.strip()
    if _EMAIL_RE.match(t):  return "EMAIL"
    if _IP_RE.match(t):     return "IP"
    if _WALLET_RE.match(t): return "WALLET"
    if _DOMAIN_RE.match(t): return "DOMAIN"
    return None


def _normalize_query_text(query: str) -> str:
    """Normalize a raw query string without breaking exact-phrase quoting."""
    if not query:
        return ""
    q = str(query).strip()
    q = re.sub(r"\s+", " ", q)
    # Preserve explicit double quotes around exact phrases. Only trim outer whitespace.
    return q.strip()


def _contextualize_queries_to_target(target: str, queries: list[str], context_hints: Optional[list[str]] = None) -> list[str]:
    """Ground every initial query to the investigation target context before search injection.

    This is the triage-side contextualization pass. It rewrites detached initial queries
    into target-grounded queries using the investigation target as the grounding anchor.
    """
    clean_target = (target or "").strip().strip('"').strip("'")
    if not clean_target:
        return [q for q in queries if q]

    output: list[str] = []
    seen: set[str] = set()
    context_tokens = [str(x).strip() for x in (context_hints or []) if str(x).strip()]

    for q in queries:
        q = _normalize_query_text(q)
        if not q:
            continue

        # If target not already present, anchor it explicitly.
        if clean_target.lower() not in q.lower():
            q = f'"{clean_target}" {q}'

        # Preserve any known context hints when they are available.
        for hint in context_tokens:
            hint_str = _normalize_query_text(hint)
            if hint_str and hint_str.lower() not in q.lower():
                q = f'{q} {hint_str}'

        if q not in seen:
            output.append(q)
            seen.add(q)
    return output[:6]


# Backward-compatible alias for the older triage-side helper naming.
def _anchor_queries_to_target(target: str, queries: list[str], context_hints: Optional[list[str]] = None) -> list[str]:
    return _contextualize_queries_to_target(target, queries, context_hints=context_hints)


def _looks_like_low_signal_queries(target: str, target_type: str, queries: list[str]) -> bool:
    """Return True when the generated queries are too generic or obviously noisy."""
    if not queries:
        return True

    clean_target = (target or "").strip().strip('"').strip("'")
    clean_target_l = clean_target.lower()

    # Every query must mention the investigation target at least once.
    for q in queries:
        ql = q.lower()
        if clean_target_l not in ql:
            return True

    if target_type == "PERSON":
        # Person searches should include at least one high-signal modifier such as linkedin/profile/news/wiki.
        has_marker = any(marker in q.lower() for q in queries for marker in ["linkedin", "profile", "news", "bio", "wiki", "resume", "social", "site:"])
        if not has_marker:
            return True

        # Reject obvious duplicate/OR-chain noise like '"Name" OR "Name" biography'.
        for q in queries:
            ql = q.lower()
            if ql.count(clean_target_l) >= 3 or (" or " in ql and clean_target_l in ql and ql.count(clean_target_l) >= 2):
                return True
        return False

    return False


def _expand_person_queries(target: str, queries: list[str]) -> list[str]:
    """Expand person-target queries into higher-signal variants while preserving the exact phrase."""
    if not queries:
        return []

    clean_target = (target or "").strip().strip('"').strip("'")
    expanded: list[str] = []
    seen: set[str] = set()

    for q in queries:
        q = str(q).strip()
        if not q:
            continue
        if q not in seen:
            expanded.append(q)
            seen.add(q)

        if not clean_target:
            continue

        exact_phrase = f'"{clean_target}"'
        if q.startswith(exact_phrase):
            for suffix in [
                f'{q} profile',
                f'{q} site:linkedin.com/in',
                f'{q} -anitta -anita',
            ]:
                if suffix not in seen:
                    expanded.append(suffix)
                    seen.add(suffix)

    return expanded[:6]


def _build_rule_based_triage(
    target: str,
    pre_type: Optional[str],
    graph_seed_leads: list[dict],
    selected_goal_type: Optional[str] = None,
    target_type_override: Optional[str] = None,
) -> "TriageResult":
    """Reliable deterministic triage fallback used when the LLM response is empty or malformed."""
    clean_target = (target or "").strip().strip('"').strip("'")
    cleaned = clean_target.lower()

    if target_type_override:
        target_type = target_type_override
    elif pre_type:
        target_type = pre_type
    elif _EMAIL_RE.match(clean_target):
        target_type = "EMAIL"
    elif _IP_RE.match(clean_target):
        target_type = "IP"
    elif _WALLET_RE.match(clean_target):
        target_type = "WALLET"
    elif _DOMAIN_RE.match(clean_target):
        target_type = "DOMAIN"
    else:
        target_type = "QUESTION"

    goal_type = selected_goal_type or "PROFILING"
    canonical_target = cleaned
    rationale = f"Deterministic fallback triage generated from the supplied target '{clean_target}'."

    if target_type == "PERSON":
        queries = [
            f'"{clean_target}"',
            f'"{clean_target}" profile',
            f'"{clean_target}" site:linkedin.com/in',
            f'"{clean_target}" news -anitta -anita',
        ]
    elif target_type == "DOMAIN":
        queries = [
            f'{clean_target} whois',
            f'{clean_target} site:whois.domaintools.com',
            f'{clean_target} company records',
        ]
    elif target_type == "EMAIL":
        queries = [
            f'{clean_target} email leak',
            f'{clean_target} public profile',
            f'{clean_target} breach dump',
        ]
    elif target_type == "IP":
        queries = [
            f'{clean_target} abuseipdb',
            f'{clean_target} whois',
            f'{clean_target} shodan',
        ]
    elif target_type == "WALLET":
        queries = [
            f'{clean_target} blockchain explorer',
            f'{clean_target} transaction history',
            f'{clean_target} wallet analytics',
        ]
    elif target_type == "EVENT":
        queries = [
            f'"{clean_target}" event date location',
            f'"{clean_target}" organizers participants',
            f'"{clean_target}" event reporting',
        ]
    else:
        queries = [
            f'"{clean_target}" investigation',
            f'"{clean_target}" news',
            f'"{clean_target}" profile',
        ]

    result = TriageResult(
        goal_type=goal_type,
        target_type=target_type,
        canonical_target=canonical_target,
        exhaust_predicate=None,
        initial_queries=queries,
        seed_leads=[],
        rationale=rationale,
    )
    result._graph_seed_leads = graph_seed_leads  # type: ignore[attr-defined]
    result._target_type_source = (
        "ANALYST" if target_type_override else "RULE_BASED_SUGGESTION"
    )
    result._target_type_override = target_type_override
    return result


# ── Main triage function ─────────────────────────────────────────────────────

def triage_target(
    target: str,
    neo4j_driver=None,
    pg_conn=None,
    investigation_id: Optional[int] = None,
    objective: str = "",
    selected_goal_type: Optional[str] = None,
    target_type_override: Optional[str] = None,
) -> "TriageResult":
    raw_target_type = _pre_classify_target_type(target)
    pre_type = target_type_override or raw_target_type

    postgres_context = ""
    scoped_investigation_ids: list[int] = []
    if pg_conn:
        try:
            with pg_conn.cursor() as cur:
                scope = None
                if investigation_id is not None:
                    cur.execute(
                        """
                        SELECT organization_id, project_id
                        FROM investigations
                        WHERE id = %s
                        """,
                        (investigation_id,),
                    )
                    scope = cur.fetchone()

                if not scope or scope[0] is None or scope[1] is None:
                    raise ValueError("Investigation project scope is unavailable")

                organization_id, project_id = scope
                cur.execute(
                    """
                    SELECT id
                    FROM investigations
                    WHERE organization_id = %s AND project_id = %s
                    """,
                    (organization_id, project_id),
                )
                scoped_investigation_ids = [row[0] for row in cur.fetchall()]

                # 1. Sweep investigations
                cur.execute("""
                    SELECT id, target, findings->>'last_harvest_summary' AS summary
                    FROM investigations
                    WHERE organization_id = %s
                      AND project_id = %s
                      AND (target ILIKE %s OR findings->>'last_harvest_summary' ILIKE %s)
                    ORDER BY created_at DESC
                    LIMIT 3
                """, (organization_id, project_id, f"%{target}%", f"%{target}%"))
                past_invs = cur.fetchall()
                if past_invs:
                    postgres_context += "\n\nPAST INVESTIGATIONS MENTIONING TARGET:\n"
                    for pid, ptarget, psumm in past_invs:
                        if psumm:
                            postgres_context += f"- Inv #{pid} (Target: {ptarget}): {psumm[:200]}...\n"
                        else:
                            postgres_context += f"- Inv #{pid} (Target: {ptarget})\n"
                
                # 2. Sweep raw articles
                cur.execute("""
                    SELECT ra.id, ra.title
                    FROM raw_articles ra
                    JOIN raw_urls ru ON ru.id = ra.url_id
                    WHERE ru.organization_id = %s
                      AND ru.project_id = %s
                      AND ra.title ILIKE %s
                    LIMIT 5
                """, (organization_id, project_id, f"%{target}%"))
                past_arts = cur.fetchall()
                if past_arts:
                    postgres_context += "\nEXISTING INTERNAL ARTICLES MENTIONING TARGET:\n"
                    for aid, atitle in past_arts:
                        postgres_context += f"- #{aid}: {atitle}\n"
        except Exception as e:
            print(f"[Triage] Postgres context lookup failed (non-fatal): {e}")

    graph_context = ""
    graph_seed_leads: list[dict] = []
    if neo4j_driver and scoped_investigation_ids and not raw_target_type:
        try:
            with neo4j_driver.session() as session:
                # Fix: was toLower() missing $name — now correctly passes parameter
                result = session.run(
                    """
                    MATCH (seed:Claim)-[:DISCOVERED_DURING]->(seed_inv:Investigation)
                    WHERE seed_inv.id IN $investigation_ids
                    MATCH (seed)-[:HAS_SUBJECT|HAS_OBJECT]->(e:Entity)
                    WHERE toLower(e.name) = toLower($name)
                       OR toLower(e.name) CONTAINS toLower($name)
                    WITH e, count(DISTINCT seed) AS mentions
                    ORDER BY mentions DESC
                    LIMIT 1
                    OPTIONAL MATCH
                        (related_claim:Claim)-[:DISCOVERED_DURING]->(related_inv:Investigation),
                        (related_claim)-[:HAS_SUBJECT|HAS_OBJECT]->(e),
                        (related_claim)-[:HAS_SUBJECT|HAS_OBJECT]->(related:Entity)
                    WHERE related_inv.id IN $investigation_ids AND related <> e
                    WITH e, mentions, related_claim.predicate AS rel_type,
                         related.name AS other, count(DISTINCT related_claim) AS pop
                    RETURN e.name AS name, mentions,
                           collect(DISTINCT CASE WHEN other IS NOT NULL THEN {
                               rel: rel_type, other: other, pop: pop
                           } END)[..150] AS relations
                    """,
                    {"name": target, "investigation_ids": scoped_investigation_ids}
                )
                record = result.single()
                if record:
                    name     = record["name"]
                    mentions = record["mentions"] or 0
                    rels     = record["relations"] or []

                    # Build graph context hint for the LLM
                    graph_context = (
                        f"\n\nIMPORTANT — target already in knowledge graph: "
                        f"{name} ({mentions} mentions). "
                        f"Known relations sample: "
                        + ", ".join(f"{r['rel']}→{r['other']}" for r in rels[:10] if r.get('other'))
                        + "\nFocus queries on what is NOT yet in the graph."
                    )

                    # Seed ALL graph neighbors directly as leads — no LLM gatekeeping
                    for rel in rels:
                        other = rel.get("other")
                        if not other or not other.strip():
                            continue
                        pop = rel.get("pop", 0) or 0
                        # Priority: higher mention count → higher priority (cap 95)
                        priority = min(95, 40 + min(55, int(pop / 5)))
                        lead_type = "PERSON" if any(
                            kw in (rel.get("rel") or "").upper()
                            for kw in ("BORN", "FOUNDED_BY", "CEO", "DIRECTOR", "APPOINTED", "HIRED")
                        ) else "ORGANISATION" if any(
                            kw in (rel.get("rel") or "").upper()
                            for kw in ("OWNS", "CONTROLS", "FUNDS", "PARTNER", "SUBSIDIARY", "IS_PART_OF")
                        ) else "GENERAL"
                        graph_seed_leads.append({
                            "entity_name": other.strip(),
                            "lead_type":   lead_type,
                            "priority":    priority,
                            "context":     f"Discovered in knowledge graph as a direct neighbor of {name} with relationship: {rel.get('rel')}",
                        })

                    print(f"[Triage] Graph seed: found {len(graph_seed_leads)} neighbors for '{name}'")
        except Exception as e:
            print(f"[Triage] Neo4j context lookup failed (non-fatal): {e}")

    type_hint = (
        f"\n\nANALYST-SELECTED primary subject type: {target_type_override}. "
        "Use this exact type; do not replace it with an automated classification."
        if target_type_override
        else ""
    )
    automated_type_hint = (
        f"\n\nAUTOMATED FORMAT SUGGESTION (not analyst-confirmed): {raw_target_type}"
        if raw_target_type and not target_type_override
        else ""
    )
    selected_goal_hint = (
        f"\n\nANALYST-SELECTED investigation type: {selected_goal_type}. "
        "Use this exact type; do not replace it with an automated classification."
        if selected_goal_type
        else ""
    )

    system_prompt = (
        "You are an OSINT intake analyst for Truth Workbench. "
        "Prepare a scoped investigation plan from the analyst's subject and objective. "
        "Generate precise SearXNG search queries for the supplied case, and treat any automated subject classification as a suggestion. "
        "Prefer exact-phrase queries, use one or two high-signal modifiers, "
        "and avoid duplicate terms, long OR-chains, and generic noise. "
        "Every seed query must remain anchored to the supplied investigation target; never emit detached topic terms like 'Parliament' or 'birth certificate leaks' by themselves."
    )

    user_prompt = (
        f"New investigation target submitted:\n\n"
        f"  TARGET: {target}\n"
        f"  OBJECTIVE: {objective.strip() or 'Not supplied'}\n"
        f"  Investigation type: {selected_goal_type or 'Suggest from the case objective'}\n"
        f"{type_hint}"
        f"{automated_type_hint}"
        f"{selected_goal_hint}"
        f"{postgres_context}"
        f"{graph_context}\n\n"
        "Perform triage. Keep the selected investigation type unchanged. Generate the target_type suggestion, canonical form, "
        "3-5 initial SearXNG queries, any seed leads you can derive from the target itself, "
        "and a brief rationale. Keep each query specific and relevant; avoid repeated terms and broad OR-chains."
    )

    print(f"[Triage] Intake started for investigation #{investigation_id or 'unscoped'}")

    try:
        result = llm_pool.chat_completions_create(
            model="TIER_HEAVY",
            messages=[
                {"role": "system", "content": system_prompt},
                {"role": "user",   "content": user_prompt},
            ],
            response_model=TriageResult,
            temperature=0.2,
        )
    except Exception as e:
        print(f"[Triage] LLM triage failed: {e}. Falling back to deterministic rule-based triage.")
        return _build_rule_based_triage(
            target, pre_type, graph_seed_leads, selected_goal_type, target_type_override
        )

    if not result or getattr(result, 'goal_type', None) in (None, '') or getattr(result, 'target_type', None) in (None, ''):
        print("[Triage] LLM triage returned an empty or malformed result. Falling back to deterministic rule-based triage.")
        return _build_rule_based_triage(
            target, pre_type, graph_seed_leads, selected_goal_type, target_type_override
        )

    if not getattr(result, 'initial_queries', None):
        print("[Triage] LLM triage returned no queries. Falling back to deterministic rule-based triage.")
        return _build_rule_based_triage(
            target, pre_type, graph_seed_leads, selected_goal_type, target_type_override
        )

    normalized_queries = []
    for q in getattr(result, 'initial_queries', []) or []:
        n = _normalize_query_text(q)
        if n:
            normalized_queries.append(n)

    normalized_queries = _contextualize_queries_to_target(
        target,
        normalized_queries,
        context_hints=[postgres_context, graph_context],
    )

    if _looks_like_low_signal_queries(target, getattr(result, 'target_type', '') or (pre_type or 'QUESTION'), normalized_queries):
        print("[Triage] LLM queries were low-signal or noisy. Falling back to deterministic rule-based triage.")
        return _build_rule_based_triage(
            target, pre_type, graph_seed_leads, selected_goal_type, target_type_override
        )

    result.target_type = target_type_override or result.target_type
    result.goal_type = selected_goal_type or result.goal_type
    result._target_type_source = (
        "ANALYST" if target_type_override else "AI_SUGGESTION"
    )
    result._target_type_override = target_type_override
    if result.target_type == 'PERSON':
        normalized_queries = _expand_person_queries(target, normalized_queries)

    result.initial_queries = normalized_queries
    print(
        f"[Triage] Completed for investigation #{investigation_id or 'unscoped'}: "
        f"type_source={result._target_type_source}, query_count={len(normalized_queries)}"
    )
    # Attach graph neighbors so persist_triage can insert them
    result._graph_seed_leads = graph_seed_leads  # type: ignore[attr-defined]
    return result


def persist_triage(investigation_id: int, triage: "TriageResult", pg_conn) -> None:
    # Merge LLM seed_leads + graph-sourced leads
    graph_leads: list[dict] = getattr(triage, '_graph_seed_leads', [])
    all_leads = list(triage.seed_leads) + graph_leads

    with pg_conn.cursor() as cur:
        cur.execute(
            """
            UPDATE investigations
            SET findings = findings || %s::jsonb
            WHERE id = %s
            """,
            (
                Json({
                    "canonical_target":  triage.canonical_target,
                    "target_type":       triage.target_type,
                    "target_type_source": triage._target_type_source,
                    "target_type_override": triage._target_type_override,
                    "exhaust_predicate": triage.exhaust_predicate,
                    "triage_rationale":  triage.rationale,
                    "initial_queries":   triage.initial_queries,
                }),
                investigation_id,
            )
        )
        inserted_leads = 0
        for lead in all_leads:
            cur.execute(
                """
                INSERT INTO investigation_leads
                    (investigation_id, entity_name, lead_type, priority, status, context)
                VALUES (%s, %s, %s, %s, 'PENDING', %s)
                ON CONFLICT (investigation_id, entity_name) DO NOTHING
                """,
                (
                    investigation_id,
                    lead.get("entity_name", ""),
                    lead.get("lead_type", "GENERAL"),
                    lead.get("priority", 50),
                    lead.get("context", "Seed lead identified during triage."),
                )
            )
            inserted_leads += 1
    pg_conn.commit()
    print(
        f"[Triage] Investigation #{investigation_id}: "
        f"goal={triage.goal_type}, target_type={triage.target_type}, "
        f"queries={len(triage.initial_queries)}, "
        f"llm_leads={len(triage.seed_leads)}, graph_leads={len(graph_leads)}, "
        f"total_leads_inserted={inserted_leads}"
    )


def ensure_primary_target_lead(
    investigation_id: int,
    target: str,
    target_type: Optional[str],
    pg_conn,
) -> str | None:
    """Create the target lead, or recover its legacy zero-URL first attempt once."""
    entity_name = (target or "").strip()
    if not entity_name:
        return None

    supported_types = {"EMAIL", "IP", "DOMAIN", "WALLET", "PERSON", "ORGANISATION", "EVENT"}
    lead_type = (target_type or "").strip().upper()
    if lead_type not in supported_types:
        lead_type = "GENERAL"

    action = None
    with pg_conn.cursor() as cur:
        cur.execute(
            """
            SELECT il.id, il.status, il.search_attempts,
                   EXISTS (
                       SELECT 1
                       FROM raw_urls ru
                       WHERE ru.metadata ->> 'lead_id' = il.id::text
                   ) AS has_urls
            FROM investigation_leads il
            WHERE il.investigation_id = %s
              AND LOWER(TRIM(il.entity_name)) = LOWER(TRIM(%s))
            LIMIT 1
            FOR UPDATE OF il
            """,
            (investigation_id, entity_name),
        )
        existing = cur.fetchone()
        if existing:
            if (
                existing[1] == "EXPLORED"
                and existing[2] == 0
                and not existing[3]
            ):
                cur.execute(
                    """
                    UPDATE investigation_leads
                    SET status = 'PENDING',
                        search_attempts = 1,
                        next_search_at = NOW(),
                        last_search_error = 'Recovered legacy target lead with no attached URLs',
                        explored_at = NULL
                    WHERE id = %s
                    """,
                    (existing[0],),
                )
                action = "requeued"
        else:
            cur.execute(
                """
                INSERT INTO investigation_leads
                    (investigation_id, entity_name, lead_type, priority, status, context)
                SELECT %s, %s, %s, 100, 'PENDING', %s
                ON CONFLICT (investigation_id, entity_name) DO NOTHING
                RETURNING id
                """,
                (
                    investigation_id,
                    entity_name,
                    lead_type,
                    "Primary investigation target.",
                ),
            )
            action = "created" if cur.fetchone() is not None else None
    pg_conn.commit()
    return action
