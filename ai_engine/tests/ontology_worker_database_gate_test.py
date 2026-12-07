import pytest

from ai_engine.scripts import ontology_worker


class FakeCursor:
    def __init__(self, active_count):
        self.active_count = active_count
        self.query = None

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False

    def execute(self, query):
        self.query = query

    def fetchone(self):
        return (self.active_count,)


class FakeConnection:
    def __init__(self, active_count):
        self.cursor_obj = FakeCursor(active_count)
        self.closed = False

    def cursor(self):
        return self.cursor_obj

    def close(self):
        self.closed = True


def test_check_active_investigations_reads_and_closes_database(monkeypatch):
    connection = FakeConnection(active_count=1)
    monkeypatch.setattr(ontology_worker, "DATABASE_URL", "postgresql://test")
    monkeypatch.setattr(ontology_worker.psycopg2, "connect", lambda _: connection)

    assert ontology_worker.check_active_investigations() is True
    assert connection.cursor_obj.query == "SELECT COUNT(*) FROM investigations WHERE status = 'ACTIVE'"
    assert connection.closed is True


def test_check_active_investigations_requires_database_url(monkeypatch):
    monkeypatch.setattr(ontology_worker, "DATABASE_URL", None)
    monkeypatch.setattr(
        ontology_worker.psycopg2,
        "connect",
        lambda *_: pytest.fail("connect should not be called without DATABASE_URL"),
    )

    with pytest.raises(RuntimeError, match="DATABASE_URL is not configured"):
        ontology_worker.check_active_investigations()
