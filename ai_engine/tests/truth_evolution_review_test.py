import importlib
import json
from unittest.mock import Mock

import pytest
from neo4j import GraphDatabase


class FakeCursor:
    def __init__(self):
        self.executed = []
        self.row = None

    def execute(self, query, params=None):
        self.executed.append((query, params))

    def fetchone(self):
        return self.row


def test_contradictory_claims_are_disputed_not_auto_debunked(monkeypatch):
    monkeypatch.setattr(GraphDatabase, "driver", lambda *args, **kwargs: Mock())
    evolution = importlib.import_module("ai_engine.pipeline.9_truth_evolution")
    graph_session = Mock()
    pg_cursor = FakeCursor()
    claim = {
        "id": 101,
        "subject": "Example",
        "predicate": "HAS_STATUS",
        "epistemic_score": 0.99,
    }

    evolution.handle_contradicts(graph_session, pg_cursor, claim, "202")

    assert graph_session.run.call_count == 0
    assert "HUMAN_REVIEW" in pg_cursor.executed[0][0]
    assert "pipeline_stage = CASE" in pg_cursor.executed[0][0]
    assert "STAGE_HELD_FOR_REVIEW" in pg_cursor.executed[0][0]
    assert "DISPUTED" in pg_cursor.executed[0][0]
    event_query, event_parameters = pg_cursor.executed[1]
    assert "INSERT INTO graph_projection_outbox" in event_query
    event = json.loads(event_parameters[1])
    assert event["event_type"] == "CLAIM_CONTRADICTION"
    assert event["claim_id"] == 101
    assert event["old_claim_id"] == "202"


def test_approved_contradictory_claim_stays_graph_committed(monkeypatch):
    monkeypatch.setattr(GraphDatabase, "driver", lambda *args, **kwargs: Mock())
    evolution = importlib.import_module("ai_engine.pipeline.9_truth_evolution")
    pg_cursor = FakeCursor()

    evolution.handle_contradicts(
        Mock(),
        pg_cursor,
        {"id": 101, "subject": "Example", "predicate": "HAS_STATUS",
         "human_review_approved": True},
        "202",
    )

    query, params = pg_cursor.executed[0]
    assert "WHEN id = %s AND %s THEN status" in query
    assert "lifecycle = 'DISPUTED'" in query
    assert "pipeline_stage = CASE" in query
    assert params == (101, True, 101, True, 101, "202")


def test_human_approval_bypasses_second_red_team_hold(monkeypatch):
    monkeypatch.setattr(GraphDatabase, "driver", lambda *args, **kwargs: Mock())
    mutation = importlib.import_module("ai_engine.pipeline.8_graph_mutation")

    assert mutation._should_run_red_team(7, "A sufficiently long evidence quote", {}) is True
    assert mutation._should_run_red_team(
        7,
        "A sufficiently long evidence quote",
        {"human_review_approved": True},
    ) is False


def test_evolution_does_not_replace_claim_lifecycle_with_processing_state(monkeypatch):
    monkeypatch.setattr(GraphDatabase, "driver", lambda *args, **kwargs: Mock())
    evolution = importlib.import_module("ai_engine.pipeline.9_truth_evolution")
    events = []

    class FakeTransaction:
        def __enter__(self):
            return self

        def __exit__(self, exc_type, exc_value, traceback):
            if exc_type is None:
                events.append("neo4j_commit")

        def run(self, query, **params):
            return Mock(single=Mock(return_value={"id": params["claim_id"]}))

    class FakeSession:
        def begin_transaction(self):
            return FakeTransaction()

    class FakeConnection:
        def commit(self):
            events.append("postgres_commit")

        def rollback(self):
            events.append("postgres_rollback")

    pg_cursor = FakeCursor()
    evolution.process_evolution_claim(
        FakeSession(),
        FakeConnection(),
        pg_cursor,
        {"id": 101},
        "CORROBORATES",
        "202",
        0.9,
        None,
    )

    assert events == ["neo4j_commit", "postgres_commit"]
    query = pg_cursor.executed[-1][0]
    assert "evolution_processed_at" in query
    assert "lifecycle" not in query


def test_missing_graph_claim_is_not_acknowledged_in_postgres(monkeypatch):
    monkeypatch.setattr(GraphDatabase, "driver", lambda *args, **kwargs: Mock())
    evolution = importlib.import_module("ai_engine.pipeline.9_truth_evolution")
    events = []

    class FakeTransaction:
        def __enter__(self):
            return self

        def __exit__(self, exc_type, exc_value, traceback):
            return False

        def run(self, query, **params):
            return Mock(single=Mock(return_value=None))

    class FakeSession:
        def begin_transaction(self):
            return FakeTransaction()

    class FakeConnection:
        def commit(self):
            events.append("commit")

        def rollback(self):
            events.append("rollback")

    with pytest.raises(RuntimeError, match="missing from Neo4j"):
        evolution.process_evolution_claim(
            FakeSession(),
            FakeConnection(),
            FakeCursor(),
            {"id": 101},
            "CORROBORATES",
            "202",
            0.9,
            None,
        )

    assert events == ["rollback"]


def test_evolution_retires_only_the_matched_claim_predicate_edge(monkeypatch):
    monkeypatch.setattr(GraphDatabase, "driver", lambda *args, **kwargs: Mock())
    evolution = importlib.import_module("ai_engine.pipeline.9_truth_evolution")
    graph_session = Mock()
    cursor = FakeCursor()
    evolution.handle_evolves(
        graph_session, cursor, {"id": 101, "predicate": "HAS_STATUS"},
        "202", 0.9,
    )
    assert graph_session.run.call_count == 0
    event = json.loads(cursor.executed[1][1][1])
    assert event["event_type"] == "CLAIM_EVOLUTION"
    assert event["old_claim_id"] == "202"
    assert event["lifecycle"] == "SUPERSEDED"


def test_source_trust_update_projects_postgres_value_to_neo4j(monkeypatch):
    monkeypatch.setattr(GraphDatabase, "driver", lambda *args, **kwargs: Mock())
    evolution = importlib.import_module("ai_engine.pipeline.9_truth_evolution")
    cursor = FakeCursor()
    cursor.row = ("Example Source", 0.61)
    evolution.adjust_source_trust(cursor, 12, 0.01, 101)

    assert "RETURNING name, epistemic_trust_score" in cursor.executed[0][0]
    event = json.loads(cursor.executed[1][1][1])
    assert event == {
        "event_type": "SOURCE_TRUST",
        "claim_id": 101,
        "source_name": "Example Source",
        "trust": 0.61,
    }


def test_evolution_runner_surfaces_sweep_failure_to_maintenance_scheduler(monkeypatch):
    monkeypatch.setattr(GraphDatabase, "driver", lambda *args, **kwargs: Mock())
    evolution = importlib.import_module("ai_engine.pipeline.9_truth_evolution")
    failure = RuntimeError("database unavailable")
    monkeypatch.setattr(
        evolution,
        "evolution_sweep",
        lambda: (_ for _ in ()).throw(failure),
    )

    with pytest.raises(RuntimeError, match="database unavailable"):
        evolution.run_evolution_engine()


def test_evolution_sweep_does_not_report_database_failure_as_empty(monkeypatch):
    monkeypatch.setattr(GraphDatabase, "driver", lambda *args, **kwargs: Mock())
    evolution = importlib.import_module("ai_engine.pipeline.9_truth_evolution")
    monkeypatch.setattr(
        evolution.psycopg2,
        "connect",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(
            RuntimeError("database unavailable")
        ),
    )

    with pytest.raises(RuntimeError, match="database unavailable"):
        evolution.evolution_sweep()
