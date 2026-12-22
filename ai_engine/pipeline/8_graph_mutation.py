# pyre-ignore-all-errors
"""
Stage 8: Neo4j Graph Projection Queue
Queues fully-resolved, epistemic-scored claims for durable Neo4j projection.
Entity names are canonicalised via the EntityDisambiguator before every MERGE.
"""

import os
import sys
import time
import json
import math
import psycopg2  # type: ignore
from concurrent.futures import ThreadPoolExecutor
from neo4j import GraphDatabase  # type: ignore
from dotenv import load_dotenv  # type: ignore
from datetime import datetime, timezone

PROJECT_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '../../'))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

if hasattr(sys.stdout, 'reconfigure'):
    sys.stdout.reconfigure(encoding='utf-8')  # type: ignore

load_dotenv(dotenv_path=os.path.join(os.path.dirname(__file__), '../../ai_engine/.env'))

from ai_engine.core.logger import get_printer  # type: ignore
from ai_engine.core.groq_pool import groq_pool  # type: ignore
from ai_engine.core.inference_pool import inference_pool as hf_pool  # type: ignore
from ai_engine.core.entity_disambiguator import get_disambiguator  # type: ignore
from ai_engine.core.json_utils import parse_json_object
from ai_engine.core.graph_projection import (
    GRAPH_MUTATION_EVENT_TYPES,
    enqueue_graph_projection_event,
)
print = get_printer(8)  # Yellow

DATABASE_URL   = os.getenv("DATABASE_URL")
NEO4J_URI      = os.getenv("NEO4J_URI")
NEO4J_USER     = os.getenv("NEO4J_USER")
NEO4J_PASSWORD = os.getenv("NEO4J_PASSWORD")

HF_EMBED_MODEL = "sentence-transformers/all-mpnet-base-v2"


def _coerce_optional_numeric_property(value):
    """Return a float only when the upstream extractor actually produced one."""
    if value is None:
        return None
    if isinstance(value, str):
        value = value.strip()
        if not value:
            return None
    try:
        number = float(value)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"Invalid numeric provenance value: {value!r}") from exc
    if not math.isfinite(number):
        raise ValueError(f"Numeric provenance value must be finite: {value!r}")
    return number


def _coerce_unit_score(value, field_name: str, default: float = 0.5) -> float:
    if value is None:
        return default
    try:
        number = float(value)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"{field_name} must be a number from 0 to 1") from exc
    if not math.isfinite(number) or not 0.0 <= number <= 1.0:
        raise ValueError(f"{field_name} must be a finite number from 0 to 1")
    return number


def _coerce_source_tier(value, default: int = 3) -> int:
    if value is None:
        return default
    normalized = str(value).strip().lower()
    if not normalized:
        return default
    if normalized.startswith("tier"):
        normalized = normalized[4:].strip()
    if normalized in {"1", "2", "3"}:
        return int(normalized)
    raise ValueError(f"source_tier must be 1, 2, or 3; got {value!r}")


def _should_run_red_team(inv_id, quote, ai_data: dict) -> bool:
    return bool(
        inv_id
        and quote
        and len(quote) > 10
        and ai_data.get("human_review_approved") is not True
    )


def _normalise_text(value) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        value = value.strip()
        return " ".join(value.split()).lower()
    return str(value).strip().lower()


def _build_claim_key(claim: dict) -> tuple[str, str, str, str, str, str]:
    """Create a canonical key for de-duplicating claim writes across whitespace/casing drift."""
    subject = _normalise_text(claim.get("subject"))
    predicate = _normalise_text(claim.get("predicate"))
    object_entity = _normalise_text(claim.get("object_entity"))
    temporal = _normalise_text(claim.get("temporal_anchor"))
    spatial = _normalise_text(claim.get("spatial_anchor"))
    fingerprint = _normalise_text(claim.get("spo_fingerprint"))
    return (subject, predicate, object_entity, temporal, spatial, fingerprint)


def _choose_canonical_claim(candidates: list[dict]) -> dict | None:
    """Choose the highest-scoring candidate, breaking ties by numeric then lexical ID."""
    if not candidates:
        return None

    def sort_key(claim: dict) -> tuple[float, tuple[int, int | str]]:
        claim_id = str(claim.get("id", ""))
        try:
            id_key = (0, int(claim_id))
        except ValueError:
            id_key = (1, claim_id)
        score = _coerce_unit_score(
            claim.get("epistemic_score"), "epistemic_score", default=0.0
        )
        return (-score, id_key)

    return min(candidates, key=sort_key)


def _embed_text(text: str) -> list | None:
    """768-dim embedding via shared InferencePool endpoint."""
    try:
        # Use the configured inference pooling endpoint; avoid passing raw model ID as URL.
        return hf_pool.embed(text)
    except Exception:
        return None

neo4j_driver = GraphDatabase.driver(
    NEO4J_URI or "",
    auth=(NEO4J_USER or "", NEO4J_PASSWORD or "")
)
MAX_WORKERS  = 4

# ── Entity Disambiguator — shared across all worker threads ──────────────────
_disambiguator = get_disambiguator(
    neo4j_driver=neo4j_driver,
    groq_pool=groq_pool,
    embed_fn=_embed_text,
)


