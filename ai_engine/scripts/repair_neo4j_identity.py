"""Inspect Neo4j graph identity and optionally backfill uniquely mapped predicates."""

import argparse
import json
import os
from pathlib import Path

from dotenv import load_dotenv
from neo4j import GraphDatabase


INVESTIGATION_SUMMARY_QUERY = """
MATCH (n:Investigation)
RETURN count(n) AS total,
       count(n.id) AS with_id,
       count(n) - count(n.id) AS without_id
"""
INVESTIGATION_DUPLICATE_ID_QUERY = """
MATCH (n:Investigation)
WITH n.id AS id, count(*) AS nodes
WHERE id IS NOT NULL AND nodes > 1
RETURN id, nodes
ORDER BY nodes DESC, id
"""
INVESTIGATION_PROPERTY_SHAPES_QUERY = """
MATCH (n:Investigation)
RETURN keys(n) AS properties, count(*) AS nodes
ORDER BY nodes DESC
"""
ENTITY_SUMMARY_QUERY = """
MATCH (n:Entity)
RETURN count(n) AS total,
       count(n.id) AS with_id,
       count(n) - count(n.id) AS without_id,
       count(n.name) AS with_name,
       count(n) - count(n.name) AS without_name
"""
ENTITY_DUPLICATE_NAME_QUERY = """
MATCH (n:Entity)
WHERE n.name IS NOT NULL
WITH n.name AS name, count(*) AS nodes, collect(n.id)[0..10] AS ids
WHERE nodes > 1
RETURN name, nodes, ids
ORDER BY nodes DESC, name
LIMIT 100
"""
ENTITY_DUPLICATE_ID_QUERY = """
MATCH (n:Entity)
WHERE n.id IS NOT NULL
WITH n.id AS id, count(*) AS nodes
WHERE nodes > 1
RETURN id, nodes
ORDER BY nodes DESC, id
LIMIT 100
"""
ENTITY_PROPERTY_SHAPES_QUERY = """
MATCH (n:Entity)
RETURN keys(n) AS properties, count(*) AS nodes
ORDER BY nodes DESC
"""
PREDICATE_SUMMARY_QUERY = """
MATCH ()-[r:PREDICATE]->()
RETURN count(r) AS total,
       count(r.claim_id) AS tagged,
       count(r) - count(r.claim_id) AS untagged
"""
PREDICATE_MAPPING_SUMMARY_QUERY = """
MATCH (s:Entity)-[r:PREDICATE]->(o:Entity)
WHERE r.claim_id IS NULL
OPTIONAL MATCH (c:Claim)
WHERE c.id IS NOT NULL
  AND c.subject = s.name
  AND c.predicate = r.type
  AND c.object = o.name
  AND coalesce(c.temporal, '') = coalesce(r.temporal, '')
  AND coalesce(c.spatial, '') = coalesce(r.spatial, '')
WITH r, count(DISTINCT c) AS candidates
RETURN CASE
         WHEN candidates = 0 THEN 'unmatched'
         WHEN candidates = 1 THEN 'unique'
         ELSE 'ambiguous'
       END AS mapping,
       count(r) AS relationships
ORDER BY mapping
"""
UNIQUE_PREDICATE_CANDIDATES_QUERY = """
MATCH (s:Entity)-[r:PREDICATE]->(o:Entity)
WHERE r.claim_id IS NULL
MATCH (c:Claim)
WHERE c.id IS NOT NULL
  AND c.subject = s.name
  AND c.predicate = r.type
  AND c.object = o.name
  AND coalesce(c.temporal, '') = coalesce(r.temporal, '')
  AND coalesce(c.spatial, '') = coalesce(r.spatial, '')
WITH r, count(DISTINCT c) AS candidates, collect(DISTINCT c.id) AS ids
WHERE candidates = 1
RETURN r.type AS predicate,
       r.temporal AS temporal,
       r.spatial AS spatial,
       ids[0] AS claim_id
ORDER BY predicate, claim_id
LIMIT 100
"""
BACKFILL_UNIQUE_PREDICATE_IDS_QUERY = """
MATCH (s:Entity)-[r:PREDICATE]->(o:Entity)
WHERE r.claim_id IS NULL
MATCH (c:Claim)
WHERE c.id IS NOT NULL
  AND c.subject = s.name
  AND c.predicate = r.type
  AND c.object = o.name
  AND coalesce(c.temporal, '') = coalesce(r.temporal, '')
  AND coalesce(c.spatial, '') = coalesce(r.spatial, '')
WITH r, collect(DISTINCT c) AS candidates
WHERE size(candidates) = 1
SET r.claim_id = toString(candidates[0].id)
RETURN count(r) AS updated
"""
CONSTRAINTS_QUERY = """
SHOW CONSTRAINTS
YIELD name, type, entityType, labelsOrTypes, properties
RETURN name, type, entityType, labelsOrTypes, properties
ORDER BY name
"""
ENTITY_INDEXES_QUERY = """
SHOW INDEXES
YIELD name, type, state, labelsOrTypes, properties
WHERE 'Entity' IN labelsOrTypes
RETURN name, type, state, labelsOrTypes, properties
ORDER BY name
"""
INVESTIGATION_DUPLICATE_DETAILS_QUERY = """
MATCH (n:Investigation)
WHERE n.id IS NOT NULL
OPTIONAL MATCH (n)-[r]-(m)
WITH n, collect(
    CASE WHEN r IS NULL THEN null ELSE {
        type: type(r),
        direction: CASE WHEN startNode(r) = n THEN 'out' ELSE 'in' END,
        properties: properties(r),
        neighbor_labels: labels(m),
        neighbor_key: CASE
            WHEN m:Claim THEN toString(m.id)
            WHEN m:Entity THEN m.name
            WHEN m:Investigation THEN toString(m.id)
            ELSE elementId(m)
        END
    } END
) AS links
RETURN n.id AS identity,
       elementId(n) AS element_id,
       n AS node,
       properties(n) AS node_properties,
       links
ORDER BY identity, n.created_at
"""
ENTITY_DUPLICATE_DETAILS_QUERY = """
MATCH (n:Entity)
WHERE n.name IS NOT NULL
OPTIONAL MATCH (n)-[r]-(m)
WITH n, collect(
    CASE WHEN r IS NULL THEN null ELSE {
        type: type(r),
        direction: CASE WHEN startNode(r) = n THEN 'out' ELSE 'in' END,
        properties: properties(r),
        neighbor_labels: labels(m),
        neighbor_key: CASE
            WHEN m:Claim THEN toString(m.id)
            WHEN m:Entity THEN m.name
            WHEN m:Investigation THEN toString(m.id)
            ELSE elementId(m)
        END
    } END
) AS links
RETURN n.name AS identity,
       elementId(n) AS element_id,
       n AS node,
       properties(n) AS node_properties,
       links
ORDER BY identity, n.created_at
"""

