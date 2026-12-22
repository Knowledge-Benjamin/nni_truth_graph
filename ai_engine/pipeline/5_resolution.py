"""
Stage 5: Provenance Discovery & Neo4j Cross-Reference Engine

For each PROCESSING claim this stage:
1. Builds a semantic search fingerprint from the claim's SPO triple.
2. Uses Serper API (Google Search) to hunt for the earliest occurrence of that fact on the internet.
3. Validates candidate URLs against the Wayback Machine CDX API for true first-seen timestamps.
4. Cross-references the claim against existing Neo4j graph nodes via embedding cosine similarity.
5. Classifies the relationship: ORIGINAL | CORROBORATES | CONTRADICTS | DUPLICATE | EVOLVES
6. If a true original source is found outside our graph, fires a new URL into the Stage 1 queue.
7. Updates the claim's pipeline_stage and the epistemic score based on findings.
"""

import os
import sys
import time
import math
import json
import requests  # type: ignore[import]
import psycopg2  # type: ignore[import]
import threading
from datetime import datetime, timezone, timedelta
from concurrent.futures import ThreadPoolExecutor
from typing import Optional

print("[INIT] Loading Neo4j driver...")
from neo4j import GraphDatabase  # type: ignore[import]

print("[INIT] Loading dotenv...")
from dotenv import load_dotenv  # type: ignore[import]

# Force UTF-8 output to avoid Windows charmap errors on Unicode characters
if hasattr(sys.stdout, 'reconfigure'):
    sys.stdout.reconfigure(encoding='utf-8')  # type: ignore[attr-defined]

# Ensure the project root is on the path so we can import ai_engine.core
PROJECT_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '../../'))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

print("[INIT] Importing core modules (this may block if testing API keys)...")
from ai_engine.core.epistemic_trust import EpistemicTrustScorer  # type: ignore[import]
from ai_engine.core.logger import get_printer  # type: ignore[import]
from ai_engine.core.claim_assessment_audit import record_claim_assessment
from ai_engine.core.searxng_client import request_searxng_rotating  # type: ignore[import]
print("[INIT] Importing inference_pool...")
from ai_engine.core.inference_pool import inference_pool as hf_pool  # type: ignore[import]
print = get_printer(5)  # Bright Green

print("[INIT] Instantiating Scorer...")
_scorer = EpistemicTrustScorer()

print("[INIT] Loading dotenv for DB urls...")
load_dotenv(dotenv_path=os.path.join(os.path.dirname(__file__), '../../ai_engine/.env'))

print("[INIT] Loading DATABASE_URL...")
DATABASE_URL   = os.getenv("DATABASE_URL")
print("[INIT] Loading SEARXNG_URL...")
SEARXNG_URL    = os.getenv("SEARXNG_URL", "https://knowledgebenji-searchserver.hf.space")
print("[INIT] Loading GROQ_API_KEY...")
GROQ_API_KEY   = os.getenv("GROQ_API_KEY")
print("[INIT] Loading NEO4J_URI...")
NEO4J_URI      = os.getenv("NEO4J_URI", "bolt://localhost:7687")
print("[INIT] Loading NEO4J_USER...")
NEO4J_USER     = os.getenv("NEO4J_USER", "neo4j")
print("[INIT] Loading NEO4J_PASSWORD...")
NEO4J_PASSWORD = os.getenv("NEO4J_PASSWORD", "password")

from tenacity import retry, wait_exponential, stop_after_attempt, retry_if_exception_type  # type: ignore[import]


class Neo4jUnavailable(RuntimeError):
    """Raised when Stage 5 cannot complete its required Neo4j lookup."""

def embed_text(text: str) -> Optional[list]:
    """Returns a 768-dim embedding via HF Inference API (key-rotating pool)."""
    try:
        return hf_pool.embed(text)
    except Exception as e:
        print(f"      [Embed Error] {e}")
        return None

print("[INIT] Importing groq_pool...")
from ai_engine.core.groq_pool import groq_pool  # type: ignore[import]

print("[INIT] Preparing Neo4j driver lifecycle...")
neo4j_driver = None
_neo4j_driver_lock = threading.Lock()


