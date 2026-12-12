import os

from ai_engine import main as main_module


def test_main_does_not_start_workers_without_an_active_investigation(monkeypatch):
    popen_calls = []
    monkeypatch.setattr(main_module, "run_migrations", lambda: None)
    monkeypatch.setattr(main_module.os, "environ", dict(os.environ, DATABASE_URL="postgresql://test"))
    monkeypatch.setattr(main_module, "_has_active_investigations", lambda _: False)
    monkeypatch.setattr(
        main_module.subprocess,
        "Popen",
        lambda *args, **kwargs: popen_calls.append((args, kwargs)),
    )
    def interrupt(_):
        raise KeyboardInterrupt()

    monkeypatch.setattr(main_module.time, "sleep", interrupt)

    main_module.main()

    assert popen_calls == []


def test_main_starts_single_worker_pair_for_active_investigation_then_stops_it(monkeypatch):
    class FakeProcess:
        args = ["process"]
        returncode = 0

        def __init__(self):
            self.stopped = False

        def poll(self):
            return -1 if self.stopped else None

        def terminate(self):
            self.stopped = True

        def wait(self):
            return -1 if self.stopped else 0

    processes = []
    active_states = iter([True, True, False])
    sleep_calls = []

    def fake_sleep(_):
        sleep_calls.append(True)
        if len(sleep_calls) == 4:
            raise KeyboardInterrupt()

    def fake_popen(args, **kwargs):
        process = FakeProcess()
        process.args = args
        processes.append(process)
        return process

    monkeypatch.setattr(main_module, "run_migrations", lambda: None)
    monkeypatch.setattr(main_module.os, "environ", dict(os.environ, DATABASE_URL="postgresql://test"))
    monkeypatch.setattr(
        main_module,
        "_has_active_investigations",
        lambda _: next(active_states),
    )
    monkeypatch.setattr(main_module.subprocess, "Popen", fake_popen)
    monkeypatch.setattr(main_module, "_stream_process", lambda *_: None)
    monkeypatch.setattr(main_module.time, "sleep", fake_sleep)

    main_module.main()

    assert len(processes) == 2
    assert processes[0].args[-2:] == ["-c", "1"]
    assert processes[1].args[-1] == "worker.py"
    assert all(process.stopped for process in processes)


def test_main_preserves_workers_during_transient_database_connection_error(monkeypatch):
    class FakeProcess:
        args = ["process"]
        returncode = 0

        def __init__(self):
            self.stopped = False

        def poll(self):
            return -1 if self.stopped else None

        def terminate(self):
            self.stopped = True

        def wait(self):
            return -1 if self.stopped else 0

    processes = []
    active_states = iter([
        True,
        main_module.psycopg2.OperationalError("server closed the connection unexpectedly"),
        True,
    ])
    worker_states_during_checks = []
    sleep_calls = []

    def fake_sleep(_):
        sleep_calls.append(True)
        if len(sleep_calls) == 4:
            raise KeyboardInterrupt()

    def fake_check(_):
        worker_states_during_checks.append(tuple(process.stopped for process in processes))
        result = next(active_states)
        if isinstance(result, Exception):
            raise result
        return result

    def fake_popen(args, **kwargs):
        process = FakeProcess()
        process.args = args
        processes.append(process)
        return process

    monkeypatch.setattr(main_module, "run_migrations", lambda: None)
    monkeypatch.setattr(main_module.os, "environ", dict(os.environ, DATABASE_URL="postgresql://test"))
    monkeypatch.setattr(main_module, "_has_active_investigations", fake_check)
    monkeypatch.setattr(main_module.subprocess, "Popen", fake_popen)
    monkeypatch.setattr(main_module, "_stream_process", lambda *_: None)
    monkeypatch.setattr(main_module.time, "sleep", fake_sleep)

    main_module.main()

    assert worker_states_during_checks[2] == (False, False)
    assert all(process.stopped for process in processes)