def write_claim_to_graph(session, claim: dict, projection_event_id=None):
    """MERGE all nodes and relationships for one atomic claim.
    Entity names are resolved to canonical form before any MERGE.
    """
    if projection_event_id is not None:
        prior = session.run("""
            MATCH (c:Claim {id: $claim_id})
            RETURN c.last_projection_event_id AS event_id
        """, claim_id=str(claim["id"])).single()
        if prior and prior["event_id"] == str(projection_event_id):
            return

    # ── Canonicalise entity names before writing ───────────────────────────
    claim["subject"]       = _disambiguator.resolve(claim["subject"])
    claim["object_entity"] = _disambiguator.resolve(claim["object_entity"])
    subject_embedding = _disambiguator.embedding_for(claim["subject"])
    object_embedding = _disambiguator.embedding_for(claim["object_entity"])
    claim_key = _build_claim_key(claim)

    # 1. Entity nodes
    session.run("""
        MERGE (s:Entity {name: $subject})
          ON CREATE SET s.created_at = datetime(),
                        s.mention_count = 1,
                        s.embedding = $embedding
          ON MATCH  SET s.mention_count = s.mention_count + 1,
                        s.embedding = coalesce(s.embedding, $embedding)
    """, subject=claim["subject"], embedding=subject_embedding)

    session.run("""
        MERGE (o:Entity {name: $object})
          ON CREATE SET o.created_at = datetime(),
                        o.mention_count = 1,
                        o.embedding = $embedding
          ON MATCH  SET o.mention_count = o.mention_count + 1,
                        o.embedding = coalesce(o.embedding, $embedding)
    """, object=claim["object_entity"], embedding=object_embedding)

    # 2. Source node
    session.run("""
        MERGE (src:Source {name: $source_name})
          ON CREATE SET src.epistemic_trust = $trust,
                        src.tier = $tier,
                        src.created_at = datetime()
          ON MATCH  SET src.epistemic_trust = CASE
                          WHEN $trust > src.epistemic_trust THEN $trust
                          ELSE src.epistemic_trust END
    """, source_name=claim["source_name"],
         trust=_coerce_unit_score(claim.get("source_trust"), "source_trust", 0.4),
         tier=claim["source_tier"])

    # 3. Article node + link to Source
    session.run("""
        MERGE (a:Article {url: $url})
          ON CREATE SET a.title = $title,
                        a.author = $author,
                        a.publish_date = $publish_date,
                        a.captured_at = $captured_at,
                        a.ingested_at = $ingested_at,
                        a.created_at = datetime(),
                        a.content_sha256 = $sha256,
                        a.snapshot_path = $snap,
                        a.archive_url = $archive_url
          ON MATCH SET
                        a.author = coalesce($author, a.author),
                        a.publish_date = coalesce($publish_date, a.publish_date),
                        a.captured_at = coalesce($captured_at, a.captured_at),
                        a.ingested_at = coalesce($ingested_at, a.ingested_at),
                        a.content_sha256 = coalesce($sha256, a.content_sha256),
                        a.snapshot_path = coalesce($snap, a.snapshot_path),
                        a.archive_url = coalesce($archive_url, a.archive_url)
        WITH a
        MATCH (src:Source {name: $source_name})
        MERGE (a)-[:PUBLISHED_BY]->(src)
    """, url=claim["article_url"] or "",
         title=claim["article_title"] or "",
         author=claim.get("author"),
         publish_date=str(claim.get("publish_date") or "") or None,
         captured_at=str(claim.get("captured_at") or "") or None,
         ingested_at=str(claim.get("ingested_at") or "") or None,
         source_name=claim["source_name"],
         sha256=claim.get("content_sha256"),
         snap=claim.get("snapshot_path"),
         archive_url=claim.get("archive_url"))

    # 4. Claim node + entity links + direct SPO edge
    session.run("""
        MERGE (c:Claim {id: $claim_id})
          ON CREATE SET
            c.claim_key            = $claim_key,
            c.subject               = $subject,
            c.predicate             = $predicate,
            c.object                = $object,
            c.temporal              = $temporal,
            c.spatial               = $spatial,
            c.epistemic_domain      = $epistemic_domain,
            c.epistemic_score       = $score,
            c.extraction_confidence = $conf,
            c.is_verifiable         = $verifiable,
            c.spo_fingerprint       = $fingerprint,
            c.created_at            = datetime(),
            c.valid_from            = datetime(),
            c.valid_until           = null,
            c.is_current            = true,
            c.lifecycle             = 'ACTIVE',
            c.verdict               = 'UNVERIFIED',
            c.claim_statement       = $claim_statement,
            c.quote_context         = $quote,
            c.source_passage_verbatim = $source_passage_verbatim,
            c.source_passage_origin = $source_passage_origin,
            c.source_passage_start  = $source_passage_start,
            c.source_passage_end    = $source_passage_end,
            c.model_version         = $model_version,
            c.prompt_version        = $prompt_version,
            c.author                = $author,
            c.document_sha256       = $sha256,
            c.snapshot_path         = $snapshot_path,
            c.captured_at           = $captured_at,
            c.ingested_at           = $ingested_at,
            c.article_title         = $article_title,
            c.source_url            = $article_url,
            c.source_name           = $source_name,
            c.publish_date          = $publish_date
          ON MATCH SET
            c.epistemic_score = $score,
            c.claim_statement = coalesce($claim_statement, c.claim_statement),
            c.quote_context = coalesce($quote, c.quote_context),
            c.source_passage_verbatim = $source_passage_verbatim,
            c.source_passage_origin = $source_passage_origin,
            c.source_passage_start = $source_passage_start,
            c.source_passage_end = $source_passage_end,
            c.model_version = coalesce($model_version, c.model_version),
            c.prompt_version = coalesce($prompt_version, c.prompt_version),
            c.author = coalesce($author, c.author),
            c.document_sha256 = coalesce($sha256, c.document_sha256),
            c.snapshot_path = coalesce($snapshot_path, c.snapshot_path),
            c.captured_at = coalesce($captured_at, c.captured_at),
            c.ingested_at = coalesce($ingested_at, c.ingested_at)
        WITH c
        MATCH (s:Entity {name: $subject}), (o:Entity {name: $object})
        MERGE (c)-[:HAS_SUBJECT]->(s)
        MERGE (c)-[:HAS_OBJECT]->(o)
        MERGE (s)-[r:PREDICATE {
            type: $predicate,
            temporal: $temporal,
            spatial: $spatial,
            claim_id: $claim_id
        }]->(o)
        SET r.epistemic_score = $score,
            r.claim_key = $claim_key,
            r.is_current = true,
            r.discovered_by_agent = $agent,
            r.source_sha256 = $sha256,
            r.verified_by_red_teamer = $red_team_validated,
            r.red_team_verified_at = CASE
                WHEN $red_team_validated THEN datetime()
                ELSE null
            END,
            r.red_team_verdict = CASE
                WHEN $red_team_validated THEN 'VALID'
                ELSE 'PENDING'
            END
        WITH c
        MATCH (a:Article {url: $article_url})
        MERGE (c)-[:EXTRACTED_FROM]->(a)
    """,
        claim_id=str(claim["id"]),
        claim_key=claim_key,
        epistemic_domain=claim.get("epistemic_domain", "EMPIRICAL"),
        subject=claim["subject"],
        predicate=claim["predicate"],
        object=claim["object_entity"],
        temporal=claim["temporal_anchor"] or "",
        spatial=claim.get("spatial_anchor") or "",
        score=_coerce_unit_score(claim.get("epistemic_score"), "epistemic_score"),
        red_team_validated=bool(claim.get("red_team_validated")),
        conf=_coerce_unit_score(claim.get("extraction_confidence"), "extraction_confidence"),
        verifiable=bool(claim["is_verifiable"]),
        fingerprint=claim.get("spo_fingerprint") or "",
        claim_statement=claim.get("claim_statement"),
        quote=claim.get("quote_context") or "",
        source_passage_verbatim=bool(claim.get("source_passage_verbatim")),
        source_passage_origin=claim.get("source_passage_origin") or "UNKNOWN",
        source_passage_start=claim.get("source_passage_start"),
        source_passage_end=claim.get("source_passage_end"),
        model_version=claim.get("model_version"),
        prompt_version=claim.get("prompt_version"),
        author=claim.get("author"),
        sha256=claim.get("content_sha256"),
        snapshot_path=claim.get("snapshot_path"),
        captured_at=str(claim.get("captured_at") or "") or None,
        ingested_at=str(claim.get("ingested_at") or "") or None,
        article_title=claim.get("article_title") or "",
        article_url=claim.get("article_url") or "",
        source_name=claim.get("source_name") or "",
        publish_date=str(claim.get("publish_date") or "") or None,
        agent="OSINT_SYNTHETIC_AGENT" if claim.get("synthetic_osint") else "WEB_SCRAPER",
    )

    # 5. Evidence node — the raw text snippet that supports the claim
    if claim.get("quote_context"):
        session.run("""
            MATCH (c:Claim {id: $claim_id})
            MERGE (e:Evidence {
                claim_id:  $claim_id,
                source_url: $src_url
            })
              ON CREATE SET
                e.raw_text       = $quote,
                e.article_title  = $title,
                e.published_by   = $src_name,
                e.epistemic_conf = $conf,
                e.is_verbatim_source_passage = $verbatim,
                e.passage_origin = $origin,
                e.document_sha256 = $document_sha256,
                e.created_at     = datetime()
              ON MATCH SET
                e.raw_text = $quote,
                e.is_verbatim_source_passage = $verbatim,
                e.passage_origin = $origin,
                e.document_sha256 = $document_sha256
            MERGE (c)-[:SUPPORTED_BY]->(e)
        """, claim_id=str(claim["id"]),
             src_url=claim["article_url"] or "",
             quote=str(claim.get("quote_context") or ""),
             title=claim.get("article_title") or "",
             src_name=claim.get("source_name") or "",
             verbatim=bool(claim.get("source_passage_verbatim")),
             origin=claim.get("source_passage_origin") or "UNKNOWN",
             document_sha256=claim.get("content_sha256") or "",
             conf=_coerce_unit_score(
                 claim.get("extraction_confidence"), "extraction_confidence"
             ))

    # 6. Timeline node — groups all claims about the same subject+predicate over time
    session.run("""
        MERGE (tl:Timeline {
            subject:   $subject,
            predicate: $predicate
        })
          ON CREATE SET tl.created_at = datetime()
          ON MATCH  SET tl.updated_at = datetime()
        WITH tl
        MATCH (c:Claim {id: $claim_id})
        MERGE (tl)-[:CONTAINS {epistemic_score: $score,
                                valid_from: $valid_from}]->(c)
    """, subject=claim["subject"], predicate=claim["predicate"],
         claim_id=str(claim["id"]),
         score=_coerce_unit_score(claim.get("epistemic_score"), "epistemic_score"),
         valid_from=datetime.now(timezone.utc).isoformat())

    # 5. Provenance: FIRST_REPORTED_BY (if discovered internet source differs)
    if claim.get("internet_original_url") and \
       claim["internet_original_url"] != claim["article_url"]:
        session.run("""
            MERGE (orig:Source {url: $orig_url})
              ON CREATE SET orig.name = $orig_name, orig.created_at = datetime()
            WITH orig
            MATCH (c:Claim {id: $claim_id})
            MERGE (c)-[:FIRST_REPORTED_BY {date: $orig_date}]->(orig)
        """,
            orig_url=claim["internet_original_url"],
            orig_name=claim.get("internet_original_source") or "Unknown",
            claim_id=str(claim["id"]),
            orig_date=str(claim.get("internet_original_date") or ""))

    # 6. Stance relationships to existing matched claims
    stance = claim.get("neo4j_stance") or "NOVEL"
    rel_map = {
        "CORROBORATES": "CORROBORATED_BY",
        "CONTRADICTS":  "CONTRADICTS",
        "EVOLVES":      "EVOLVES",
        "DUPLICATE":    "DUPLICATE_OF",
        "SUPPORTS":     "SUPPORTS",
        "ENRICHES":     "ENRICHES",
        "DEBUNKS":      "DEBUNKS",
    }
    rel_type = rel_map.get(stance)
    if rel_type and claim.get("neo4j_matched_claim_id"):
        session.run(f"""
            MATCH (c:Claim {{id: $cid}})
            MATCH (e:Claim {{id: $eid}})
            MERGE (c)-[:{rel_type} {{similarity: $sim}}]->(e)
        """,
            cid=str(claim["id"]),
            eid=str(claim["neo4j_matched_claim_id"]),
            sim=float(claim.get("neo4j_similarity") or 0.0))

    # 7. Map the Fossil Record (Corroboration Matrix)
    if claim.get("corroborations"):
        for cor in claim["corroborations"]:
            if not cor.get("url"): continue
            
            session.run("""
                MERGE (src:Source {name: $src_name})
                  ON CREATE SET src.tier = $tier, src.epistemic_trust = $trust, src.created_at = datetime()
                MERGE (a:Article {url: $url})
                  ON CREATE SET a.title = $title, a.created_at = datetime()
                MERGE (a)-[:PUBLISHED_BY]->(src)
                
                WITH a
                MATCH (c:Claim {id: $claim_id})
                MERGE (c)-[:CORROBORATED_BY {timestamp: $date, quote: $quote}]->(a)
            """, 
                claim_id=str(claim["id"]),
                src_name=cor["source_name"] or "Unknown",
                tier=_coerce_source_tier(cor["source_tier"]),
                trust=_coerce_unit_score(
                    cor.get("source_trust"), "corroboration source_trust", 0.4
                ),
                url=cor["url"],
                title=cor["title"],
                date=cor["date"],
                quote=cor["quote"][:2000]
            )

    # 8. Mutate Media node for Visual Provenance
    if claim.get("media"):
        media_url = claim["media"]["url"]
        phash = claim["media"].get("phash") or ""
        synthetic_prob = _coerce_optional_numeric_property(claim["media"].get("synthetic_probability"))
        cross_modal_sim = _coerce_optional_numeric_property(claim.get("cross_modal_similarity"))
        if synthetic_prob is not None and not 0.0 <= synthetic_prob <= 1.0:
            raise ValueError("synthetic_probability must be from 0 to 1")
        if cross_modal_sim is not None and not -1.0 <= cross_modal_sim <= 1.0:
            raise ValueError("cross_modal_similarity must be from -1 to 1")

        prop_fragments = []
        params = {
            "media_url": media_url,
            "phash": phash,
            "claim_id": str(claim["id"]),
        }
        if synthetic_prob is not None:
            prop_fragments.append("synthetic_probability: $synthetic_prob")
            params["synthetic_prob"] = synthetic_prob
        if cross_modal_sim is not None:
            prop_fragments.append("cross_modal_similarity: $cross_modal_sim")
            params["cross_modal_sim"] = cross_modal_sim

        rel_props = f" {{{', '.join(prop_fragments)}}}" if prop_fragments else ""
        session.run(f"""
            MERGE (m:Media {{url: $media_url}})
              ON CREATE SET m.phash = $phash,
                            m.created_at = datetime()
            WITH m
            MATCH (c:Claim {{id: $claim_id}})
            MERGE (c)-[:SUPPORTED_BY{rel_props}]->(m)
        """, **params)

    # 9. Graph Attribution (Investigation Tracking)
    inv_id = claim.get("investigation_id")
    if inv_id:
        session.run("""
            MATCH (c:Claim {id: $claim_id})
            MERGE (inv:Investigation {id: $inv_id})
              ON CREATE SET inv.created_at = datetime()
            MERGE (c)-[:DISCOVERED_DURING]->(inv)
            SET c.discovered_by = $agent
        """, claim_id=str(claim["id"]),
             inv_id=int(inv_id),
             agent="OSINT_SYNTHETIC_AGENT" if claim.get("synthetic_osint") else "WEB_SCRAPER")

    if projection_event_id is not None:
        session.run("""
            MATCH (c:Claim {id: $claim_id})
            SET c.last_projection_event_id = $event_id
        """, claim_id=str(claim["id"]), event_id=str(projection_event_id))