def _get_neo4j_driver():
    """Create one thread-safe driver per Stage 5 batch, on demand."""
    global neo4j_driver
    with _neo4j_driver_lock:
        if neo4j_driver is None:
            neo4j_driver = GraphDatabase.driver(NEO4J_URI, auth=(NEO4J_USER, NEO4J_PASSWORD))
        return neo4j_driver


def _close_neo4j_driver() -> None:
    """Close the current batch driver and allow the next batch to recreate it."""
    global neo4j_driver
    with _neo4j_driver_lock:
        driver = neo4j_driver
        neo4j_driver = None
    if driver is not None:
        driver.close()

llm_client   = groq_pool
# Embedding-heavy provenance checks; external APIs may throttle at this concurrency.
MAX_WORKERS = 10
RESOLUTION_STALE_AFTER_SECONDS = 540

WAYBACK_CDX = os.getenv(
    "WAYBACK_CDX_URL",
    f"{os.getenv('CC_PROXY_BASE', 'https://cc-proxy-qvem3ril2q-uc.a.run.app')}/wayback/cdx/search/cdx"
)
CC_PROXY_BASE = os.getenv("CC_PROXY_BASE", "https://cc-proxy-qvem3ril2q-uc.a.run.app")

_cc_index_url_cache: str | None = None

def _get_cc_index_url() -> str | None:
    """Fetch and cache the latest Common Crawl CDX index URL via proxy (one-time lookup)."""
    global _cc_index_url_cache
    if _cc_index_url_cache:
        return _cc_index_url_cache
    try:
        headers = {'User-Agent': 'KnowledgeBenjiTruthGraphBot/1.0 (Contact: admin@example.com)'}
        timeout = int(os.getenv('CC_PROXY_TIMEOUT', '10'))
        resp = requests.get(f"{CC_PROXY_BASE}/collinfo.json", headers=headers, timeout=timeout)
        resp.raise_for_status()
        raw = resp.json()
        if raw:
            # Proxy rewrites cdx-api to relative paths, so prepend the proxy base
            raw_path = raw[0].get('cdx-api', '')
            if raw_path.startswith('/'):
                _cc_index_url_cache = f"{CC_PROXY_BASE}{raw_path}"
            else:
                # Fully qualified — replace index.commoncrawl.org with the proxy
                _cc_index_url_cache = raw_path.replace("https://index.commoncrawl.org", CC_PROXY_BASE)
    except requests.exceptions.RequestException as e:
        print(f"  [CC] Network error fetching collinfo via proxy: {e}")
        # Leave cache unset; caller will treat as unavailable
        return None
    except Exception as e:
        print(f"  [CC] Failed to fetch collinfo via proxy: {e}")
    return _cc_index_url_cache

# ─────────────────────────────────────────────────────────────────────────────
# HELPERS
# ─────────────────────────────────────────────────────────────────────────────

def cosine_similarity(a: list[float], b: list[float]) -> float:
    dot = sum(x*y for x, y in zip(a, b))
    mag_a = math.sqrt(sum(x**2 for x in a))
    mag_b = math.sqrt(sum(x**2 for x in b))
    return dot / (mag_a * mag_b) if mag_a and mag_b else 0.0

@retry(
    wait=wait_exponential(multiplier=1.5, min=4, max=20),
    stop=stop_after_attempt(4),
    retry=retry_if_exception_type(Exception)
)
def searxng_search(query: str, date_before: Optional[str] = None) -> list[dict]:
    """
    Searches via our self-hosted SearXNG instance.
    date_before: ISO date string 'YYYY-MM-DD'.
    """
    # Use a plain JSON search request without a time filter to avoid empty-result responses
    # from the hosted SearXNG instance.
    payload = {
        "q": query,
        "format": "json",
    }
    headers = {
        "User-Agent": "KnowledgeBenjiTruthGraphBot/1.0 (Contact: admin@example.com)",
        "Accept": "application/json",
    }
    # We rely on Wayback CDX for exact timestamp validation anyway.
    
    resp, _active_searxng_url = request_searxng_rotating(
        None,
        params=payload,
        headers=headers,
        method="post",
        timeout=10,
        retries=2,
    )
    data = resp.json()
    return data.get("results", [])

import threading

_archive_lock = threading.Lock()
_last_archive_call = 0.0
ARCHIVE_RATE_LIMIT = 60.0 / 45.0  # 45 requests per minute

