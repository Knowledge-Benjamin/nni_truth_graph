import pytest

from ai_engine.orchestrator.investigation_ledger import register_search


class FakeCursor:
    def __init__(self, row):
        self.row = row

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc_value, traceback):
        return False

    def execute(self, query, params):
        self.query = query
        self.params = params

    def fetchone(self):
        return self.row


class FakeConnection:
    def __init__(self, row):
        self.cursor_instance = FakeCursor(row)
        self.commits = 0

    def cursor(self):
        return self.cursor_instance

    def commit(self):
        self.commits += 1


@pytest.mark.parametrize("row", [(17,), {"id": 17}])
def test_register_search_reads_tuple_and_mapping_rows(row):
    connection = FakeConnection(row)

    search_id = register_search(connection, 3, 5, "query", "searxng")

    assert search_id == 17
    assert connection.commits == 1


def test_register_search_rejects_missing_returned_id():
    connection = FakeConnection({"id": None})

    with pytest.raises(RuntimeError, match="did not return an ID"):
        register_search(connection, 3, 5, "query", "searxng")
