"""Runs global claim maintenance independently of investigation workers."""

import importlib
import time
from collections.abc import Callable

import psycopg2


def _locked_runner(
    database_url: str,
    lock_key: int,
    runner: Callable[[], object],
) -> Callable[[], bool]:
    def run() -> bool:
        connection = psycopg2.connect(database_url)
        try:
            with connection.cursor() as cursor:
                cursor.execute("SELECT pg_try_advisory_xact_lock(%s)", (lock_key,))
                row = cursor.fetchone()
            if row is None:
                raise RuntimeError("Maintenance lock query returned no result")
            if not row[0]:
                return False
            runner()
            return True
        finally:
            connection.close()

    return run


class MaintenanceScheduler:
    FAILURE_RETRY_SECONDS = 60

    def __init__(
        self,
        evolution_runner: Callable[[], object],
        revalidation_runner: Callable[[], object],
        evolution_interval_seconds: float,
        revalidation_interval_seconds: float,
        graph_projection_runner: Callable[[], object] | None = None,
        graph_projection_interval_seconds: float = 5,
        monotonic: Callable[[], float] = time.monotonic,
        sleep: Callable[[float], None] = time.sleep,
    ):
        if (
            evolution_interval_seconds <= 0
            or revalidation_interval_seconds <= 0
            or graph_projection_interval_seconds <= 0
        ):
            raise ValueError("Maintenance intervals must be positive")

        self._jobs = []
        if graph_projection_runner is not None:
            self._jobs.append((
                "Neo4j graph projection",
                graph_projection_runner,
                graph_projection_interval_seconds,
            ))
        self._jobs.extend([
            ("Stage 9 truth evolution", evolution_runner, evolution_interval_seconds),
            ("Stage 10 revalidation", revalidation_runner, revalidation_interval_seconds),
        ])
        self._monotonic = monotonic
        self._sleep = sleep
        self._next_run = [0.0 for _ in self._jobs]

    def run_due(self) -> None:
        for index, (name, runner, interval) in enumerate(self._jobs):
            if self._monotonic() < self._next_run[index]:
                continue
            retry_soon = False
            try:
                retry_soon = runner() is False
            except Exception as error:
                print(f"[Maintenance] {name} failed: {error}", flush=True)
                retry_soon = True
            delay = (
                min(interval, self.FAILURE_RETRY_SECONDS)
                if retry_soon else interval
            )
            self._next_run[index] = self._monotonic() + delay

    def run_forever(self) -> None:
        while True:
            self.run_due()
            wait_seconds = max(
                0.0,
                min(self._next_run) - self._monotonic(),
            )
            self._sleep(wait_seconds)


def main() -> None:
    mutation = importlib.import_module("ai_engine.pipeline.8_graph_mutation")
    evolution = importlib.import_module("ai_engine.pipeline.9_truth_evolution")
    revalidation = importlib.import_module("ai_engine.pipeline.10_revalidation")
    database_url = evolution.DATABASE_URL
    if not database_url:
        raise RuntimeError("DATABASE_URL is required for global maintenance jobs")
    scheduler = MaintenanceScheduler(
        evolution_runner=_locked_runner(
            database_url, 910010, evolution.run_evolution_engine
        ),
        revalidation_runner=_locked_runner(
            database_url, 1010010, revalidation.run_revalidation_daemon
        ),
        evolution_interval_seconds=evolution.SLEEP_INTERVAL,
        revalidation_interval_seconds=revalidation.RUN_INTERVAL_HOURS * 60 * 60,
        graph_projection_runner=_locked_runner(
            database_url, 810010, mutation.process_graph_projection_outbox
        ),
    )
    print("[Maintenance] Global Stage 9/10 scheduler started.", flush=True)
    scheduler.run_forever()


if __name__ == "__main__":
    main()