def _apply_rate_limit():
    global _last_archive_call
    with _archive_lock:
        now = time.time()
        elapsed = now - _last_archive_call
        if elapsed < ARCHIVE_RATE_LIMIT:
            time.sleep(ARCHIVE_RATE_LIMIT - elapsed)
        _last_archive_call = time.time()

@retry(
    wait=wait_exponential(multiplier=1.5, min=2, max=6),
    stop=stop_after_attempt(3),
    retry=retry_if_exception_type((requests.exceptions.RequestException, Exception))
)
def wayback_first_seen(url: str) -> datetime | None:
    """Query CDX API for the earliest archived snapshot of a URL. Retries on timeout."""
    try:
        _apply_rate_limit()
        headers = {'User-Agent': 'KnowledgeBenjiTruthGraphBot/1.0 (Contact: admin@example.com)'}
        timeout = int(os.getenv('WAYBACK_TIMEOUT', '60'))
        params = {
            "url": url, "output": "json", "fl": "timestamp",
            "limit": 1, "from": "19900101", "filter": "statuscode:200"
        }
        try:
            resp = requests.get(WAYBACK_CDX, params=params, headers=headers, timeout=timeout)
        except requests.exceptions.RequestException as e:
            # Network issues (timeout, connection error, DNS). Log and return None to avoid crashing worker.
            print(f"  [WAYBACK NETWORK] {e} -- treating as 'not archived' for now")
            return None

        if not resp.text.strip():
            return None # URL not archived

        try:
            data = resp.json()
        except ValueError:
            return None # Invalid JSON usually means not archived

        if data and len(data) > 1:
            ts = data[1][0]  # Skip header row
            return datetime.strptime(ts, "%Y%m%d%H%M%S").replace(tzinfo=timezone.utc)
        return None
    except Exception as e:
        # Unexpected errors: log and return None rather than raising to keep worker alive
        print(f"  [WAYBACK ERROR] Unexpected exception: {e}")
        return None

@retry(
    wait=wait_exponential(multiplier=1.5, min=2, max=6),
    stop=stop_after_attempt(3),
    retry=retry_if_exception_type((requests.exceptions.RequestException, Exception))
)
def common_crawl_first_seen(url: str) -> datetime | None:
    """Query Common Crawl Index API for the earliest archived snapshot. Retries on timeout."""
    try:
        _apply_rate_limit()
        headers = {'User-Agent': 'KnowledgeBenjiTruthGraphBot/1.0 (Contact: admin@example.com)'}
        
        latest_index = _get_cc_index_url()
        if not latest_index:
            return None  # Proxy unavailable or still booting up
        
        _apply_rate_limit()
        params = {"url": url, "output": "json", "limit": 1}
        resp = requests.get(latest_index, params=params, headers=headers, timeout=30)
        
        if resp.status_code == 200 and resp.text.strip():
            first_line = resp.text.strip().split('\n')[0]
            data = json.loads(first_line)
            ts = data.get("timestamp")
            if ts:
                return datetime.strptime(ts, "%Y%m%d%H%M%S").replace(tzinfo=timezone.utc)
        return None
    except (requests.exceptions.RequestException, Exception) as e:
        print(f"  [CC ERROR] {repr(e)} | Retrying {url[:30]}...")
        raise e

