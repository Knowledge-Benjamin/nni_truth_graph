from __future__ import annotations

from dataclasses import dataclass
import math
from typing import Optional


HARD_ANCHOR_TYPES = frozenset({"REGULATOR", "COURT", "REGISTRY"})
SOFT_ANCHOR_TYPES = frozenset({"SOFT"})
MAX_LONG_CHAIN_CONTRIBUTION = 0.25


@dataclass(frozen=True)
class EvidenceEdge:
    claim_id: str
    subject: str
    object_entity: str
    source_key: str
    source_type: str
    anchor_type: str
    classification_reviewed: bool
    reliability: Optional[float]


def _entity_key(value: str) -> str:
    return " ".join(value.strip().casefold().split())


def _unit_reliability(value: Optional[float]) -> Optional[float]:
    if value is None:
        return None
    try:
        reliability = float(value)
    except (TypeError, ValueError) as exc:
        raise ValueError("Evidence reliability must be a finite number from 0 to 1") from exc
    if not math.isfinite(reliability) or not 0.0 <= reliability <= 1.0:
        raise ValueError("Evidence reliability must be a finite number from 0 to 1")
    return reliability


def _link_weight(edge: EvidenceEdge) -> float:
    return _unit_reliability(edge.reliability) or 0.0


def _path_contribution(
    edges: list[EvidenceEdge],
    entity_path: list[str],
    entity_degrees: dict[str, int],
) -> float:
    contribution = math.prod(_link_weight(edge) for edge in edges)
    for entity in entity_path[1:]:
        degree = entity_degrees.get(entity, 0)
        if isinstance(degree, bool) or not isinstance(degree, int) or degree < 0:
            raise ValueError("Entity degrees must be non-negative integers")
        contribution *= 1.0 / math.log2(max(degree, 2))
    if len(edges) >= 6:
        contribution = min(contribution, MAX_LONG_CHAIN_CONTRIBUTION)
    return contribution


