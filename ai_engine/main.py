import os
import subprocess
import sys
import threading
import time


REPOSITORY_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if REPOSITORY_ROOT not in sys.path:
    sys.path.insert(0, REPOSITORY_ROOT)

from ai_engine.migrations import run_migrations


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


def main():
    print("=== Starting Truth Graph AI Engine ===")
    run_migrations()

    working_directory = os.path.dirname(os.path.abspath(__file__))
    processes = {}
    try:
        print("[1/2] Starting Celery background worker...")
        celery_process = subprocess.Popen(
            [
                sys.executable, "-m", "celery", "-A", "celery_app", "worker",
                "-l", "info", "--pool=threads", "-c", "2",
            ],
            cwd=working_directory,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        processes["Celery worker"] = celery_process
        _stream_process(celery_process, "Celery")

        time.sleep(5)
        if celery_process.poll() is not None:
            raise subprocess.CalledProcessError(celery_process.returncode, celery_process.args)

        print("[2/2] Starting Pipeline Orchestrator (worker.py)...")
        dispatcher_process = subprocess.Popen(
            [sys.executable, "worker.py"],
            cwd=working_directory,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        processes["Pipeline orchestrator"] = dispatcher_process
        _stream_process(dispatcher_process, "Orchestrator")

        while True:
            for label, process in processes.items():
                return_code = process.poll()
                if return_code is not None:
                    raise subprocess.CalledProcessError(return_code, process.args, label)
            time.sleep(1)
    except KeyboardInterrupt:
        print("\n[AI Engine] Received shutdown signal. Terminating processes...")
    finally:
        for process in processes.values():
            if process.poll() is None:
                process.terminate()
        for process in processes.values():
            process.wait()
        if processes:
            print("[AI Engine] Worker processes stopped.")


if __name__ == "__main__":
    main()