def fire_new_ingestion(
    url: str,
    source_name: str,
    investigation_id: int,
    organization_id: int | None = None,
    project_id: int | None = None,
):
    """Queue a newly discovered original source inside its investigation."""
    pg_conn = None
    try:
        pg_conn = psycopg2.connect(DATABASE_URL)
        with pg_conn.cursor() as cur:
            # Upsert a 'DISCOVERED' source record
            cur.execute("""
                INSERT INTO sources (name, url, domain, category, epistemic_trust_score)
                VALUES (%s, %s, %s, 'Discovered', 0.50)
                ON CONFLICT (url) DO NOTHING
                RETURNING id;
            """, (source_name, url, url.split('/')[2] if '/' in url else url))
            row = cur.fetchone()
            if not row:
                cur.execute("SELECT id FROM sources WHERE url = %s", (url,))
                row = cur.fetchone()
            if not row:
                raise RuntimeError(f"Unable to resolve source record for discovered URL: {url}")
            source_id = row[0]

            # Keep discoveries attached to the originating project.
            cur.execute("""
                INSERT INTO raw_urls
                    (source_id, url, metadata, status, organization_id, project_id, investigation_id)
                VALUES (%s, %s, %s, 'PENDING_SCRAPE', %s, %s, %s)
                ON CONFLICT DO NOTHING;
            """, (
                source_id,
                url,
                json.dumps({
                    "origin": "provenance_discovery",
                    "investigation_id": investigation_id,
                }),
                organization_id,
                project_id,
                investigation_id,
            ))
            pg_conn.commit()
            print(f"      -> [FIRED INGESTION] New original source queued: {url[:60]}")  # type: ignore[index]
    except Exception as e:
        if pg_conn is not None and not pg_conn.closed:
            pg_conn.rollback()
        print(f"      [INGESTION FIRE ERROR] {e}")
    finally:
        if pg_conn is not None and not pg_conn.closed:
            pg_conn.close()

# ─────────────────────────────────────────────────────────────────────────────
# NEO4J CROSS-REFERENCE
# ─────────────────────────────────────────────────────────────────────────────

STANCE_MODEL_ROUTE = "TIER_HEAVY"
STANCE_PROMPT_VERSION = "neo4j-claim-relation-v1"


def neo4j_cross_reference(
    subject: str,
    predicate: str,
    obj: str,
    claim_embedding: list[float],
    investigation_id: int,
) -> dict:
    """
    Compare against claims attributed to this investigation only, using the
    vector index when available and a case-scoped scan otherwise.
    """
    result: dict = {
        "stance": "ORIGINAL",
        "matched_claim_id": None,
        "similarity": 0.0,
        "contradiction_weights": [],
        "stance_method": "SIMILARITY_THRESHOLD",
        "stance_model_version": None,
        "stance_prompt_version": None,
    }

    if not investigation_id:
        raise ValueError("investigation_id is required for case-scoped cross-reference")

    try:
        with _get_neo4j_driver().session() as session:
            records = []
            use_vector_index = False
            try:
                records = session.run(
                    """
                    CALL db.index.vector.queryNodes('claim_embedding_idx', 200, $embedding)
                    YIELD node AS c, score
                    WHERE c.predicate = $predicate
                    MATCH (c)-[:DISCOVERED_DURING]->(
                        :Investigation {id: $investigation_id}
                    )
                    RETURN c.id AS id, c.subject AS subj, c.object AS obj,
                           c.embedding AS emb, c.epistemic_score AS es,
                           score AS vector_score
                    """,
                    embedding=claim_embedding,
                    investigation_id=int(investigation_id),
                    predicate=predicate,
                ).data()
                use_vector_index = bool(records)
            except Exception:
                records = []

            if not records:
                records = session.run(
                    """
                    MATCH (c:Claim)-[:DISCOVERED_DURING]->(
                        :Investigation {id: $investigation_id}
                    )
                    WHERE c.predicate = $predicate AND c.embedding IS NOT NULL
                    RETURN c.id AS id, c.subject AS subj, c.object AS obj,
                           c.embedding AS emb, c.epistemic_score AS es
                    LIMIT 200
                    """,
                    investigation_id=int(investigation_id),
                    predicate=predicate,
                ).data()

            best_sim = 0.0
            best_id  = None
            best_es  = 0.0
            best_rec = None

            for rec in records:
                if rec.get("emb") is None:
                    continue
                neo_emb = rec["emb"]
                if len(neo_emb) != len(claim_embedding):
                    continue
                sim = (
                    float(rec["vector_score"])
                    if use_vector_index
                    else cosine_similarity(claim_embedding, neo_emb)
                )

                if sim > best_sim:
                    best_sim = sim
                    best_id  = rec["id"]
                    best_es  = (
                        rec["es"] if rec.get("es") is not None else 0.5
                    )
                    best_rec = rec

            if best_sim >= 0.80:
                # High similarity — use Groq to do semantic stance detection on the objects
                stance_prompt = f"""
You are a logical stance detector. Compare these two claim objects:
Claim A object: "{obj}"
Claim B object: "{best_rec['obj'] if best_rec else ''}"

Given they share subject "{subject}" and predicate "{predicate}", are they:
- DUPLICATE (semantically identical)
- CONTRADICTS (logically opposite or mutually exclusive)
- CORROBORATES (supports the same conclusion)
- EVOLVES (Claim A is a newer update to Claim B)

Reply with exactly one word: DUPLICATE, CONTRADICTS, CORROBORATES, or EVOLVES.
"""
                try:
                    stance_resp = llm_client.chat_completions_create(
                        model=STANCE_MODEL_ROUTE,
                        messages=[
                            {"role": "system", "content": "You are a logical stance detector. Reply with exactly one word: DUPLICATE, CONTRADICTS, CORROBORATES, or EVOLVES."},
                            {"role": "user", "content": stance_prompt}
                        ],
                        temperature=0.0
                    )
                    stance_word = stance_resp.choices[0].message.content.strip().upper().split()[0]
                    if stance_word in ("DUPLICATE", "CONTRADICTS", "CORROBORATES", "EVOLVES"):
                        result["stance"] = stance_word
                        result["stance_method"] = "MODEL_INFERRED"
                        result["stance_model_version"] = (
                            getattr(stance_resp, "model", None)
                            or f"{STANCE_MODEL_ROUTE} (provider model not reported)"
                        )
                        result["stance_prompt_version"] = STANCE_PROMPT_VERSION
                    else:
                        raise ValueError(f"Unexpected stance label: {stance_word!r}")
                except Exception as e:
                    print(f"  [STANCE LLM ERROR] {e}")
                    result["stance"] = "CORROBORATES" if best_sim >= 0.95 else "ORIGINAL"
                    result["stance_method"] = "AUTOMATED_HEURISTIC"

                result["matched_claim_id"] = best_id
                result["similarity"] = round(best_sim, 4)  # type: ignore[call-overload]
                if result["stance"] == "CONTRADICTS":
                    result["contradiction_weights"].append(best_es)

    except Exception as e:
        print(f"  [NEO4J ERROR] {e}")
        raise Neo4jUnavailable(f"Neo4j cross-reference failed: {e}") from e

    return result

