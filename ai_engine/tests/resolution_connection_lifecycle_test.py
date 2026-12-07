import importlib
from unittest.mock import patch


resolution = importlib.import_module("ai_engine.pipeline.5_resolution")


class FakeCursor:
    def __init__(self, row=None):
        self.row = row
        self.executed = []
        self.rowcount = 1

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False

    def execute(self, query, params=None):
        self.executed.append((query, params))

    def fetchone(self):
        return self.row


class FakeConnection:
    def __init__(self, row=None):
        self.cursor_obj = FakeCursor(row)
        self.closed = 0
        self.commits = 0
        self.rollbacks = 0

    def cursor(self):
        return self.cursor_obj

    def commit(self):
        self.commits += 1

    def rollback(self):
        self.rollbacks += 1

    def close(self):
        self.closed = 1


def test_claim_commits_and_closes_connection_before_external_processing(monkeypatch):
    row = (17, "subject", "predicate", "object")
    connection = FakeConnection(row)
    monkeypatch.setattr(resolution, "DATABASE_URL", "postgresql://test")
    monkeypatch.setattr(resolution.psycopg2, "connect", lambda _: connection)

    claimed = resolution._claim_resolution_item()

    assert claimed == row
    assert connection.commits == 1
    assert connection.closed == 1
    assert "STAGE_4_RESOLUTION_IN_PROGRESS" in connection.cursor_obj.executed[1][0]


def test_failed_claim_can_be_released_using_a_fresh_connection(monkeypatch):
    connection = FakeConnection()
    monkeypatch.setattr(resolution, "DATABASE_URL", "postgresql://test")
    with patch.object(resolution.psycopg2, "connect", return_value=connection) as connect:
        resolution._release_resolution_item(17)

    connect.assert_called_once_with("postgresql://test")
    assert "STAGE_4_RESOLUTION_IN_PROGRESS" in connection.cursor_obj.executed[0][0]
    assert "STAGE_4_RESOLUTION'" in connection.cursor_obj.executed[0][0]
    assert connection.commits == 1
    assert connection.closed == 1
