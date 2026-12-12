from datetime import datetime, timezone
from unittest.mock import MagicMock, Mock

from ai_engine.orchestrator.terminator import check_termination, complete_investigation


class FakeCursor:
    def __init__(self, pending_leads=0, in_flight_count=0, findings=None):
        self.pending_leads = pending_leads
        self.in_flight_count = in_flight_count
        self.findings = findings or {
            "dry_harvests": 1,
            "last_harvest_novel_count": 0,
        }
        self.row = None
        self.executed = []

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc_value, traceback):
        return False

    def execute(self, query, params=None):
        self.executed.append((query, params))
        if "SELECT status, goal_type" in query:
            self.row = {
                "status": "ACTIVE",
                "goal_type": "PROFILING",
                "findings": self.findings,
                "max_leads": 500,
                "max_days": 14,
                "leads_explored": 1,
                "novel_discoveries": 0,
                "created_at": datetime.now(timezone.utc),
            }
        elif "FROM investigation_leads" in query:
            self.row = (self.pending_leads,)
        elif "SELECT COUNT(*)" in query:
            self.row = (self.in_flight_count,)

    def fetchone(self):
        return self.row


class FakeConnection:
    def __init__(self, cursor):
        self.fake_cursor = cursor
        self.commits = 0

    def cursor(self, **kwargs):
        return self.fake_cursor

    def commit(self):
        self.commits += 1


def test_dry_harvest_clock_waits_for_pending_leads_to_finish():
    cursor = FakeCursor(pending_leads=1)
    pg_conn = FakeConnection(cursor)

    should_stop, reason = check_termination(7, pg_conn)

    assert (should_stop, reason) == (False, "CONTINUE")
    update = next(
        params for query, params in cursor.executed
        if "UPDATE investigations SET findings" in query
    )
    assert update[0].adapted == {"dry_harvests": 1}


def test_goal_achieved_waits_for_pending_leads():
    cursor = FakeCursor(
        pending_leads=1,
        findings={"goal_achieved": True, "last_harvest_novel_count": 0},
    )
    pg_conn = FakeConnection(cursor)

    should_stop, reason = check_termination(7, pg_conn)

    assert (should_stop, reason) == (False, "CONTINUE")


def test_goal_achieved_terminates_after_pending_work_is_drained():
    cursor = FakeCursor(
        findings={"goal_achieved": True, "last_harvest_novel_count": 0},
    )
    pg_conn = FakeConnection(cursor)

    should_stop, reason = check_termination(7, pg_conn)

    assert (should_stop, reason) == (True, "GOAL_ACHIEVED")


def test_goal_achieved_waits_for_in_flight_pipeline_work():
    cursor = FakeCursor(
        in_flight_count=1,
        findings={"goal_achieved": True, "last_harvest_novel_count": 0},
    )
    pg_conn = FakeConnection(cursor)

    should_stop, reason = check_termination(7, pg_conn)

    assert (should_stop, reason) == (False, "CONTINUE")


def test_final_graph_snapshot_binds_predicate_and_target_as_parameters(monkeypatch):
    import ai_engine.orchestrator.report_compiler as report_compiler
    import ai_engine.orchestrator.terminator as terminator

    monkeypatch.setattr(
        report_compiler,
        "compile_final_report",
        lambda **kwargs: None,
    )
    monkeypatch.setattr(terminator, "decrement_investigation_credit", lambda *args: None)
    pg_cursor = FakeCursor()
    pg_cursor.execute = Mock(side_effect=[
        setattr(pg_cursor, "row", {
            "pred": "HAS_STATUS]->(malicious)",
            "tgt": "Example target",
        }),
        None,
    ])
    pg_conn = FakeConnection(pg_cursor)
    graph_session = Mock()
    graph_session.run.return_value = []
    graph_driver = MagicMock()
    graph_driver.session.return_value.__enter__.return_value = graph_session

    complete_investigation(7, "EXHAUSTION", pg_conn, neo4j_driver=graph_driver)

    query, params = graph_session.run.call_args.args
    assert "DISCOVERED_DURING" in query
    assert ":Investigation {id: $investigation_id}" in query
    assert "claim.predicate = $pred" in query
    assert "toLower(target.name) CONTAINS toLower($tgt)" in query
    assert "HAS_STATUS" not in query
    assert params == {
        "pred": "HAS_STATUS]->(malicious)",
        "tgt": "Example target",
        "investigation_id": 7,
    }