# ─────────────────────────────────────────────────────────────────────────────
# MAIN WORKER
# ─────────────────────────────────────────────────────────────────────────────

def _claim_resolution_item():
    pg_conn = psycopg2.connect(DATABASE_URL)
    try:
        with pg_conn.cursor() as cur:
            cur.execute("""
                SELECT ec.id, ec.subject, ec.predicate, ec.object_entity,
                       ec.temporal_anchor, ec.spatial_anchor, ec.extraction_confidence, ec.epistemic_score,
                       ec.created_at,
                       ra.publish_date, ra.title, ru.url, s.epistemic_trust_score,
                       ru.organization_id, ru.project_id, ru.investigation_id
                FROM extracted_claims ec
                JOIN raw_articles ra ON ec.article_id = ra.id
                JOIN raw_urls ru     ON ra.url_id = ru.id
                JOIN sources s       ON ru.source_id = s.id
                WHERE ec.status = 'PROCESSING'
                  AND ec.pipeline_stage = 'STAGE_4_RESOLUTION'
                  AND ru.investigation_id IN (
                    SELECT id FROM investigations WHERE status = 'ACTIVE'
                  )
                ORDER BY CASE WHEN ru.metadata->>'investigation_id' IS NOT NULL THEN 0 ELSE 1 END, ec.id ASC
                LIMIT 1
                FOR UPDATE OF ec SKIP LOCKED;
            """)
            row = cur.fetchone()
            if row:
                cur.execute("""
                    UPDATE extracted_claims
                    SET pipeline_stage = 'STAGE_4_RESOLUTION_IN_PROGRESS',
                        resolution_started_at = NOW()
                    WHERE id = %s
                """, (row[0],))
        pg_conn.commit()
        return row
    except Exception:
        if not pg_conn.closed:
            pg_conn.rollback()
        raise
    finally:
        if not pg_conn.closed:
            pg_conn.close()


