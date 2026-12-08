import math
import pytest

from ai_engine.core.epistemic_trust import EpistemicTrustScorer


def test_high_synthetic_media_probability_does_not_zero_text_claim_score():
    scorer = EpistemicTrustScorer()
    score = scorer.calculate_epistemic_score(
        extraction_confidence=0.8,
        source_tier=3,
        historical_source_reliability=0.4,
        media_synthetic_prob=0.95,
    )

    assert score == pytest.approx(0.56)


def test_zero_source_trust_is_not_replaced_with_tier_default():
    score = EpistemicTrustScorer().calculate_epistemic_score(
        extraction_confidence=0.8,
        source_tier=1,
        historical_source_reliability=0.0,
    )

    assert score == pytest.approx(0.32)


def test_zero_extraction_confidence_is_preserved_and_routes_to_review():
    scorer = EpistemicTrustScorer()
    score = scorer.calculate_epistemic_score(
        extraction_confidence=0.0,
        source_tier=3,
        historical_source_reliability=0.0,
    )

    assert score == 0.0
    assert scorer.determine_routing(score) == "HUMAN_REVIEW"


@pytest.mark.parametrize("value", [float("nan"), float("inf"), -0.01, 1.01])
def test_invalid_confidence_values_are_rejected(value):
    with pytest.raises(ValueError):
        EpistemicTrustScorer().calculate_epistemic_score(
            extraction_confidence=value,
            source_tier=3,
        )


@pytest.mark.parametrize("tier", [0, 4, "tier2", None, True])
def test_invalid_source_tiers_are_rejected(tier):
    with pytest.raises(ValueError, match="source_tier must be 1, 2, or 3"):
        EpistemicTrustScorer().calculate_evidence_routing_score(
            extraction_confidence=0.5,
            source_tier=tier,
        )


def test_corroboration_counts_distinct_sources_only():
    scorer = EpistemicTrustScorer()
    records = [
        {"source_id": 1, "source_tier": 2, "source_trust": 0.7},
        {"source_id": 1, "source_tier": 2, "source_trust": 0.7},
        {"source_id": 2, "source_tier": 2, "source_trust": 0.7},
    ]

    score = scorer.calculate_epistemic_score(
        extraction_confidence=0.5,
        source_tier=3,
        historical_source_reliability=0.4,
        corroboration_records=records,
    )
    one_source_score = scorer.calculate_epistemic_score(
        extraction_confidence=0.5,
        source_tier=3,
        historical_source_reliability=0.4,
        corroboration_records=records[:1],
    )

    assert score > one_source_score
    assert score == pytest.approx(0.44 + (0.1 * math.log10(3)))


def test_corroboration_collapses_multiple_source_ids_from_one_domain():
    scorer = EpistemicTrustScorer()
    same_domain = [
        {
            "source_id": source_id,
            "source_key": "publisher.example",
            "source_tier": 2,
            "source_trust": 0.7,
        }
        for source_id in (1, 2)
    ]
    one_source = [
        {
            "source_id": 1,
            "source_key": "publisher.example",
            "source_tier": 2,
            "source_trust": 0.7,
        }
    ]

    assert scorer.calculate_epistemic_score(
        extraction_confidence=0.5,
        source_tier=3,
        historical_source_reliability=0.4,
        corroboration_records=same_domain,
    ) == scorer.calculate_epistemic_score(
        extraction_confidence=0.5,
        source_tier=3,
        historical_source_reliability=0.4,
        corroboration_records=one_source,
    )


def test_low_evidence_is_uncertain_not_automatically_rejected():
    assert EpistemicTrustScorer().determine_routing(0.1) == "HUMAN_REVIEW"


def test_high_heuristic_score_stays_human_review_until_evaluation_gates_exist():
    assert EpistemicTrustScorer().determine_routing(0.99) == "HUMAN_REVIEW"


def test_legacy_score_method_remains_compatible_but_media_score_is_not_used():
    scorer = EpistemicTrustScorer()
    legacy_score = scorer.calculate_epistemic_score(
        extraction_confidence=0.8,
        source_tier=3,
        historical_source_reliability=0.4,
        media_synthetic_prob=0.95,
    )
    evidence_score = scorer.calculate_evidence_routing_score(
        extraction_confidence=0.8,
        source_tier=3,
        historical_source_reliability=0.4,
    )

    assert legacy_score == evidence_score
