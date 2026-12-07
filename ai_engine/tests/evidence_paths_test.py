import pytest

from ai_engine.core.evidence_paths import EvidenceEdge, evaluate_anchor_paths


def _edge(
    claim_id,
    subject,
    object_entity,
    source_key,
    source_type,
    *,
    anchor_type="NONE",
    reviewed=True,
    reliability=0.9,
):
    return EvidenceEdge(
        claim_id=str(claim_id),
        subject=subject,
        object_entity=object_entity,
        source_key=source_key,
        source_type=source_type,
        anchor_type=anchor_type,
        classification_reviewed=reviewed,
        reliability=reliability,
    )


def test_finds_five_independent_paths_to_shared_regulator_anchor():
    source_types = ["FINANCIAL", "TECHNICAL", "REGISTRY", "VICTIM_REPORT", "TEXTUAL"]
    edges = []
    for index, source_type in enumerate(source_types):
        middle = f"operator-{index}"
        edges.extend([
            _edge(index * 2, "HAYG", middle, f"{source_type}-{index}", source_type),
            _edge(
                index * 2 + 1,
                middle,
                f"notice-entity-{index}",
                "regulator-notice-2022",
                "REGULATOR",
                anchor_type="REGULATOR",
            ),
        ])

    result = evaluate_anchor_paths("hayg", edges, {})

    assert result["hard_anchor_path_count"] == 5
    assert result["strength"] == "STRONG_ANCHORED_SUPPORT"
    assert result["calibrated_probability"] is None


def test_same_origin_and_source_type_do_not_count_as_independent_paths():
    edges = [
        _edge(1, "HAYG", "operator-a", "same-origin", "NEWS"),
        _edge(2, "operator-a", "anchor-a", "regulator-a", "REGULATOR", anchor_type="REGULATOR"),
        _edge(3, "HAYG", "operator-b", "same-origin", "NEWS"),
        _edge(4, "operator-b", "anchor-b", "regulator-a", "REGULATOR", anchor_type="REGULATOR"),
    ]

    result = evaluate_anchor_paths("HAYG", edges, {})

    assert result["hard_anchor_path_count"] == 1


def test_shared_claim_edges_prevent_edge_disjoint_path_counting():
    edges = [
        _edge(1, "HAYG", "shared", "origin-a", "FINANCIAL"),
        _edge(2, "shared", "operator-a", "origin-b", "TECHNICAL"),
        _edge(3, "operator-a", "anchor-a", "regulator-a", "REGULATOR", anchor_type="REGULATOR"),
        _edge(4, "shared", "operator-b", "origin-c", "REGISTRY"),
        _edge(5, "operator-b", "anchor-b", "regulator-b", "COURT", anchor_type="COURT"),
    ]

    result = evaluate_anchor_paths("HAYG", edges, {})

    assert result["hard_anchor_path_count"] == 1


def test_high_degree_hubs_reduce_path_support_index():
    edges = [
        _edge(1, "HAYG", "agency", "origin-a", "FINANCIAL"),
        _edge(2, "agency", "operator", "origin-b", "TECHNICAL"),
        _edge(3, "operator", "anchor", "regulator", "REGULATOR", anchor_type="REGULATOR"),
    ]

    ordinary = evaluate_anchor_paths("HAYG", edges, {"agency": 2})
    hub = evaluate_anchor_paths("HAYG", edges, {"agency": 60})

    assert hub["support_index"] < ordinary["support_index"]


def test_unreviewed_anchors_are_not_treated_as_hard_anchors():
    result = evaluate_anchor_paths(
        "HAYG",
        [
            _edge(
                1,
                "HAYG",
                "notice",
                "unknown-source",
                "REGULATOR",
                anchor_type="REGULATOR",
                reviewed=False,
            )
        ],
        {},
    )

    assert result["hard_anchor_path_count"] == 0
    assert result["excluded_unreviewed_claims"] == 1


def test_long_chain_contribution_is_capped_and_invalid_weights_fail():
    edges = [
        _edge(index, f"node-{index}", f"node-{index + 1}", f"origin-{index}", f"TYPE-{index}")
        for index in range(5)
    ]
    edges.append(
        _edge(6, "node-5", "anchor", "regulator", "REGULATOR", anchor_type="REGULATOR")
    )

    result = evaluate_anchor_paths("node-0", edges, {})
    assert result["hard_paths"][0]["contribution"] == pytest.approx(0.25)

    invalid = [_edge(1, "HAYG", "notice", "origin", "NEWS", reliability=1.1)]
    with pytest.raises(ValueError, match="reliability"):
        evaluate_anchor_paths("HAYG", invalid, {})
