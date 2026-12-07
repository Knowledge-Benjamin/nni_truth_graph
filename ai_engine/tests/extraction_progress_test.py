import importlib.util
from pathlib import Path


MODULE_PATH = Path(__file__).resolve().parents[1] / "pipeline" / "4_extraction.py"
SPEC = importlib.util.spec_from_file_location("extraction_progress_module", MODULE_PATH)
MODULE = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(MODULE)


class FakeCursor:
    def __init__(self):
        self.rowcount = 0
        self.statements = []

    def __enter__(self):
        return self

    def __exit__(self, _exc_type, _exc_value, _traceback):
        return False

    def execute(self, statement):
        self.statements.append(statement)
        self.rowcount = 2


class FakeConnection:
    def __init__(self):
        self.fake_cursor = FakeCursor()
        self.committed = False

    def cursor(self):
        return self.fake_cursor

    def commit(self):
        self.committed = True


def test_stale_recovery_preserves_saved_chunk_progress():
    connection = FakeConnection()

    recovered = MODULE.recover_stale_article_states(connection)

    assert recovered == 2
    assert connection.committed is True
    assert len(connection.fake_cursor.statements) == 1
    assert "UPDATE raw_articles" in connection.fake_cursor.statements[0]
