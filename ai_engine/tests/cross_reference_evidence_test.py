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