REPORT_QUERIES = {
    "investigation_summary": INVESTIGATION_SUMMARY_QUERY,
    "investigation_duplicate_ids": INVESTIGATION_DUPLICATE_ID_QUERY,
    "investigation_property_shapes": INVESTIGATION_PROPERTY_SHAPES_QUERY,
    "entity_summary": ENTITY_SUMMARY_QUERY,
    "entity_duplicate_names": ENTITY_DUPLICATE_NAME_QUERY,
    "entity_duplicate_ids": ENTITY_DUPLICATE_ID_QUERY,
    "entity_property_shapes": ENTITY_PROPERTY_SHAPES_QUERY,
    "predicate_summary": PREDICATE_SUMMARY_QUERY,
    "predicate_mapping_summary": PREDICATE_MAPPING_SUMMARY_QUERY,
    "unique_predicate_candidates": UNIQUE_PREDICATE_CANDIDATES_QUERY,
    "constraints": CONSTRAINTS_QUERY,
    "entity_indexes": ENTITY_INDEXES_QUERY,
}


def _read_report(tx):
    report = {
        name: tx.run(query).data()
        for name, query in REPORT_QUERIES.items()
    }
    report["duplicate_identity_groups"] = [
        {key: value for key, value in group.items() if key != "_nodes"}
        for group in _duplicate_identity_groups(tx)
    ]
    return report


