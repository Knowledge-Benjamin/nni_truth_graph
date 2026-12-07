import importlib
from unittest.mock import Mock

from neo4j import GraphDatabase


def test_stance_score_counts_each_source_domain_once(monkeypatch):
    monkeypatch.setattr(GraphDatabase, "driver", lambda *args, **kwargs: Mock())
    cross_reference = importlib.import_module("ai_engine.pipeline.7_cross_reference")

    support_count, contradiction_weights = cross_reference._independent_stance_evidence(
        [
            (1, "SUPPORTS", 0.8),
            (2, "SUPPORTS", 0.7),
            (6, "EVOLVES", 0.95),
            (3, "CONTRADICTS", 0.9),
            (4, "CONTRADICTS", 0.4),
            (5, "EVOLVES", 0.95),
        ],
        {
            1: "same-source.example",
            2: "same-source.example",
            6: "evolution-source.example",
            3: "other-source.example",
            4: "other-source.example",
            5: "evolution-source.example",
        },
    )

    assert support_count == 1
    assert contradiction_weights == [0.9]


def test_sensitive_entities_require_review_and_approved_claims_bypass(monkeypatch):
    monkeypatch.setattr(GraphDatabase, "driver", lambda *args, **kwargs: Mock())
    cross_reference = importlib.import_module("ai_engine.pipeline.7_cross_reference")

    assert cross_reference._requires_sensitive_entity_review(
        {"subject_entity_type": "PERSON", "object_entity_type": "OTHER"},
        None,
    )
    assert cross_reference._requires_sensitive_entity_review(
        {"subject_entity_type": "UNKNOWN", "object_entity_type": "OTHER"},
        "42",
    )
    assert not cross_reference._requires_sensitive_entity_review(
        {"subject_entity_type": "UNKNOWN", "object_entity_type": "OTHER"},
        None,
    )
    assert not cross_reference._requires_sensitive_entity_review(
        {
            "subject_entity_type": "PERSON",
            "human_review_approved": True,
        },
        "42",
    )
