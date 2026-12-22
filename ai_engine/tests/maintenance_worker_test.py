from ai_engine import maintenance_worker
from ai_engine.maintenance_worker import MaintenanceScheduler


def test_global_maintenance_jobs_run_on_independent_schedules():
    now = [0.0]
    calls = []
    scheduler = MaintenanceScheduler(
        lambda: calls.append("evolution"),
        lambda: calls.append("revalidation"),
        evolution_interval_seconds=20,
        revalidation_interval_seconds=100,
        graph_projection_runner=lambda: calls.append("projection"),
        graph_projection_interval_seconds=5,
        monotonic=lambda: now[0],
        sleep=lambda _: None,
    )

    scheduler.run_due()
    assert calls == ["projection", "evolution", "revalidation"]

    now[0] = 5
    scheduler.run_due()
    assert calls == ["projection", "evolution", "revalidation", "projection"]

    now[0] = 20
    scheduler.run_due()
    assert calls[-2:] == ["projection", "evolution"]

    now[0] = 100
    scheduler.run_due()
    assert calls[-3:] == ["projection", "evolution", "revalidation"]


def test_global_jobs_take_a_postgres_transaction_lock(monkeypatch):
    events = []

    class FakeCursor:
        def __enter__(self):
            return self

        def __exit__(self, exc_type, exc_value, traceback):
            return False

        def execute(self, query, params):
            events.append((query, params))

        def fetchone(self):
            return (True,)

    class FakeConnection:
        def cursor(self):
            return FakeCursor()

        def close(self):
            events.append("closed")

    monkeypatch.setattr(
        maintenance_worker.psycopg2,
        "connect",
        lambda database_url: FakeConnection(),
    )
    run = maintenance_worker._locked_runner(
        "postgresql://test",
        910010,
        lambda: events.append("ran"),
    )

    assert run() is True

    assert events == [
        ("SELECT pg_try_advisory_xact_lock(%s)", (910010,)),
        "ran",
        "closed",
    ]


def test_global_job_does_not_run_when_another_instance_holds_the_lock(monkeypatch):
    events = []

    class FakeCursor:
        def __enter__(self):
            return self

        def __exit__(self, exc_type, exc_value, traceback):
            return False

        def execute(self, query, params):
            events.append((query, params))

        def fetchone(self):
            return (False,)

    class FakeConnection:
        def cursor(self):
            return FakeCursor()

        def close(self):
            events.append("closed")

    monkeypatch.setattr(
        maintenance_worker.psycopg2,
        "connect",
        lambda database_url: FakeConnection(),
    )
    run = maintenance_worker._locked_runner(
        "postgresql://test",
        910010,
        lambda: events.append("ran"),
    )

    assert run() is False

    assert events == [
        ("SELECT pg_try_advisory_xact_lock(%s)", (910010,)),
        "closed",
    ]


def test_failed_long_interval_job_is_retried_without_waiting_a_full_day():
    now = [0.0]
    calls = []

    def run_revalidation():
        calls.append("revalidation")
        if len(calls) == 1:
            raise RuntimeError("temporary provider failure")

    scheduler = MaintenanceScheduler(
        lambda: None,
        run_revalidation,
        evolution_interval_seconds=20,
        revalidation_interval_seconds=86400,
        monotonic=lambda: now[0],
        sleep=lambda _: None,
    )

    scheduler.run_due()
    assert calls == ["revalidation"]

    now[0] = MaintenanceScheduler.FAILURE_RETRY_SECONDS - 1
    scheduler.run_due()
    assert calls == ["revalidation"]

    now[0] = MaintenanceScheduler.FAILURE_RETRY_SECONDS
    scheduler.run_due()
    assert calls == ["revalidation", "revalidation"]


def test_locked_job_is_retried_soon_if_another_instance_releases_its_lock():
    now = [0.0]
    calls = []

    def run_revalidation():
        calls.append("revalidation")
        return len(calls) > 1

    scheduler = MaintenanceScheduler(
        lambda: None,
        run_revalidation,
        evolution_interval_seconds=20,
        revalidation_interval_seconds=86400,
        monotonic=lambda: now[0],
        sleep=lambda _: None,
    )

    scheduler.run_due()
    assert calls == ["revalidation"]

    now[0] = MaintenanceScheduler.FAILURE_RETRY_SECONDS
    scheduler.run_due()
    assert calls == ["revalidation", "revalidation"]
