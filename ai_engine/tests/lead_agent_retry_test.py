from unittest.mock import Mock

from ai_engine.orchestrator import lead_agent


class FakeCursor:
    def __init__(self, connection):
        self.connection = connection
        self.query = ""

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False

    def execute(self, query, params=None):
        self.query = query
        self.connection.executed.append((query, params))

    def fetchone(self):
        if "SELECT l.id, l.entity_name, l.lead_type" in self.query:
            return {
                "id": 563,
                "entity_name": "Jose Chameleone",
                "lead_type": "GENERAL",
                "priority": 100,
                "context": "",
                "search_attempts": self.connection.attempt_number - 1,
                "organization_id": 4,
                "project_id": 9,
            }
        if "INSERT INTO investigation_searches" in self.query:
            return (701,)
        if "UPDATE investigation_searches" in self.query:
            return (701,)
        return None


class FakeConnection:
    def __init__(self, attempt_number):
        self.attempt_number = attempt_number
        self.executed = []
        self.commits = 0

    def cursor(self, **kwargs):
        return FakeCursor(self)

    def commit(self):
        self.commits += 1

    def rollback(self):
        pass


def _configure_empty_search(monkeypatch):
    response = Mock()
    response.status_code = 200
    response.headers = {"Content-Type": "application/json"}
    response.json.return_value = {"results": []}
    monkeypatch.setattr(
        lead_agent.llm_pool,
        "chat_completions_create",
        lambda **_: lead_agent.LeadQueryPlan(
            queries=['"Jose Chameleone" "Jose Chameleone"'],
            rationale="Search the investigation target.",
        ),
    )
    monkeypatch.setattr(lead_agent, "request_searxng_rotating", lambda *_, **__: (response, "https://search.example"))
    monkeypatch.setattr(lead_agent.time, "sleep", lambda *_: None)


def _run_empty_search(monkeypatch, attempt_number):
    _configure_empty_search(monkeypatch)
    connection = FakeConnection(attempt_number)

    processed = lead_agent.run_lead_agent(
        investigation_id=20,
        investigation_target="Jose Chameleone",
        goal_type="PROFILING",
        searxng_url="https://search.example",
        pg_conn=connection,
        searxng_source_id=1,
    )

    return processed, connection


def test_zero_url_search_requeues_lead_with_backoff(monkeypatch):
    processed, connection = _run_empty_search(monkeypatch, attempt_number=1)

    assert processed is True
    completed_search = next(
        (query, params)
        for query, params in connection.executed
        if "UPDATE investigation_searches" in query
    )
    assert completed_search[1][:4] == ("COMPLETED", 0, 0, 0)
    retry_update = next(
        (query, params)
        for query, params in connection.executed
        if "SET status = 'PENDING'" in query
    )
    assert retry_update[1] == (30, "Search returned no attachable URLs", 563)


def test_zero_url_search_exhaustion_marks_lead_terminal(monkeypatch):
    processed, connection = _run_empty_search(monkeypatch, attempt_number=5)

    assert processed is True
    terminal_update = next(
        query
        for query, _ in connection.executed
        if "SET status = 'IRRELEVANT'" in query
    )
    assert "next_search_at = NULL" in terminal_update


def test_failed_search_is_recorded_in_the_evidence_ledger(monkeypatch):
    _configure_empty_search(monkeypatch)

    def fail_search(*_, **__):
        raise lead_agent.SearXNGUnavailable("offline")

    monkeypatch.setattr(lead_agent, "request_searxng_rotating", fail_search)
    connection = FakeConnection(attempt_number=1)

    processed = lead_agent.run_lead_agent(
        investigation_id=20,
        investigation_target="Jose Chameleone",
        goal_type="PROFILING",
        searxng_url="https://search.example",
        pg_conn=connection,
        searxng_source_id=1,
    )

    failed_search = next(
        params for query, params in connection.executed
        if "UPDATE investigation_searches" in query
    )
    assert processed is True
    assert failed_search[0] == "FAILED"
    assert "SearXNG unavailable: offline" in failed_search[4]