def _enqueue_graph_projection(cursor, claim: dict) -> None:
    enqueue_graph_projection_event(cursor, claim["id"], claim)
    cursor.execute("""
        UPDATE extracted_claims
        SET status = 'GRAPH_PENDING',
            pipeline_stage = 'STAGE_8_GRAPH_PENDING'
        WHERE id = %s
          AND pipeline_stage = 'STAGE_8_MUTATION_IN_PROGRESS'
          AND status IN ('AUTO_APPROVE', 'PROCESSING', 'FAILED_MUTATION')
    """, (claim["id"],))
    if cursor.rowcount != 1:
        raise RuntimeError(
            f"Claim {claim['id']} is no longer owned by Stage 8"
        )


def apply_graph_mutation_event(tx, payload: dict) -> None:
    event_type = payload.get("event_type")
    if event_type not in GRAPH_MUTATION_EVENT_TYPES:
        raise ValueError(f"Unsupported graph mutation event: {event_type!r}")
    claim_id = str(payload["claim_id"])

    claim = tx.run(
        "MATCH (c:Claim {id: $claim_id}) RETURN c.id AS id LIMIT 1",
        claim_id=claim_id,
    ).single()
    if claim is None:
        raise RuntimeError(f"Claim {claim_id} is missing for {event_type} projection")

    if event_type == "CLAIM_EVOLUTION":
        old_claim_id = str(payload["old_claim_id"])
        old_claim = tx.run(
            "MATCH (c:Claim {id: $claim_id}) RETURN c.id AS id LIMIT 1",
            claim_id=old_claim_id,
        ).single()
        if old_claim is None:
            raise RuntimeError(
                f"Claim {old_claim_id} is missing for {event_type} projection"
            )
        lifecycle = payload["lifecycle"]
        if lifecycle not in ("SUPERSEDED", "ENRICHED_BY"):
            raise ValueError(f"Invalid evolution lifecycle: {lifecycle!r}")
        now = payload["effective_at"]
        if lifecycle == "SUPERSEDED":
            tx.run("""
                MATCH (old:Claim {id: $old_id})
                SET old.valid_until = datetime($now),
                    old.is_current = false,
                    old.lifecycle = $lifecycle
                WITH old
                MATCH (new:Claim {id: $new_id})
                MERGE (new)-[r:SUPERSEDES]->(old)
                ON CREATE SET r.effective_date = datetime($now),
                              r.similarity = $similarity
            """, old_id=old_claim_id, new_id=claim_id, now=now,
                 lifecycle=lifecycle, similarity=float(payload["similarity"]))
        else:
            tx.run("""
                MATCH (old:Claim {id: $old_id})
                SET old.valid_until = datetime($now),
                    old.is_current = false,
                    old.lifecycle = $lifecycle
            """, old_id=old_claim_id, now=now, lifecycle=lifecycle)
        tx.run("""
            MATCH (old:Claim {id: $old_id})-[:HAS_SUBJECT]->(s:Entity),
                  (old)-[:HAS_OBJECT]->(o:Entity)
            MATCH (s)-[r:PREDICATE]->(o)
            WHERE r.type = old.predicate AND r.is_current = true
              AND (
                  r.claim_id = old.id
                  OR (r.claim_id IS NULL AND (r.claim_key = old.claim_key OR r.claim_key IS NULL))
              )
            SET r.is_current = false, r.valid_until = datetime($now)
        """, old_id=old_claim_id, now=now)
    elif event_type == "CLAIM_CONTRADICTION":
        old_claim_id = str(payload["old_claim_id"])
        old_claim = tx.run(
            "MATCH (c:Claim {id: $claim_id}) RETURN c.id AS id LIMIT 1",
            claim_id=old_claim_id,
        ).single()
        if old_claim is None:
            raise RuntimeError(
                f"Claim {old_claim_id} is missing for {event_type} projection"
            )
        now = payload["detected_at"]
        tx.run("""
            MATCH (new:Claim {id: $new_id})
            MATCH (old:Claim {id: $old_id})
            SET new.lifecycle = 'DISPUTED',
                old.lifecycle = 'DISPUTED',
                new.is_current = false,
                old.is_current = false,
                new.valid_until = datetime($now),
                old.valid_until = datetime($now)
            MERGE (new)-[r:CONTRADICTS]->(old)
            ON CREATE SET r.detected_at = datetime($now)
            WITH new, old
            OPTIONAL MATCH (sn:Entity)<-[:HAS_SUBJECT]-(new)-[:HAS_OBJECT]->(on:Entity)
            OPTIONAL MATCH (so:Entity)<-[:HAS_SUBJECT]-(old)-[:HAS_OBJECT]->(oo:Entity)
            OPTIONAL MATCH (sn)-[rn:PREDICATE {type: new.predicate}]->(on)
            WHERE rn.claim_id = new.id OR rn.claim_id IS NULL
            OPTIONAL MATCH (so)-[ro:PREDICATE {type: old.predicate}]->(oo)
            WHERE ro.claim_id = old.id OR ro.claim_id IS NULL
            SET rn.is_current = false, rn.valid_until = datetime($now),
                ro.is_current = false, ro.valid_until = datetime($now)
        """, new_id=claim_id, old_id=old_claim_id, now=now)
        tx.run("""
            MERGE (cv:Controversy {subject: $subject, predicate: $predicate})
              ON CREATE SET cv.created_at = datetime($now),
                            cv.claim_count = 0,
                            cv.open = true,
                            cv.resolved = false,
                            cv.verdict = 'HUMAN_REVIEW_PENDING'
              ON MATCH SET cv.updated_at = datetime($now)
            WITH cv
            MATCH (new:Claim {id: $new_id})
            MATCH (old:Claim {id: $old_id})
            MERGE (cv)-[:INCLUDES {role: 'DISPUTED'}]->(new)
            MERGE (cv)-[:INCLUDES {role: 'DISPUTED'}]->(old)
            WITH cv
            OPTIONAL MATCH (cv)-[:INCLUDES]->(included:Claim)
            WITH cv, count(DISTINCT included) AS included_count
            SET cv.claim_count = included_count
        """, subject=payload["subject"], predicate=payload["predicate"], now=now,
             new_id=claim_id, old_id=old_claim_id)
    elif event_type == "CLAIM_RETRACTED":
        now = payload["retracted_at"]
        tx.run("""
            MATCH (c:Claim {id: $claim_id})
            SET c.lifecycle = 'RETRACTED',
                c.is_current = false,
                c.valid_until = datetime($now)
            MERGE (c)-[r:RETRACTED]->(:RetractedFlag)
            ON CREATE SET r.retracted_at = datetime($now)
        """, claim_id=claim_id, now=now)
    elif event_type == "CLAIM_CONFIRMED":
        tx.run("""
            MERGE (conf:Source {url: $source_url})
              ON CREATE SET conf.name = $source_url, conf.created_at = datetime()
            WITH conf
            MATCH (c:Claim {id: $claim_id})
            MERGE (c)-[r:CONFIRMED_BY]->(conf)
            ON CREATE SET r.confirmed_at = datetime($confirmed_at)
        """, claim_id=claim_id, source_url=payload["source_url"],
             confirmed_at=payload["confirmed_at"])
    elif event_type == "CLAIM_REVALIDATION":
        tx.run("""
            MATCH (c:Claim {id: $claim_id})
            SET c.epistemic_score = $score,
                c.last_revalidated_at = datetime($revalidated_at)
            FOREACH (_ IN CASE WHEN $lifecycle IS NULL THEN [] ELSE [1] END |
                SET c.lifecycle = $lifecycle
            )
        """, claim_id=claim_id, score=float(payload["score"]),
             revalidated_at=payload["revalidated_at"],
             lifecycle=payload.get("lifecycle"))
    elif event_type == "SOURCE_TRUST":
        source = tx.run(
            "MATCH (s:Source {name: $source_name}) RETURN s.name AS name LIMIT 1",
            source_name=payload["source_name"],
        ).single()
        if source is None:
            raise RuntimeError(
                f"Source {payload['source_name']!r} is missing for trust projection"
            )
        tx.run("""
            MATCH (s:Source {name: $source_name})
            SET s.epistemic_trust = $trust
        """, source_name=payload["source_name"], trust=float(payload["trust"]))
    else:
        raise ValueError(f"Unsupported graph mutation event: {event_type!r}")