def _complete_resolution_item(
    claim_id: int,
    new_score: float,
    original_url: str | None,
    original_name: str,
    original_date: datetime | None,
    is_our_url_original: bool,
    final_stance: str,
    neo4j_result: dict,
) -> None:
    pg_conn = psycopg2.connect(DATABASE_URL)
    try:
        with pg_conn.cursor() as cur:
            cur.execute("""
                UPDATE extracted_claims
                SET epistemic_score = %s,
                    status = 'PROCESSING',
                    pipeline_stage = 'STAGE_6_DEDUP',
                    resolution_started_at = NULL
                WHERE id = %s
                  AND pipeline_stage = 'STAGE_4_RESOLUTION_IN_PROGRESS'
            """, (new_score, claim_id))
            if cur.rowcount != 1:
                raise RuntimeError(f"Claim {claim_id} is no longer owned by Stage 5")

            cur.execute("""
                INSERT INTO claim_provenance
                    (claim_id, internet_original_url, internet_original_source,
                     internet_original_date, is_our_source_original,
                     neo4j_stance, neo4j_matched_claim_id, neo4j_similarity,
                     stance_method, stance_model_version, stance_prompt_version,
                     stance_assessed_at)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, CURRENT_TIMESTAMP)
                ON CONFLICT (claim_id) DO UPDATE SET
                    internet_original_url = EXCLUDED.internet_original_url,
                    internet_original_source = EXCLUDED.internet_original_source,
                    internet_original_date = EXCLUDED.internet_original_date,
                    is_our_source_original = EXCLUDED.is_our_source_original,
                    neo4j_stance = EXCLUDED.neo4j_stance,
                    neo4j_matched_claim_id = EXCLUDED.neo4j_matched_claim_id,
                    neo4j_similarity = EXCLUDED.neo4j_similarity,
                    stance_method = EXCLUDED.stance_method,
                    stance_model_version = EXCLUDED.stance_model_version,
                    stance_prompt_version = EXCLUDED.stance_prompt_version,
                    stance_assessed_at = EXCLUDED.stance_assessed_at
            """, (
                claim_id, original_url, original_name, original_date,
                is_our_url_original, final_stance,
                neo4j_result["matched_claim_id"], neo4j_result["similarity"],
                neo4j_result["stance_method"],
                neo4j_result["stance_model_version"],
                neo4j_result["stance_prompt_version"],
            ))
            record_claim_assessment(
                cur,
                claim_id=claim_id,
                stage="STAGE_5",
                stance=final_stance,
                matched_claim_id=neo4j_result["matched_claim_id"],
                similarity=neo4j_result["similarity"],
                method=neo4j_result["stance_method"],
                model_version=neo4j_result["stance_model_version"],
                prompt_version=neo4j_result["stance_prompt_version"],
            )
        pg_conn.commit()
    except Exception:
        if not pg_conn.closed:
            pg_conn.rollback()
        raise
    finally:
        if not pg_conn.closed:
            pg_conn.close()


def _release_resolution_item(claim_id: int) -> None:
    pg_conn = psycopg2.connect(DATABASE_URL)
    try:
        with pg_conn.cursor() as cur:
            cur.execute("""
                UPDATE extracted_claims
                SET pipeline_stage = 'STAGE_4_RESOLUTION',
                    resolution_started_at = NULL
                WHERE id = %s
                  AND pipeline_stage = 'STAGE_4_RESOLUTION_IN_PROGRESS'
            """, (claim_id,))
        pg_conn.commit()
    except Exception:
        if not pg_conn.closed:
            pg_conn.rollback()
        raise
    finally:
        if not pg_conn.closed:
            pg_conn.close()


def _recover_stale_resolution_items() -> int:
    pg_conn = psycopg2.connect(DATABASE_URL)
    try:
        with pg_conn.cursor() as cur:
            cur.execute("""
                UPDATE extracted_claims
                SET pipeline_stage = 'STAGE_4_RESOLUTION',
                    resolution_started_at = NULL
                FROM raw_articles ra
                JOIN raw_urls ru ON ru.id = ra.url_id
                JOIN investigations i ON i.id = ru.investigation_id
                WHERE extracted_claims.article_id = ra.id
                  AND i.status = 'ACTIVE'
                  AND extracted_claims.status = 'PROCESSING'
                  AND extracted_claims.pipeline_stage = 'STAGE_4_RESOLUTION_IN_PROGRESS'
                  AND (
                    extracted_claims.resolution_started_at IS NULL
                    OR extracted_claims.resolution_started_at
                        < NOW() - (%s * INTERVAL '1 second')
                  )
            """, (RESOLUTION_STALE_AFTER_SECONDS,))
            recovered = cur.rowcount
        pg_conn.commit()
        return recovered
    except Exception:
        if not pg_conn.closed:
            pg_conn.rollback()
        raise
    finally:
        if not pg_conn.closed:
            pg_conn.close()


