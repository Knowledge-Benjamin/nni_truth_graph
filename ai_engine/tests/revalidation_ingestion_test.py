import importlib
import json
from datetime import datetime, timedelta, timezone
from unittest.mock import Mock

import pytest
from neo4j import GraphDatabase


class FakeCursor:
    def __init__(self, queue_new_url=False, claim_scope=(None, None)):
        self.rowcount = 0
        self._row = None
        self.queries = []
        self.parameters = []
        self.queue_new_url = queue_new_url
        self.claim_scope = claim_scope

    def execute(self, query, params=None):
        self.queries.append(query)
        self.parameters.append(params)
        if "INSERT INTO sources" in query:
            self._row = (9,)
        elif "SELECT ru.organization_id, ru.project_id" in query:
            self._row = self.claim_scope
        elif "INSERT INTO raw_urls" in query:
            self.rowcount = 1 if self.queue_new_url else 0
        elif "UPDATE raw_urls" in query:
            self.rowcount = 1

    def fetchone(self):
        return self._row


def test_revalidation_reports_duplicate_url_as_not_newly_queued(monkeypatch):
    monkeypatch.setattr(GraphDatabase, "driver", lambda *args, **kwargs: Mock())
    revalidation = importlib.import_module("ai_engine.pipeline.10_revalidation")

    queued = revalidation.fire_new_ingestion(
        FakeCursor(),
        "https://evidence.example/notice",
        "Evidence source",
        42,
    )

    assert queued is False


def test_revalidation_rejects_urls_without_a_host(monkeypatch):
    monkeypatch.setattr(GraphDatabase, "driver", lambda *args, **kwargs: Mock())
    revalidation = importlib.import_module("ai_engine.pipeline.10_revalidation")

    with pytest.raises(ValueError, match="Invalid revalidation evidence URL"):
        revalidation.fire_new_ingestion(FakeCursor(), "/relative/path", "source", 42)


def test_revalidation_search_snippet_is_preserved_as_unverified_discovery_metadata(monkeypatch):
    monkeypatch.setattr(GraphDatabase, "driver", lambda *args, **kwargs: Mock())
    revalidation = importlib.import_module("ai_engine.pipeline.10_revalidation")
    cursor = FakeCursor(queue_new_url=True)
    snippet = "Search excerpt, not the captured article."

    revalidation.fire_new_ingestion(
        cursor,
        "https://evidence.example/notice",
        "Evidence source",
        42,
        snippet,
        "Regulator notice",
        "Evidence source",
        "Claim subject predicate object",
    )

    raw_url_insert = next(
        index for index, query in enumerate(cursor.queries)
        if "INSERT INTO raw_urls" in query
    )
    metadata = json.loads(cursor.parameters[raw_url_insert][2])
    assert metadata["discovery"]["type"] == "UNVERIFIED_SEARCH_ASSERTION"
    assert metadata["discovery"]["provider"] == "serper"
    assert metadata["discovery"]["snippet"] == snippet
    assert metadata["discovery"]["title"] == "Regulator notice"
    assert metadata["discovery"]["query"] == "Claim subject predicate object"
    assert "quote_context" not in metadata["discovery"]
    assert cursor.parameters[raw_url_insert][-2:] == (None, None)
    assert not hasattr(revalidation, "llm_assess_revalidation")


def test_revalidation_discovery_keeps_claim_project_scope(monkeypatch):
    monkeypatch.setattr(GraphDatabase, "driver", lambda *args, **kwargs: Mock())
    revalidation = importlib.import_module("ai_engine.pipeline.10_revalidation")
    cursor = FakeCursor(queue_new_url=True, claim_scope=(11, 29))

    assert revalidation.fire_new_ingestion(
        cursor,
        "https://evidence.example/private-case",
        "Evidence source",
        42,
    )

    raw_url_insert = next(
        index for index, query in enumerate(cursor.queries)
        if "INSERT INTO raw_urls" in query
    )
    assert cursor.parameters[raw_url_insert][-2:] == (11, 29)