def _record_graph_projection_failure(event_id: int, error: Exception) -> None:
    connection = psycopg2.connect(DATABASE_URL)
    try:
        with connection.cursor() as cursor:
            cursor.execute("""
                UPDATE graph_projection_outbox
                SET attempts = attempts + 1,
                    last_error = %s,
                    next_attempt_at = CURRENT_TIMESTAMP + INTERVAL '30 seconds'
                WHERE id = %s AND processed_at IS NULL
            """, (str(error)[:1000], event_id))
        connection.commit()
    except Exception:
        connection.rollback()
        raise
    finally:
        connection.close()


def process_graph_projection_outbox() -> bool:
    connection = psycopg2.connect(DATABASE_URL)
    event_id = None
    try:
        with connection.cursor() as cursor:
            cursor.execute("""
                SELECT id, claim_id, payload
                FROM graph_projection_outbox
                WHERE processed_at IS NULL
                  AND next_attempt_at <= CURRENT_TIMESTAMP
                  AND NOT EXISTS (
                      SELECT 1
                      FROM graph_projection_outbox earlier
                      WHERE earlier.id < graph_projection_outbox.id
                        AND earlier.processed_at IS NULL
                        AND (
                            earlier.claim_id = graph_projection_outbox.claim_id
                            OR (
                                graph_projection_outbox.payload->>'event_type' = 'SOURCE_TRUST'
                                AND earlier.payload->>'event_type' = 'SOURCE_TRUST'
                                AND earlier.payload->>'source_name' =
                                    graph_projection_outbox.payload->>'source_name'
                            )
                        )
                  )
                ORDER BY id
                LIMIT 1
                FOR UPDATE SKIP LOCKED
            """)
            row = cursor.fetchone()
            if not row:
                connection.rollback()
                return False

            event_id, claim_id, claim = row
            if isinstance(claim, str):
                claim = json.loads(claim)
            if not isinstance(claim, dict):
                raise ValueError(f"Invalid graph projection payload for event {event_id}")
            is_mutation_event = "event_type" in claim
            payload_claim_id = claim.get("claim_id") if is_mutation_event else claim.get("id")
            if int(payload_claim_id if payload_claim_id is not None else -1) != claim_id:
                raise ValueError(f"Invalid graph projection payload for event {event_id}")

            with neo4j_driver.session() as graph_session:
                if is_mutation_event:
                    graph_session.execute_write(apply_graph_mutation_event, claim)
                else:
                    graph_session.execute_write(
                        write_claim_to_graph, claim, event_id
                    )

            if not is_mutation_event:
                cursor.execute("""
                    UPDATE extracted_claims
                    SET status = 'GRAPH_COMMITTED',
                        pipeline_stage = 'COMPLETE'
                    WHERE id = %s
                      AND status = 'GRAPH_PENDING'
                      AND pipeline_stage = 'STAGE_8_GRAPH_PENDING'
                """, (claim_id,))
                if cursor.rowcount != 1:
                    raise RuntimeError(
                        f"Claim {claim_id} is no longer pending graph projection"
                    )
            cursor.execute("""
                UPDATE graph_projection_outbox
                SET processed_at = CURRENT_TIMESTAMP,
                    last_error = NULL
                WHERE id = %s AND processed_at IS NULL
            """, (event_id,))
        connection.commit()
        return True
    except Exception as error:
        connection.rollback()
        if event_id is not None:
            try:
                _record_graph_projection_failure(event_id, error)
            except Exception as record_error:
                print(
                    f"[Graph Projection] Could not record failure for event "
                    f"{event_id}: {record_error}"
                )
        raise
    finally:
        connection.close()

