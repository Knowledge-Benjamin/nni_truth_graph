import importlib
from unittest.mock import Mock

import pytest
from neo4j import GraphDatabase


class FakeCursor:
    def __init__(self):
        self.rowcount = 0
        self._row = None

    def execute(self, query, params=None):
        if "INSERT INTO sources" in query:
            self._row = (9,)
        elif "INSERT INTO raw_urls" in query:
            self.rowcount = 0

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
