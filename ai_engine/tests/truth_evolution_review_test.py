import importlib
from unittest.mock import Mock

import pytest
from neo4j import GraphDatabase


class FakeCursor:
    def __init__(self):
        self.executed = []

    def execute(self, query, params=None):
        self.executed.append((query, params))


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

    cypher = "\n".join(call.args[0] for call in graph_session.run.call_args_list)
    assert "CONTRADICTS" in cypher
    assert "DEBUNKS" not in cypher
    assert "epistemic_score" not in cypher
    assert "HUMAN_REVIEW" in pg_cursor.executed[0][0]
    assert "DISPUTED" in pg_cursor.executed[0][0]
    assert "is_current = false" in cypher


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
    assert params == (101, True, 101, "202")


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

    evolution.handle_evolves(
        graph_session,
        FakeCursor(),
        {"id": 101, "predicate": "HAS_STATUS"},
        "202",
        0.9,
    )

    edge_query = graph_session.run.call_args_list[1].args[0]
    assert "MATCH (old:Claim {id: $old_id})-[:HAS_SUBJECT]" in edge_query
    assert "r.claim_id = old.id" in edge_query