def mutation_worker(worker_id: int):
    try:
        phases = [
            (100, "AND ru.investigation_id IN (SELECT id FROM investigations WHERE status = 'ACTIVE')"),
        ]
        def _pg():
            """Open a fresh short-lived Postgres connection.
            Neon serverless drops idle connections after a few seconds,
            so we open-and-close per operation rather than holding one open.
            """
            return psycopg2.connect(DATABASE_URL)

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
                    score = None
                    verifiable = None
                    fingerprint = None
                    quote = None
                    art_title = None
                    pub_date = None
                    art_url = None
                    src_name = None
                    src_trust = None
                    orig_url = None
                    orig_src = None
                    orig_date = None
                    stance = None
                    matched_id = None
                    similarity = None
                    ai_metadata = None
                    raw_article_id = None
                    inv_id = None
                    synthetic_osint = None
                    content_sha256 = None
                    snapshot_path = None

                    with _pg() as pg_conn:
                        with pg_conn.cursor() as cur:
                            cur.execute(f"""
                                SELECT ec.id, ec.subject, ec.predicate, ec.object_entity,
                                       ec.temporal_anchor, ec.spatial_anchor, ec.extraction_confidence,
                                       ec.epistemic_score, ec.is_verifiable,
                                       ec.spo_fingerprint, ec.quote_context,
                                       ra.title, ra.publish_date, ru.url,
                                       s.name, s.epistemic_trust_score,
                                       cp.internet_original_url, cp.internet_original_source,
                                       cp.internet_original_date, cp.neo4j_stance,
                                       cp.neo4j_matched_claim_id, cp.neo4j_similarity,
                                       ec.ai_metadata, ra.id,
                                       ru.metadata->>'investigation_id' as inv_id,
                                       ru.metadata->>'synthetic_osint' as synthetic_osint,
                                       ra.content_sha256, ra.snapshot_path,
                                       ec.model_version, ec.prompt_version, ec.claim_statement,
                                       ra.author, ra.scraped_at, ru.ingested_at, ru.archive_url
                                FROM extracted_claims ec
                                JOIN raw_articles ra  ON ec.article_id = ra.id
                                JOIN raw_urls ru      ON ra.url_id = ru.id
                                JOIN sources s        ON ru.source_id = s.id
                                LEFT JOIN claim_provenance cp ON cp.claim_id = ec.id
                                WHERE ec.pipeline_stage = 'STAGE_8_MUTATION_QUEUE'
                                  AND (
                                    ec.status IN ('AUTO_APPROVE', 'PROCESSING')
                                    OR (
                                      ec.status = 'FAILED_MUTATION'
                                      AND COALESCE((ec.ai_metadata->>'mutation_retries')::int, 0) < 3
                                    )
                                  )
                                {__filter_clause}
                                        ORDER BY
                                  CASE WHEN ec.status = 'FAILED_MUTATION' THEN 1 ELSE 0 END,
                                  ec.id
                                LIMIT 1
                                FOR UPDATE OF ec SKIP LOCKED;
                            """)
                            row = cur.fetchone()
                            if not row:
                                break

                            (claim_id, subj, pred, obj, temporal, spatial, conf, score,
                             verifiable, fingerprint, quote,
                             art_title, pub_date, art_url,
                             src_name, src_trust,
                             orig_url, orig_src, orig_date,
                             stance, matched_id, similarity, ai_metadata, raw_article_id,
                             inv_id, synthetic_osint,
                             content_sha256, snapshot_path, model_version, prompt_version,
                             claim_statement, author, captured_at, ingested_at,
                             archive_url) = row
                            cur.execute("UPDATE extracted_claims SET pipeline_stage = 'STAGE_8_MUTATION_IN_PROGRESS' WHERE id = %s", (claim_id,))
                            pg_conn.commit()

                    if claim_id is None or subj is None or pred is None or obj is None:
                        break

                    try:
                        ai_data = parse_json_object(ai_metadata)
                    except (TypeError, ValueError) as metadata_error:
                        print(f"      -> [METADATA ERROR] Claim {claim_id}: {metadata_error}")
                        ai_data = {}
                    epistemic_domain = ai_data.get("epistemic_domain", "EMPIRICAL")

                    src_tier = 1 if (src_trust or 0) >= 0.80 else (2 if (src_trust or 0) >= 0.50 else 3)

                    with _pg() as pg_conn:
                        with pg_conn.cursor() as cur:
                            cur.execute("""
                                SELECT cc.quote_context, cc.discovered_at,
                                       ra.title, ru.url,
                                       s.name, s.tier, s.epistemic_trust_score
                                FROM claim_corroborations cc
                                JOIN raw_articles ra ON cc.raw_article_id = ra.id
                                JOIN raw_urls ru ON ra.url_id = ru.id
                                JOIN sources s ON ru.source_id = s.id
                                WHERE cc.claim_id = %s
                            """, (claim_id,))
                            corrobs = []
                            for c_row in cur.fetchall():
                                corrobs.append({
                                    "quote": c_row[0] or "",
                                    "date": str(c_row[1] or ""),
                                    "title": c_row[2] or "",
                                    "url": c_row[3] or "",
                                    "source_name": c_row[4] or "",
                                    "source_tier": c_row[5] or 3,
                                    "source_trust": c_row[6] if c_row[6] is not None else 0.40
                                })

                            cur.execute("""
                                SELECT media_url, phash, synthetic_probability
                                FROM media_provenance
                                WHERE raw_article_id = %s
                            """, (raw_article_id,))
                            m_row = cur.fetchone()
                            media_support = None
                            if m_row:
                                media_support = {
                                    "url": m_row[0],
                                    "phash": m_row[1],
                                    "synthetic_probability": (
                                        float(m_row[2]) if m_row[2] is not None else None
                                    )
                                }

                    claim = dict(
                        id=claim_id, subject=subj, predicate=pred,
                        object_entity=obj, temporal_anchor=temporal, spatial_anchor=spatial,
                        extraction_confidence=conf, epistemic_score=score,
                        is_verifiable=verifiable, spo_fingerprint=fingerprint,
                        quote_context=quote,
                        red_team_validated=False,
                        claim_statement=claim_statement,
                        article_title=art_title, publish_date=pub_date,
                        author=author, captured_at=captured_at,
                        ingested_at=ingested_at, archive_url=archive_url,
                        model_version=model_version, prompt_version=prompt_version,
                        source_passage_verbatim=ai_data.get("source_passage_verbatim"),
                        source_passage_origin=ai_data.get("source_passage_origin"),
                        source_passage_start=ai_data.get("source_passage_start"),
                        source_passage_end=ai_data.get("source_passage_end"),
                        article_url=art_url, source_name=src_name,
                        source_trust=src_trust, source_tier=src_tier,
                        internet_original_url=orig_url,
                        internet_original_source=orig_src,
                        internet_original_date=orig_date,
                        neo4j_stance=stance,
                        neo4j_matched_claim_id=matched_id,
                        neo4j_similarity=similarity,
                        epistemic_domain=epistemic_domain,
                        cross_modal_similarity=ai_data.get("cross_modal_similarity"),
                        corroborations=corrobs,
                        media=media_support,
                        investigation_id=inv_id,
                        synthetic_osint=(synthetic_osint == 'true' or synthetic_osint == True),
                        content_sha256=content_sha256,
                        snapshot_path=snapshot_path
                    )

                    print(f"  [W-{worker_id}] Mutating: [{pred}] {subj[:22]} -> {obj[:22]}")

                    if _should_run_red_team(inv_id, quote, ai_data):
                        try:
                            response = groq_pool.chat_completions_create(
                                model="TIER_HEAVY",
                                messages=[
                                    {
                                        "role": "system",
                                        "content": (
                                            "You are a Forensic Validator (Red Teamer) for an OSINT system. "
                                            "Your job is to prevent hallucinations and false linkages. "
                                            "Review the extracted claim below. Does the provided quote actually "
                                            "prove this relationship beyond a reasonable doubt? Output EXACTLY one word: "
                                            "'VALID' or 'REJECTED'."
                                        )
                                    },
                                    {
                                        "role": "user",
                                        "content": (
                                            f"Subject: {subj}\n"
                                            f"Predicate: {pred}\n"
                                            f"Object: {obj}\n"
                                            f"Evidence Quote: {quote}"
                                        )
                                    }
                                ],
                                response_model=None,
                                temperature=0.0
                            )
                            text = ""
                            if hasattr(response, "choices") and response.choices:
                                text = getattr(response.choices[0].message, "content", "") or ""
                            elif isinstance(response, str):
                                text = response
                            else:
                                text = str(response)

                            print(f"      -> [W-{worker_id}] Red Teamer raw response: {text!r}")

                            ans = text.strip().upper()
                            if ans not in {"VALID", "REJECTED"}:
                                raise ValueError(
                                    f"Red Teamer returned an invalid verdict: {text!r}"
                                )
                            if ans == "REJECTED":
                                with _pg() as review_conn:
                                    with review_conn.cursor() as cur:
                                        cur.execute("""
                                            UPDATE extracted_claims
                                            SET status = 'RED_TEAM_REJECTED',
                                                pipeline_stage = 'COMPLETE',
                                                ai_metadata = COALESCE(ai_metadata, '{}'::jsonb)
                                                    || '{"red_team_rejected": true}'::jsonb
                                            WHERE id = %s
                                        """, (claim_id,))

                                        if inv_id:
                                            int_inv_id = int(inv_id)
                                            for requeue_entity in {subj, obj}:
                                                if requeue_entity and len(requeue_entity) > 2:
                                                    cur.execute("""
                                                        INSERT INTO investigation_leads
                                                            (investigation_id, entity_name, lead_type, priority, status)
                                                        VALUES (%s, %s, 'GENERAL', 90, 'PENDING')
                                                        ON CONFLICT (investigation_id, entity_name)
                                                        DO UPDATE SET priority = GREATEST(investigation_leads.priority, 90),
                                                                      status = CASE
                                                                        WHEN investigation_leads.status = 'EXPLORED'
                                                                        THEN 'PENDING'
                                                                        ELSE investigation_leads.status
                                                                      END
                                                    """, (int_inv_id, requeue_entity))
                                        review_conn.commit()
                                print(f"      -> [W-{worker_id}] RED TEAM REJECTED. Sanity check failed.")
                                items_processed += 1
                                continue
                            claim["red_team_validated"] = True
                        except Exception as e:
                            with _pg() as review_conn:
                                with review_conn.cursor() as cur:
                                    cur.execute("""
                                        UPDATE extracted_claims
                                        SET status = 'HUMAN_REVIEW',
                                            pipeline_stage = 'STAGE_HELD_FOR_REVIEW',
                                            ai_metadata = COALESCE(ai_metadata, '{}'::jsonb) || %s::jsonb
                                        WHERE id = %s
                                    """, (
                                        json.dumps({"red_team_error": str(e)[:200]}),
                                        claim_id,
                                    ))
                                    review_conn.commit()
                            print(
                                f"      -> [W-{worker_id}] Red Teamer validation failed; "
                                f"claim held for human review: {e}"
                            )
                            items_processed += 1
                            continue

                    try:
                        with _pg() as pg_conn:
                            with pg_conn.cursor() as cur:
                                _enqueue_graph_projection(cur, claim)
                                pg_conn.commit()

                        print(
                            f"      -> [W-{worker_id}] Queued graph projection. "
                            f"Score={score:.3f}"
                        )

                    except Exception as ne:
                        try:
                            _ai = parse_json_object(ai_metadata)
                        except (TypeError, ValueError) as metadata_error:
                            print(f"      -> [METADATA ERROR] Claim {claim_id}: {metadata_error}")
                            _ai = {}
                        retries = _ai.get('mutation_retries', 0) + 1
                        _ai['mutation_retries'] = retries
                        _ai['last_mutation_error'] = str(ne)[:200]

                        with _pg() as pg_conn:
                            with pg_conn.cursor() as cur:
                                if retries >= 3:
                                    cur.execute("""
                                        UPDATE extracted_claims
                                        SET status = 'DEAD_LETTER',
                                            pipeline_stage = 'STAGE_8_MUTATION_QUEUE',
                                            ai_metadata = ai_metadata || %s::jsonb
                                        WHERE id = %s
                                    """, (json.dumps({"mutation_retries": retries, "last_mutation_error": str(ne)[:200]}), claim_id))
                                    print(f"      -> [W-{worker_id}] DEAD_LETTER after {retries} attempts: {ne}")
                                else:
                                    cur.execute("""
                                        UPDATE extracted_claims
                                        SET status = 'FAILED_MUTATION',
                                            pipeline_stage = 'STAGE_8_MUTATION_QUEUE',
                                            ai_metadata = ai_metadata || %s::jsonb
                                    WHERE id = %s
                                    """, (json.dumps({"mutation_retries": retries, "last_mutation_error": str(ne)[:200]}), claim_id))
                                    print(f"      -> [W-{worker_id}] FAILED (attempt {retries}/3): {ne}")
                                pg_conn.commit()

                    items_processed += 1
                    time.sleep(0.05)

                except Exception as le:
                    print(f"  [ERROR W-{worker_id}] {le}")
                    time.sleep(2)
    except Exception as fatal:
        print(f"[FATAL W-{worker_id}] {fatal}")
        raise