def test_revalidation_appends_discovery_when_url_is_already_queued(monkeypatch):
    monkeypatch.setattr(GraphDatabase, "driver", lambda *args, **kwargs: Mock())
    revalidation = importlib.import_module("ai_engine.pipeline.10_revalidation")
    cursor = FakeCursor()
    snippet = "Unmodified search-result text."

    assert not revalidation.fire_new_ingestion(
        cursor,
        "https://evidence.example/notice",
        "Evidence source",
        42,
        snippet,
        "Regulator notice",
        "Evidence source",
        "Claim subject predicate object",
    )

    update_index = next(
        index for index, query in enumerate(cursor.queries)
        if "UPDATE raw_urls" in query
    )
    discovery = json.loads(cursor.parameters[update_index][0])
    assert discovery["type"] == "UNVERIFIED_SEARCH_ASSERTION"
    assert discovery["snippet"] == snippet
    assert discovery["url"] == "https://evidence.example/notice"
    assert cursor.parameters[update_index][1] == discovery["url"]


def test_revalidation_updates_postgres_and_queues_stale_graph_projection(monkeypatch):
    revalidation = importlib.import_module("ai_engine.pipeline.10_revalidation")

    class RevalidationCursor(FakeCursor):
        def __init__(self):
            super().__init__()
            self.rows = []

        def execute(self, query, params=None):
            super().execute(query, params)
            if "SELECT ec.extraction_confidence" in query:
                self._row = (0.9, 0.8, datetime.now(timezone.utc) - timedelta(days=100))
            elif "SELECT cc.discovered_at" in query:
                self.rows = []
            elif "SELECT COUNT(*)" in query:
                self._row = (0,)

        def fetchall(self):
            return self.rows

    cursor = RevalidationCursor()
    monkeypatch.setattr(revalidation, "serper_search", lambda _: [])
    monkeypatch.setattr(revalidation.time, "sleep", lambda _: None)
    monkeypatch.setattr(
        revalidation,
        "_scorer",
        Mock(
            calculate_evidence_routing_score=Mock(return_value=0.42),
            source_tier_for_reliability=Mock(return_value="HIGH"),
        ),
    )

    revalidation.revalidate_claim(
        cursor,
        42,
        "Subject",
        "HAS_STATUS",
        "Object",
        datetime.now(timezone.utc) - timedelta(days=100),
    )

    assert any("SET epistemic_score = %s" in query for query in cursor.queries)
    assert any("SET lifecycle = 'STALE'" in query for query in cursor.queries)
    event_query_index = next(
        index for index, query in enumerate(cursor.queries)
        if "INSERT INTO graph_projection_outbox" in query
    )
    event = json.loads(cursor.parameters[event_query_index][1])
    assert event["event_type"] == "CLAIM_REVALIDATION"
    assert event["claim_id"] == 42
    assert event["score"] == 0.42
    assert event["lifecycle"] == "STALE"


def test_revalidation_runner_surfaces_sweep_failure_to_maintenance_scheduler(monkeypatch):
    monkeypatch.setattr(GraphDatabase, "driver", lambda *args, **kwargs: Mock())
    revalidation = importlib.import_module("ai_engine.pipeline.10_revalidation")
    failure = RuntimeError("search provider unavailable")
    monkeypatch.setattr(
        revalidation,
        "revalidation_sweep",
        lambda: (_ for _ in ()).throw(failure),
    )

    with pytest.raises(RuntimeError, match="search provider unavailable"):
        revalidation.run_revalidation_daemon()


def test_revalidation_sweep_does_not_report_database_failure_as_empty(monkeypatch):
    monkeypatch.setattr(GraphDatabase, "driver", lambda *args, **kwargs: Mock())
    revalidation = importlib.import_module("ai_engine.pipeline.10_revalidation")
    monkeypatch.setattr(
        revalidation.psycopg2,
        "connect",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(
            RuntimeError("database unavailable")
        ),
    )

    with pytest.raises(RuntimeError, match="database unavailable"):
        revalidation.revalidation_sweep()
