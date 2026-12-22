import importlib
import json
from unittest.mock import ANY, Mock

from neo4j import GraphDatabase
import pytest


class FakeCursor:
    def __init__(self, events, projection_event):
        self.events = events
        self.projection_event = projection_event
        self.executed = []
        self.rowcount = 1

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc_value, traceback):
        return False

    def execute(self, query, params=None):
        self.executed.append((query, params))
        if query.lstrip().startswith("SELECT id, claim_id, payload"):
            self.events.append("select")
        elif "UPDATE extracted_claims" in query:
            self.events.append("claim_commit")
        elif "UPDATE graph_projection_outbox" in query:
            self.events.append("outbox_ack")

    def fetchone(self):
        return self.projection_event


class FakeConnection:
    def __init__(self, events, projection_event):
        self.events = events
        self.cursor_obj = FakeCursor(events, projection_event)
        self.commits = 0
        self.rollbacks = 0
        self.closed = False

    def cursor(self):
        return self.cursor_obj

    def commit(self):
        self.events.append("postgres_commit")
        self.commits += 1

    def rollback(self):
        self.rollbacks += 1

    def close(self):
        self.closed = True


def _graph_mutation_module(monkeypatch):
    monkeypatch.setattr(GraphDatabase, "driver", lambda *args, **kwargs: Mock())
    return importlib.import_module("ai_engine.pipeline.8_graph_mutation")


def test_projection_enqueue_and_claim_state_share_postgres_transaction(monkeypatch):
    graph_mutation = _graph_mutation_module(monkeypatch)
    cursor = FakeCursor([], None)
    claim = {"id": 41, "subject": "Claim subject"}

    graph_mutation._enqueue_graph_projection(cursor, claim)

    insert_query, insert_params = cursor.executed[0]
    update_query, update_params = cursor.executed[1]
    assert "INSERT INTO graph_projection_outbox" in insert_query
    assert json.loads(insert_params[1]) == claim
    assert "status = 'GRAPH_PENDING'" in update_query
    assert "pipeline_stage = 'STAGE_8_GRAPH_PENDING'" in update_query
    assert update_params == (41,)


def test_projection_is_applied_before_postgres_marks_claim_committed(monkeypatch):
    graph_mutation = _graph_mutation_module(monkeypatch)
    events = []
    connection = FakeConnection(events, (73, 41, {"id": 41}))

    class FakeGraphSession:
        def __enter__(self):
            return self

        def __exit__(self, exc_type, exc_value, traceback):
            return False

        def execute_write(self, callback, *args):
            events.append("neo4j_projection")
            return callback(Mock(), *args)

    graph_mutation.DATABASE_URL = "postgresql://test"
    graph_mutation.neo4j_driver = Mock(session=FakeGraphSession)
    monkeypatch.setattr(graph_mutation, "write_claim_to_graph", Mock())
    monkeypatch.setattr(
        graph_mutation.psycopg2,
        "connect",
        lambda _: connection,
    )

    assert graph_mutation.process_graph_projection_outbox() is True
    select_query = connection.cursor_obj.executed[0][0]
    assert "NOT EXISTS" in select_query
    assert "earlier.claim_id = graph_projection_outbox.claim_id" in select_query
    assert "earlier.payload->>'source_name'" in select_query
    assert events == [
        "select",
        "neo4j_projection",
        "claim_commit",
        "outbox_ack",
        "postgres_commit",
    ]
    graph_mutation.write_claim_to_graph.assert_called_once_with(
        ANY, {"id": 41}, 73
    )
    assert connection.closed


def test_failed_projection_rolls_back_completion_and_records_retry(monkeypatch):
    graph_mutation = _graph_mutation_module(monkeypatch)
    events = []
    connection = FakeConnection(events, (73, 41, {"id": 41}))
    record_failure = Mock()

    class FailedGraphSession:
        def __enter__(self):
            return self

        def __exit__(self, exc_type, exc_value, traceback):
            return False

        def execute_write(self, callback, *args):
            raise RuntimeError("Neo4j unavailable")

    graph_mutation.DATABASE_URL = "postgresql://test"
    graph_mutation.neo4j_driver = Mock(session=FailedGraphSession)
    monkeypatch.setattr(graph_mutation, "_record_graph_projection_failure", record_failure)
    monkeypatch.setattr(graph_mutation.psycopg2, "connect", lambda _: connection)

    with pytest.raises(RuntimeError, match="Neo4j unavailable"):
        graph_mutation.process_graph_projection_outbox()

    assert connection.commits == 0
    assert connection.rollbacks == 1
    assert "claim_commit" not in events
    assert record_failure.call_args.args[0] == 73
    assert str(record_failure.call_args.args[1]) == "Neo4j unavailable"
    assert connection.closed


def test_maintenance_graph_event_uses_outbox_without_claim_stage_transition(monkeypatch):
    graph_mutation = _graph_mutation_module(monkeypatch)
    events = []
    payload = {
        "event_type": "CLAIM_REVALIDATION",
        "claim_id": 41,
        "score": 0.72,
        "lifecycle": "STALE",
        "revalidated_at": "2025-01-01T00:00:00+00:00",
    }
    connection = FakeConnection(events, (74, 41, payload))
    graph_tx = Mock()
    graph_tx.run.return_value.single.return_value = {"id": "41"}

    class FakeGraphSession:
        def __enter__(self):
            return self

        def __exit__(self, exc_type, exc_value, traceback):
            return False

        def execute_write(self, callback, event_payload):
            events.append("neo4j_mutation")
            return callback(graph_tx, event_payload)

    graph_mutation.DATABASE_URL = "postgresql://test"
    graph_mutation.neo4j_driver = Mock(session=FakeGraphSession)
    monkeypatch.setattr(graph_mutation.psycopg2, "connect", lambda _: connection)

    assert graph_mutation.process_graph_projection_outbox() is True
    cypher = "\n".join(call.args[0] for call in graph_tx.run.call_args_list)
    assert "epistemic_score" in cypher
    assert "lifecycle" in cypher
    assert "UPDATE extracted_claims" not in "\n".join(
        query for query, _ in connection.cursor_obj.executed
    )
    assert "neo4j_mutation" in events
    assert "outbox_ack" in events