def process_mutation_queue():
    print(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] "
          "Starting Stage 8: Neo4j Graph Mutation Engine (Single Pass)")

    try:
        conn = psycopg2.connect(DATABASE_URL)
        conn.autocommit = True
        cur = conn.cursor()
        cur.execute("""
            UPDATE extracted_claims ec
            SET status = 'PROCESSING',
                pipeline_stage = 'STAGE_8_MUTATION_QUEUE'
            FROM raw_articles ra
            JOIN raw_urls ru ON ru.id = ra.url_id
            JOIN investigations i ON i.id = ru.investigation_id
            WHERE ec.article_id = ra.id
              AND i.status = 'ACTIVE'
              AND ec.status = 'HUMAN_REVIEW'
              AND ec.pipeline_stage = 'STAGE_HELD_FOR_REVIEW'
              AND ec.ai_metadata->>'human_review_approved' = 'true'
        """)
        approved_recovered = cur.rowcount
        cur.execute("""
            UPDATE extracted_claims ec
            SET pipeline_stage = 'STAGE_8_MUTATION_QUEUE'
            FROM raw_articles ra
            JOIN raw_urls ru ON ru.id = ra.url_id
            JOIN investigations i ON i.id = ru.investigation_id
            WHERE ec.article_id = ra.id
              AND i.status = 'ACTIVE'
              AND ec.pipeline_stage = 'STAGE_8_MUTATION_IN_PROGRESS'
              AND ec.status IN ('AUTO_APPROVE', 'PROCESSING', 'FAILED_MUTATION')
        """)
        recovered = cur.rowcount
        cur.close()
        conn.close()
        if approved_recovered:
            print(
                f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] "
                f"Requeued {approved_recovered} previously approved claim(s) held by Stage 7."
            )
        if recovered:
            print(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] Requeued {recovered} interrupted mutation claim(s).")
    except Exception as exc:
        print(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] Mutation recovery failed: {exc}")
        raise

    try:
        conn = psycopg2.connect(DATABASE_URL)
        conn.autocommit = True
        cur = conn.cursor()
        cur.execute("""
            SELECT COUNT(*) FROM extracted_claims ec
            JOIN raw_articles ra ON ec.article_id = ra.id
            JOIN raw_urls ru ON ra.url_id = ru.id
            JOIN investigations i ON i.id = ru.investigation_id
            WHERE ec.pipeline_stage IN ('STAGE_8_MUTATION_QUEUE', 'STAGE_8_MUTATION_IN_PROGRESS')
              AND (
                ec.status IN ('AUTO_APPROVE', 'PROCESSING')
                OR (
                  ec.status = 'FAILED_MUTATION'
                  AND COALESCE((ec.ai_metadata->>'mutation_retries')::int, 0) < 3
                )
              )
              AND i.status = 'ACTIVE'
        """)
        row = cur.fetchone()
        pending = row[0] if row else 0
        cur.close()
        conn.close()

        if pending == 0:
            print(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] "
                  "Queue empty. Exiting.")
            return

        workers = min(MAX_WORKERS, max(1, pending))
        print(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] "
              f"{pending} claims. Spinning {workers} graph-write threads...")

        with ThreadPoolExecutor(max_workers=workers) as executor:
            futures = [executor.submit(mutation_worker, i) for i in range(workers)]  # type: ignore
            for f in futures:
                f.result()

        print(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] Mutation batch done.")

    except KeyboardInterrupt:
        neo4j_driver.close()
        print("Stopping Graph Mutation Engine.")
    except Exception as e:
        print(f"Fatal error: {e}")
        raise


if __name__ == "__main__":
    process_mutation_queue()
