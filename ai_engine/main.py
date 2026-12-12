import os
import subprocess
import sys
import threading
import time
import psycopg2


REPOSITORY_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if REPOSITORY_ROOT not in sys.path:
    sys.path.insert(0, REPOSITORY_ROOT)

from ai_engine.migrations import run_migrations

SUPERVISOR_POLL_INTERVAL = 5


def _connect_database(database_url):
    return psycopg2.connect(
        database_url,
        connect_timeout=10,
        keepalives=1,
        keepalives_idle=30,
        keepalives_interval=10,
        keepalives_count=5,
    )


def _has_active_investigations(database_url):
    connection = _connect_database(database_url)
    try:
        with connection.cursor() as cursor:
            cursor.execute("SELECT EXISTS (SELECT 1 FROM investigations WHERE status = 'ACTIVE')")
            row = cursor.fetchone()
    finally:
        connection.close()
    if row is None:
        raise RuntimeError("Active investigation check returned no result")
    return bool(row[0])


def stream_output(process, label):
    try:
        for raw_line in iter(process.stdout.readline, b""):
            print(f"[{label}] {raw_line.decode('utf-8', errors='replace').rstrip()}", flush=True)
    except Exception as error:
        print(f"[{label}] Stream reader error: {error}", flush=True)


def stream_stderr(process, label):
    try:
        for raw_line in iter(process.stderr.readline, b""):
            print(f"[{label}|ERR] {raw_line.decode('utf-8', errors='replace').rstrip()}", flush=True)
    except Exception as error:
        print(f"[{label}] Stderr reader error: {error}", flush=True)


def _stream_process(process, label):
    threading.Thread(target=stream_output, args=(process, label), daemon=True).start()
    threading.Thread(target=stream_stderr, args=(process, label), daemon=True).start()


def _start_worker_processes(working_directory):
    processes = {}
    try:
        print("[AI Engine] Active investigation found. Starting sequential workers...")
        celery_process = subprocess.Popen(
            [
                sys.executable, "-m", "celery", "-A", "celery_app", "worker",
                "-l", "info", "--pool=threads", "-c", "1",
            ],
            cwd=working_directory,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        processes["Celery worker"] = celery_process
        _stream_process(celery_process, "Celery")

        time.sleep(SUPERVISOR_POLL_INTERVAL)
        if celery_process.poll() is not None:
            raise subprocess.CalledProcessError(celery_process.returncode, celery_process.args)

        dispatcher_process = subprocess.Popen(
            [sys.executable, "worker.py"],
            cwd=working_directory,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        processes["Pipeline orchestrator"] = dispatcher_process
        _stream_process(dispatcher_process, "Orchestrator")
        return processes
    except BaseException:
        if processes:
            _stop_worker_processes(processes)
        raise


def _stop_worker_processes(processes):
    for process in reversed(list(processes.values())):
        if process.poll() is None:
            process.terminate()
    for process in reversed(list(processes.values())):
        process.wait()
    processes.clear()
    print("[AI Engine] Worker processes stopped.")


def main():
    print("=== Starting Truth Workbench AI Engine ===")
    run_migrations()

    working_directory = os.path.dirname(os.path.abspath(__file__))
    database_url = os.getenv("DATABASE_URL")
    if not database_url:
        raise RuntimeError("DATABASE_URL is required to supervise investigation workers")
    processes = {}
    try:
        while True:
            try:
                active_investigations = _has_active_investigations(database_url)
            except psycopg2.OperationalError as error:
                print(
                    "[AI Engine] Database connection failed while checking active investigations; "
                    f"preserving worker state and retrying in {SUPERVISOR_POLL_INTERVAL}s: {error}"
                )
                active_investigations = None

            if active_investigations is not None:
                if active_investigations and not processes:
                    processes = _start_worker_processes(working_directory)
                elif not active_investigations and processes:
                    _stop_worker_processes(processes)

            for label, process in processes.items():
                return_code = process.poll()
                if return_code is not None:
                    raise subprocess.CalledProcessError(return_code, process.args, label)
            time.sleep(SUPERVISOR_POLL_INTERVAL)
    except KeyboardInterrupt:
        print("\n[AI Engine] Received shutdown signal.")
    finally:
        if processes:
            _stop_worker_processes(processes)


if __name__ == "__main__":
    main()
