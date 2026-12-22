from types import SimpleNamespace

import pytest

from ai_engine import tasks

_try_pipeline_lock = tasks._try_investigation_pipeline_lock


@pytest.fixture(autouse=True)
def no_untriaged_investigations_by_default(monkeypatch):
    monkeypatch.setattr(tasks, "_has_untriaged_investigations", lambda: False)
    monkeypatch.setattr(tasks, "_try_investigation_pipeline_lock", lambda: FakeLock())


class FakeLock:
    def __init__(self):
        self.closed = False

    def close(self):
        self.closed = True


def test_video_pipeline_stage_invokes_video_entrypoint(monkeypatch):
    calls = []
    monkeypatch.setattr(tasks, "_has_active_investigations", lambda: True)
    monkeypatch.setattr(tasks, "_next_investigation_stage", lambda: "2a_video_scrape.py")
    module = SimpleNamespace(process_video=lambda: calls.append("processed"))
    monkeypatch.setattr(
        tasks, "importlib", SimpleNamespace(import_module=lambda _: module)
    )

    result = tasks.launch_pipeline_stage("2a_video_scrape.py")

    assert result == "Successfully executed 2a_video_scrape.py via process_video"
    assert calls == ["processed"]


def test_pipeline_stage_exception_is_raised_to_process_supervisor(monkeypatch):
    failure = RuntimeError("stage failed")
    lock = FakeLock()
    monkeypatch.setattr(tasks, "_has_active_investigations", lambda: True)
    monkeypatch.setattr(tasks, "_next_investigation_stage", lambda: "2_scrape.py")
    monkeypatch.setattr(tasks, "_try_investigation_pipeline_lock", lambda: lock)

    def fail():
        raise failure

    module = SimpleNamespace(process_scraping_queue=fail)
    monkeypatch.setattr(
        tasks, "importlib", SimpleNamespace(import_module=lambda _: module)
    )

    with pytest.raises(RuntimeError, match="stage failed"):
        tasks.launch_pipeline_stage("2_scrape.py")
    assert lock.closed


def test_pipeline_stage_is_not_started_when_another_stage_holds_global_lock(monkeypatch):
    calls = []
    monkeypatch.setattr(tasks, "_has_active_investigations", lambda: True)
    monkeypatch.setattr(tasks, "_next_investigation_stage", lambda: "2_scrape.py")
    monkeypatch.setattr(tasks, "_try_investigation_pipeline_lock", lambda: None)
    monkeypatch.setattr(
        tasks,
        "importlib",
        SimpleNamespace(import_module=lambda _: calls.append("imported")),
    )

    result = tasks.launch_pipeline_stage("2_scrape.py")

    assert result == "Skipped 2_scrape.py: another investigation pipeline stage is running"
    assert calls == []


def test_pipeline_lock_uses_transaction_scoped_postgres_advisory_lock(monkeypatch):
    class FakeCursor:
        def __init__(self):
            self.query = None
            self.parameters = None

        def __enter__(self):
            return self

        def __exit__(self, _exc_type, _exc_value, _traceback):
            return False

        def execute(self, query, parameters):
            self.query = query
            self.parameters = parameters

        def fetchone(self):
            return (True,)

    class FakeConnection:
        autocommit = False

        def __init__(self):
            self.cursor_obj = FakeCursor()
            self.closed = False

        def cursor(self):
            return self.cursor_obj

        def close(self):
            self.closed = True

    connection = FakeConnection()
    monkeypatch.setenv("DATABASE_URL", "postgresql://test")
    monkeypatch.setattr(
        tasks, "_try_investigation_pipeline_lock", _try_pipeline_lock
    )
    monkeypatch.setattr(tasks, "_connect_database", lambda _: connection)

    acquired = tasks._try_investigation_pipeline_lock()

    assert acquired is connection
    assert not connection.autocommit
    assert connection.cursor_obj.query == "SELECT pg_try_advisory_xact_lock(%s)"
    assert connection.cursor_obj.parameters == (
        tasks.INVESTIGATION_PIPELINE_LOCK_KEY,
    )
    connection.close()


def test_unknown_pipeline_stage_is_rejected():
    with pytest.raises(ValueError, match="Unknown pipeline stage"):
        tasks.launch_pipeline_stage("unknown.py")


def test_missing_pipeline_entrypoint_is_rejected(monkeypatch):
    monkeypatch.setattr(tasks, "_has_active_investigations", lambda: True)
    monkeypatch.setattr(tasks, "_next_investigation_stage", lambda: "2_scrape.py")
    monkeypatch.setattr(
        tasks, "importlib", SimpleNamespace(import_module=lambda _: SimpleNamespace())
    )

    with pytest.raises(AttributeError, match="process_scraping_queue"):
        tasks.launch_pipeline_stage("2_scrape.py")


def test_pipeline_stage_is_skipped_when_no_investigation_is_active(monkeypatch):
    calls = []
    monkeypatch.setattr(tasks, "_has_active_investigations", lambda: False)
    monkeypatch.setattr(
        tasks,
        "importlib",
        SimpleNamespace(import_module=lambda _: calls.append("imported")),
    )

    result = tasks.launch_pipeline_stage("2_scrape.py")

    assert result == "Skipped 2_scrape.py: no active investigations"
    assert calls == []


def test_pipeline_stage_waits_for_triage_before_processing(monkeypatch):
    calls = []
    monkeypatch.setattr(tasks, "_has_active_investigations", lambda: True)
    monkeypatch.setattr(tasks, "_has_untriaged_investigations", lambda: True)
    monkeypatch.setattr(
        tasks,
        "_next_investigation_stage",
        lambda: (_ for _ in ()).throw(AssertionError("queue check must wait for triage")),
    )
    monkeypatch.setattr(
        tasks,
        "importlib",
        SimpleNamespace(import_module=lambda _: calls.append("imported")),
    )

    result = tasks.launch_pipeline_stage("2_scrape.py")

    assert result == "Skipped 2_scrape.py: waiting for investigation triage"
    assert calls == []


def test_stale_stage_task_cannot_skip_ahead_of_earlier_queues(monkeypatch):
    calls = []
    monkeypatch.setattr(tasks, "_has_active_investigations", lambda: True)
    monkeypatch.setattr(tasks, "_next_investigation_stage", lambda: "2_scrape.py")
    monkeypatch.setattr(
        tasks,
        "importlib",
        SimpleNamespace(import_module=lambda _: calls.append("imported")),
    )

    result = tasks.launch_pipeline_stage("3_classification.py")

    assert result == "Skipped 3_classification.py: waiting for 2_scrape.py"
    assert calls == []


@pytest.mark.parametrize("stage", ["1_ingest.py", "9_truth_evolution.py", "10_revalidation.py"])
def test_non_investigation_stages_do_not_run_in_case_queue(stage):
    result = tasks.launch_pipeline_stage(stage)

    if stage in {"9_truth_evolution.py", "10_revalidation.py"}:
        assert result == f"Skipped {stage}: handled by global maintenance worker"
    else:
        assert result == f"Skipped disabled non-investigation stage {stage}"
