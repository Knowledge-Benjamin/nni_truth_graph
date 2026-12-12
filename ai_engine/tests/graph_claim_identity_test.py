import importlib
from unittest.mock import Mock

from neo4j import GraphDatabase


def test_graph_claim_and_predicate_relationship_keep_postgres_identity(monkeypatch):
    import ai_engine.core.entity_disambiguator as entity_disambiguator

    monkeypatch.setattr(GraphDatabase, "driver", lambda *args, **kwargs: Mock())
    monkeypatch.setattr(
        entity_disambiguator,
        "get_disambiguator",
        lambda **kwargs: Mock(resolve=lambda name: name),
    )
    graph_mutation = importlib.import_module("ai_engine.pipeline.8_graph_mutation")
    graph_mutation._disambiguator = Mock(resolve=lambda name: name)
    graph_session = Mock()

    claim = {
        "id": 101,
        "subject": "Horizon Africa Youth Grant",
        "predicate": "CHARGES",
        "object_entity": "$40 fee",
        "source_name": "Example Registry",
        "source_tier": 2,
        "article_url": "https://example.test/notice",
        "article_title": "Notice",
        "publish_date": None,
        "is_verifiable": True,
        "temporal_anchor": None,
        "spatial_anchor": None,
        "epistemic_score": 0.5,
        "extraction_confidence": 0.8,
        "corroborations": [
            {
                "source_tier": "tier3",
                "source_name": "Secondary Source",
                "source_trust": 0.4,
                "url": "https://example.test/secondary",
                "title": "Secondary notice",
                "date": None,
                "quote": "A supporting excerpt.",
            }
        ],
    }

    graph_mutation.write_claim_to_graph(graph_session, claim)

    claim_query = next(
        call.args[0] for call in graph_session.run.call_args_list
        if "MERGE (c:Claim" in call.args[0]
    )
    predicate_query = next(
        call.args[0] for call in graph_session.run.call_args_list
        if "MERGE (s)-[r:PREDICATE" in call.args[0]
    )
    corroboration_call = next(
        call for call in graph_session.run.call_args_list
        if "CORROBORATED_BY" in call.args[0]
    )
    assert "MERGE (c:Claim {id: $claim_id})" in claim_query
    assert "claim_id: $claim_id" in predicate_query
    assert corroboration_call.kwargs["tier"] == 3