def _ensure_resolution_schema() -> None:
    pg_conn = psycopg2.connect(DATABASE_URL)
    try:
        with pg_conn.cursor() as cur:
            cur.execute("""
                ALTER TABLE extracted_claims
                ADD COLUMN IF NOT EXISTS resolution_started_at TIMESTAMP WITH TIME ZONE
            """)
        pg_conn.commit()
    except Exception:
        if not pg_conn.closed:
            pg_conn.rollback()
        raise
    finally:
        if not pg_conn.closed:
            pg_conn.close()


def resolution_worker(worker_id: int):
    items_processed = 0
    consecutive_failures = 0
    while items_processed < 20 and consecutive_failures < 3:
        claim_id = None
        try:
            row = _claim_resolution_item()
            if not row:
                break

            (claim_id, subject, predicate, obj, temporal, spatial,
             extr_conf, epist_score, claim_created_at, pub_date, art_title,
             ingest_url, src_trust, organization_id, project_id, investigation_id) = row
            print(f"  [W-{worker_id}] Resolving: [{predicate}] {subject[:30]} → {obj[:30]}")

            # ── Build search fingerprint ──────────────────────────────────────
            spo_text = f"{subject} {predicate.replace('_', ' ')} {obj}"
            claim_embed = embed_text(spo_text)

            # ── A. Internet Provenance Hunt ───────────────────────────────────
            pub_date_str = pub_date.strftime("%Y-%m-%d") if pub_date else None
            try:
                search_results = searxng_search(spo_text, date_before=pub_date_str)
            except Exception as e:
                print(f"  [SEARXNG SKIP] Search exhausted retries ({type(e).__name__}). Continuing without internet sources.")
                search_results = []

            original_url = None
            original_date = pub_date
            original_name = "Unknown"
            is_our_url_original = True

            for result in search_results[:5]:  # type: ignore[index]
                candidate_url = result.get("url", "")
                candidate_date_str = result.get("publishedDate", "")
                candidate_source = result.get("engine") or result.get("title") or "Unknown Source"

                candidate_date = None
                if candidate_date_str:
                    import re
                    rel = re.match(r'(\d+)\s+(second|minute|hour|day|week|month|year)s?\s+ago', candidate_date_str, re.I)
                    if rel:
                        n, unit = int(rel.group(1)), rel.group(2).lower()
                        deltas = {
                            'second': timedelta(seconds=n), 'minute': timedelta(minutes=n),
                            'hour': timedelta(hours=n), 'day': timedelta(days=n),
                            'week': timedelta(weeks=n), 'month': timedelta(days=n*30),
                            'year': timedelta(days=n*365)
                        }
                        candidate_date = datetime.now(timezone.utc) - deltas.get(unit, timedelta(0))
                    else:
                        for fmt in ("%b %d, %Y", "%Y-%m-%d", "%B %d, %Y", "%d %b %Y"):
                            try:
                                candidate_date = datetime.strptime(candidate_date_str, fmt).replace(tzinfo=timezone.utc)
                                break
                            except ValueError:
                                continue

                wayback_date = None
                cc_date = None
                try:
                    wayback_date = wayback_first_seen(candidate_url)
                except Exception:
                    pass
                try:
                    cc_date = common_crawl_first_seen(candidate_url)
                except Exception:
                    pass

                valid_dates = [d for d in (wayback_date, cc_date, candidate_date) if d is not None]
                earliest = min(valid_dates) if valid_dates else None
                local_pub = pub_date
                if local_pub and local_pub.tzinfo is None:
                    local_pub = local_pub.replace(tzinfo=timezone.utc)

                if earliest:
                    if local_pub is None:
                        if original_url is None:
                            original_url = candidate_url
                            original_date = earliest
                            original_name = candidate_source
                    elif earliest < local_pub:
                        is_our_url_original = False
                        original_url = candidate_url
                        original_date = earliest
                        original_name = candidate_source

            # ── B. Neo4j Cross-Reference ──────────────────────────────────────
            neo4j_result = {
                "stance": "ORIGINAL",
                "matched_claim_id": None,
                "similarity": 0.0,
                "contradiction_weights": [],
            }
            if not claim_embed:
                raise RuntimeError("Embedding unavailable; claim remains queued for retry")
            neo4j_result = neo4j_cross_reference(
                subject,
                predicate,
                obj,
                list(claim_embed),
                investigation_id,
            )
            final_stance = neo4j_result["stance"]
            if not is_our_url_original and final_stance == "ORIGINAL":
                final_stance = "CORROBORATES"

            # ── C. Re-score with new intelligence ─────────────────────────────
            if claim_created_at and claim_created_at.tzinfo is None:
                claim_created_at = claim_created_at.replace(tzinfo=timezone.utc)
            days_old = (
                max(0, (datetime.now(timezone.utc) - claim_created_at).days)
                if claim_created_at else 0
            )
            support_count = 1 if final_stance == "CORROBORATES" else 0
            new_score = _scorer.calculate_evidence_routing_score(
                extraction_confidence=extr_conf,
                source_tier=_scorer.source_tier_for_reliability(src_trust),
                support_count=support_count,
                contradiction_weights=neo4j_result.get("contradiction_weights", []),
                days_since_extracted=days_old,
                historical_source_reliability=src_trust,
            )
            routing = _scorer.determine_routing(new_score)

            _complete_resolution_item(
                claim_id,
                new_score,
                original_url,
                original_name,
                original_date,
                is_our_url_original,
                final_stance,
                neo4j_result,
            )
            print(f"      -> [W-{worker_id}] Stance: {final_stance} | Score: {new_score:.2f} | Route: {routing}")

            if not is_our_url_original and original_url and original_url != ingest_url:
                fire_new_ingestion(
                    original_url, original_name, investigation_id, organization_id, project_id
                )

            items_processed += 1
            consecutive_failures = 0
            time.sleep(1.5)
        except Exception as loop_err:
            print(f"  [ERROR W-{worker_id} Loop] {loop_err}. Releasing claim for retry.")
            if claim_id is not None:
                try:
                    _release_resolution_item(claim_id)
                except Exception as release_err:
                    print(f"  [ERROR W-{worker_id}] Could not release claim #{claim_id}: {release_err}")
            consecutive_failures += 1
            if consecutive_failures < 3:
                time.sleep(10)


