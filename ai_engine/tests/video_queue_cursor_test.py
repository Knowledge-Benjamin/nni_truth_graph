import importlib

import pytest


video_scraper = importlib.import_module("ai_engine.pipeline.2a_video_scrape")


class FakeCursor:
    def __init__(self, row=None, execute_error=None):
        self.row = row
        self.execute_error = execute_error
        self.is_open = False
        self.fetch_count = 0

    def __enter__(self):
        self.is_open = True
        return self

    def __exit__(self, *_args):
        self.is_open = False

    def execute(self, *_args):
        if self.execute_error:
            raise self.execute_error

    def fetchone(self):
        if not self.is_open:
            raise video_scraper.psycopg2.InterfaceError("cursor already closed")
        self.fetch_count += 1
        return self.row


class FakeConnection:
    def __init__(self, cursor):
        self._cursor = cursor
        self.closed = False
        self.autocommit = False

    def cursor(self):
        self._cursor.is_open = True
        return self._cursor

    def close(self):
        self.closed = True
        self._cursor.is_open = False


def test_video_queue_fetches_row_before_cursor_closes(monkeypatch):
    cursor = FakeCursor()
    connection = FakeConnection(cursor)
    messages = []
    monkeypatch.setattr(video_scraper.psycopg2, "connect", lambda *_args, **_kwargs: connection)
    monkeypatch.setattr(video_scraper, "DATABASE_URL", "postgresql://test")
    monkeypatch.setattr(video_scraper, "print", messages.append)

    video_scraper.process_video()

    assert cursor.fetch_count == 1
    assert connection.closed
    assert not cursor.is_open
    assert not any("DB Error" in message for message in messages)
    assert any("No video URLs in queue" in message for message in messages)


def test_video_queue_database_errors_are_reported_to_process_supervisor(monkeypatch):
    database_error = video_scraper.psycopg2.InterfaceError("database unavailable")
    connection = FakeConnection(FakeCursor(execute_error=database_error))
    monkeypatch.setattr(video_scraper.psycopg2, "connect", lambda *_args, **_kwargs: connection)
    monkeypatch.setattr(video_scraper, "DATABASE_URL", "postgresql://test")
    monkeypatch.setattr(video_scraper, "print", lambda *_args: None)

    with pytest.raises(video_scraper.psycopg2.InterfaceError, match="database unavailable"):
        video_scraper.process_video()

    assert connection.closed
