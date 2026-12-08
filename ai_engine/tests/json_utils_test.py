import importlib
from unittest.mock import Mock

from neo4j import GraphDatabase

from ai_engine.core.json_utils import parse_json_object


def test_parse_json_object_preserves_psycopg_jsonb_dictionary():
    metadata = {"human_review_approved": True, "synthetic_probability": 0.1}

    assert parse_json_object(metadata) is metadata


def test_parse_json_object_decodes_json_text():
    assert parse_json_object('{"human_review_approved": true}') == {
        "human_review_approved": True
    }


def test_approved_jsonb_claim_bypasses_second_human_review(monkeypatch):
    monkeypatch.setattr(GraphDatabase, "driver", lambda *args, **kwargs: Mock())
    cross_reference = importlib.import_module("ai_engine.pipeline.7_cross_reference")
    metadata = parse_json_object({"human_review_approved": True})

    assert cross_reference._route_claim("NOVEL", "HUMAN_REVIEW", metadata) == (
        "PROCESSING",
        "STAGE_8_MUTATION_QUEUE",
    )


def test_uncalibrated_media_score_does_not_change_claim_routing(monkeypatch):
    monkeypatch.setattr(GraphDatabase, "driver", lambda *args, **kwargs: Mock())
    cross_reference = importlib.import_module("ai_engine.pipeline.7_cross_reference")

    assert cross_reference._route_claim("NOVEL", "AUTO_APPROVE", {
        "synthetic_probability": 0.95,
    }) == (
        "HUMAN_REVIEW",
        "STAGE_HELD_FOR_REVIEW",
    )


def test_contradiction_assessment_is_not_automatically_committed(monkeypatch):
    monkeypatch.setattr(GraphDatabase, "driver", lambda *args, **kwargs: Mock())
    cross_reference = importlib.import_module("ai_engine.pipeline.7_cross_reference")

    assert cross_reference._route_claim("CONTRADICTS", "AUTO_APPROVE", {}) == (
        "HUMAN_REVIEW",
        "STAGE_HELD_FOR_REVIEW",
    )


def test_human_approved_claim_can_continue_to_mutation_queue(monkeypatch):
    monkeypatch.setattr(GraphDatabase, "driver", lambda *args, **kwargs: Mock())
    cross_reference = importlib.import_module("ai_engine.pipeline.7_cross_reference")

    assert cross_reference._route_claim(
        "NOVEL", "AUTO_REJECT", {"human_review_approved": True}
    ) == ("PROCESSING", "STAGE_8_MUTATION_QUEUE")