def process_resolution_queue():
    print(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] Starting Stage 5: Provenance Discovery & Neo4j Cross-Reference Engine (Single Pass)")

    try:
        _ensure_resolution_schema()
        recovered = _recover_stale_resolution_items()
        if recovered:
            print(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] Requeued {recovered} stale Stage 5 claim(s).")

        conn = psycopg2.connect(DATABASE_URL)
        conn.autocommit = True
        cur = conn.cursor()

        print(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] Checking STAGE_4_RESOLUTION queue...")
        cur.execute("""
            SELECT COUNT(*) FROM extracted_claims ec
            JOIN raw_articles ra ON ra.id = ec.article_id
            JOIN raw_urls ru ON ru.id = ra.url_id
            JOIN investigations i ON i.id = ru.investigation_id
            WHERE ec.status = 'PROCESSING'
              AND ec.pipeline_stage = 'STAGE_4_RESOLUTION'
              AND i.status = 'ACTIVE'
        """)
        row = cur.fetchone()
        pending = row[0] if row else 0
        cur.close()
        conn.close()

        if pending == 0:
            print(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] Queue empty. Exiting.")
            return

        workers = min(MAX_WORKERS, max(1, pending))
        print(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {pending} claims pending. Spinning {workers} provenance threads...")

        with ThreadPoolExecutor(max_workers=workers) as executor:
            futures = [executor.submit(resolution_worker, i) for i in range(workers)]  # type: ignore[arg-type]
            for f in futures:
                f.result()

        print(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] Batch complete.")

    except KeyboardInterrupt:
        print("Stopping Resolution Engine.")
    except Exception as e:
        print(f"Fatal error: {e}")
        raise
    finally:
        try:
            _close_neo4j_driver()
        except Exception:
            pass


if __name__ == "__main__":
    process_resolution_queue()