def evaluate_anchor_paths(
    target: str,
    evidence_edges: list[EvidenceEdge],
    entity_degrees: dict[str, int],
    *,
    max_hops: int = 15,
    max_candidates: int = 5000,
    max_search_states: int = 100000,
) -> dict:
    """Find a bounded, conservative set of edge- and source-independent paths.

    The result is a support index, not a calibrated probability. Unknown or
    unreviewed source classifications cannot establish an anchor or a path.
    """
    if not isinstance(target, str) or not target.strip():
        raise ValueError("target must be a non-empty string")
    if max_hops < 1 or max_candidates < 1 or max_search_states < 1:
        raise ValueError("Path search bounds must be positive integers")

    start = _entity_key(target)
    adjacency: dict[str, list[tuple[str, EvidenceEdge]]] = {}
    hard_anchors: dict[str, list[EvidenceEdge]] = {}
    soft_anchors: dict[str, list[EvidenceEdge]] = {}
    excluded_unreviewed = 0
    excluded_missing_reliability = 0

    for edge in evidence_edges:
        if not isinstance(edge.source_type, str) or not edge.source_type.strip():
            raise ValueError(f"Claim {edge.claim_id} has no source type")
        source_type = edge.source_type.strip().upper()
        if not isinstance(edge.anchor_type, str) or not edge.anchor_type.strip():
            raise ValueError(f"Claim {edge.claim_id} has no anchor type")
        anchor_type = edge.anchor_type.strip().upper()
        if anchor_type not in HARD_ANCHOR_TYPES | SOFT_ANCHOR_TYPES | {"NONE"}:
            raise ValueError(f"Claim {edge.claim_id} has an unsupported anchor type")
        if not edge.classification_reviewed or source_type == "UNKNOWN":
            excluded_unreviewed += 1
            continue
        if not isinstance(edge.source_key, str) or not edge.source_key.strip():
            raise ValueError(f"Claim {edge.claim_id} has no source-origin key")
        reliability = _unit_reliability(edge.reliability)
        if reliability is None:
            excluded_missing_reliability += 1
            continue

        subject = _entity_key(edge.subject)
        object_entity = _entity_key(edge.object_entity)
        if not subject or not object_entity:
            continue

        if anchor_type in HARD_ANCHOR_TYPES:
            hard_anchors.setdefault(subject, []).append(edge)
            hard_anchors.setdefault(object_entity, []).append(edge)
            continue
        if anchor_type in SOFT_ANCHOR_TYPES:
            soft_anchors.setdefault(subject, []).append(edge)
            soft_anchors.setdefault(object_entity, []).append(edge)
            continue

        adjacency.setdefault(subject, []).append((object_entity, edge))
        adjacency.setdefault(object_entity, []).append((subject, edge))

    for neighbors in adjacency.values():
        neighbors.sort(key=lambda item: (-_link_weight(item[1]), item[1].claim_id))

    candidate_paths = []
    search_states = 0
    truncated = False

    def walk(node: str, nodes: list[str], links: list[EvidenceEdge], used_ids: set[str]):
        nonlocal search_states, truncated
        if truncated:
            return
        search_states += 1
        if search_states > max_search_states:
            truncated = True
            return

        total_hops = len(links) + 1
        if total_hops <= max_hops:
            for anchor_kind, anchors in (
                ("HARD", hard_anchors.get(node, [])),
                ("SOFT", soft_anchors.get(node, [])),
            ):
                for anchor in anchors:
                    if anchor.claim_id in used_ids:
                        continue
                    candidate = links + [anchor]
                    source_type = (
                        links[0].source_type.strip().upper()
                        if links else anchor.source_type.strip().upper()
                    )
                    source_keys = frozenset(
                        link.source_key.strip().casefold() for link in links
                    )
                    candidate_paths.append({
                        "anchor_kind": anchor_kind,
                        "anchor_type": anchor.anchor_type.strip().upper(),
                        "anchor_source_key": anchor.source_key,
                        "source_type": source_type,
                        "source_keys": source_keys,
                        "claim_ids": tuple(link.claim_id for link in candidate),
                        "hops": len(candidate),
                        "contribution": _path_contribution(candidate, nodes, entity_degrees),
                    })
                    if len(candidate_paths) >= max_candidates:
                        truncated = True
                        return

        if len(links) + 1 >= max_hops:
            return
        for neighbor, edge in adjacency.get(node, []):
            if neighbor in nodes or edge.claim_id in used_ids:
                continue
            walk(
                neighbor,
                nodes + [neighbor],
                links + [edge],
                used_ids | {edge.claim_id},
            )
            if truncated:
                return

    walk(start, [start], [], set())

    def select_independent(kind: str) -> list[dict]:
        candidates = sorted(
            (path for path in candidate_paths if path["anchor_kind"] == kind),
            key=lambda path: (-path["contribution"], path["hops"], path["claim_ids"]),
        )
        selected = []
        used_claim_ids: set[str] = set()
        used_source_keys: set[str] = set()
        used_source_types: set[str] = set()
        for path in candidates:
            path_ids = set(path["claim_ids"])
            if (
                path_ids & used_claim_ids
                or path["source_keys"] & used_source_keys
                or path["source_type"] in used_source_types
            ):
                continue
            selected.append({
                key: value
                for key, value in path.items()
                if key != "source_keys"
            })
            used_claim_ids.update(path_ids)
            used_source_keys.update(path["source_keys"])
            used_source_types.add(path["source_type"])
        return selected

    hard_paths = select_independent("HARD")
    soft_paths = select_independent("SOFT")
    hard_support_index = 1.0 - math.prod(
        1.0 - path["contribution"] for path in hard_paths
    )
    if len(hard_paths) >= 5:
        strength = "STRONG_ANCHORED_SUPPORT"
    elif hard_paths:
        strength = "LIMITED_ANCHORED_SUPPORT"
    elif soft_paths:
        strength = "SOFT_SUPPORT_ONLY"
    else:
        strength = "NO_ANCHOR_PATH"

    return {
        "hard_anchor_path_count": len(hard_paths),
        "soft_anchor_path_count": len(soft_paths),
        "strength": strength,
        "support_index": round(hard_support_index, 6),
        "calibrated_probability": None,
        "path_search_truncated": truncated,
        "search_states": search_states,
        "excluded_unreviewed_claims": excluded_unreviewed,
        "excluded_missing_reliability_claims": excluded_missing_reliability,
        "hard_paths": hard_paths,
        "soft_paths": soft_paths,
    }