def _duplicate_identity_groups(tx):
    groups = []
    for label, identity_key, query in (
        ("Investigation", "id", INVESTIGATION_DUPLICATE_DETAILS_QUERY),
        ("Entity", "name", ENTITY_DUPLICATE_DETAILS_QUERY),
    ):
        records = tx.run(query).data()
        by_identity = {}
        for record in records:
            by_identity.setdefault(record["identity"], []).append(record)

        for identity, nodes in by_identity.items():
            if len(nodes) < 2:
                continue
            signatures = []
            for record in nodes:
                stable_properties = {
                    key: value
                    for key, value in record["node_properties"].items()
                    if key != "created_at"
                }
                links = sorted(
                    json.dumps(link, sort_keys=True, default=str)
                    for link in record["links"]
                    if link is not None
                )
                signatures.append((stable_properties, links))
            groups.append({
                "label": label,
                "identity_key": identity_key,
                "identity": identity,
                "node_count": len(nodes),
                "element_ids": [record["element_id"] for record in nodes],
                "exact_duplicate": all(
                    signature == signatures[0] for signature in signatures[1:]
                ),
            })
    return groups


def inspect_graph(driver):
    """Return read-only node, constraint, and predicate-mapping inventory."""
    with driver.session() as session:
        return session.execute_read(_read_report)


def merge_exact_duplicate_nodes(driver) -> list[dict]:
    """Merge only duplicate-identity groups with identical properties and neighborhoods."""
    with driver.session() as session:
        def merge_transaction(tx):
            groups = _duplicate_identity_groups(tx)
            merged = []
            for group in groups:
                if not group["exact_duplicate"]:
                    continue
                result = tx.run(
                    """
                    MATCH (n)
                    WHERE elementId(n) IN $node_ids
                    WITH collect(n) AS nodes
                    WHERE size(nodes) = size($node_ids)
                    CALL apoc.refactor.mergeNodes(
                        nodes,
                        {properties: 'discard', mergeRels: true}
                    )
                    YIELD node
                    RETURN elementId(node) AS survivor
                    """,
                    node_ids=group["element_ids"],
                ).single()
                if result is None:
                    raise RuntimeError(
                        "Neo4j duplicate identity nodes changed during merge"
                    )
                merged.append({
                    "label": group["label"],
                    "identity": group["identity"],
                    "merged_nodes": group["node_count"],
                    "survivor": result["survivor"] if result else None,
                })

            remaining = _duplicate_identity_groups(tx)
            if any(group["exact_duplicate"] for group in remaining):
                raise RuntimeError("Neo4j duplicate identity merge left exact duplicates")
            return merged

        return session.execute_write(merge_transaction)


def backfill_unique_predicate_ids(driver) -> int:
    """Set claim_id only when an untagged edge matches exactly one Claim node."""
    with driver.session() as session:
        result = session.execute_write(
            lambda tx: tx.run(BACKFILL_UNIQUE_PREDICATE_IDS_QUERY).single()
        )
    return result["updated"] if result else 0


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--apply-unique-predicate-ids",
        action="store_true",
        help="Backfill only untagged PREDICATE edges with exactly one exact-field Claim match.",
    )
    parser.add_argument(
        "--merge-exact-duplicate-nodes",
        action="store_true",
        help="Merge only identity groups whose node properties and complete relationship neighborhoods match.",
    )
    args = parser.parse_args()

    repository_root = Path(__file__).resolve().parents[2]
    load_dotenv(repository_root / "ai_engine" / ".env")
    uri = os.getenv("NEO4J_URI")
    username = os.getenv("NEO4J_USER")
    password = os.getenv("NEO4J_PASSWORD")
    if not all((uri, username, password)):
        raise RuntimeError("NEO4J_URI, NEO4J_USER, and NEO4J_PASSWORD are required")

    with GraphDatabase.driver(uri, auth=(username, password)) as driver:
        driver.verify_connectivity()
        changes = {}
        if args.merge_exact_duplicate_nodes:
            changes["identity_groups_merged"] = merge_exact_duplicate_nodes(driver)
        if args.apply_unique_predicate_ids:
            changes["predicate_ids_backfilled"] = backfill_unique_predicate_ids(driver)
        report = inspect_graph(driver)
        report.update(changes)
    print(json.dumps(report, indent=2, default=str))


if __name__ == "__main__":
    main()
