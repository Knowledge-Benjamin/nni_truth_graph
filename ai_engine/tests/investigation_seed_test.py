from ai_engine.orchestrator.triage import ensure_primary_target_lead


class FakeCursor:
    def __init__(self, rows):
        self.rows = iter(rows)
        self.executed = []

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False

    def execute(self, query, params):
        self.executed.append((query, params))

    def fetchone(self):
        return next(self.rows)


class FakeConnection:
    def __init__(self, rows):
        self.cursor_obj = FakeCursor(rows)
        self.commits = 0

    def cursor(self):
        return self.cursor_obj

    def commit(self):
        self.commits += 1


def test_ensure_primary_target_lead_inserts_target_with_supported_type():
    connection = FakeConnection([None, (42,)])

    inserted = ensure_primary_target_lead(
        investigation_id=20,
        target="Jose Chameleone",
        target_type="PERSON",
        pg_conn=connection,
    )

    assert inserted == "created"
    assert connection.commits == 1
    assert connection.cursor_obj.executed[0][1] == (20, "Jose Chameleone")
    assert connection.cursor_obj.executed[1][1] == (
        20,
        "Jose Chameleone",
        "PERSON",
        "Primary investigation target.",
    )


def test_ensure_primary_target_lead_uses_general_for_unsupported_type():
    connection = FakeConnection([None, None])

    inserted = ensure_primary_target_lead(
        investigation_id=20,
        target="A question",
        target_type="QUESTION",
        pg_conn=connection,
    )

    assert inserted is None
    assert connection.cursor_obj.executed[1][1][2] == "GENERAL"


def test_ensure_primary_target_lead_requeues_legacy_explored_target_without_urls():
    connection = FakeConnection([(42, "EXPLORED", 0, False)])

    action = ensure_primary_target_lead(
        investigation_id=20,
        target="Jose Chameleone",
        target_type="PERSON",
        pg_conn=connection,
    )

    assert action == "requeued"
    assert connection.cursor_obj.executed[1][1] == (42,)
