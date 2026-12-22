import os
import sys
from types import SimpleNamespace

import pytest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from worker import PRESSURE_QUERIES, StageScheduler
import worker


def test_video_pressure_query_measures_the_queue_consumed_by_stage_two_a():
    query = PRESSURE_QUERIES["2a_video_scrape.py"]

    assert "status = 'PENDING_VIDEO'" in query
    assert "status = 'PENDING_SCRAPE'" not in query
    assert "domain IN" not in query


def test_classification_pressure_includes_in_flight_articles():
    assert "PROCESSING_CLASSIFICATION" in PRESSURE_QUERIES["3_classification.py"]


def test_video_stage_dispatches_when_video_queue_has_work(monkeypatch):
    pressures = {
        "active_investigations": (1, 1),
        "2_scrape.py": (0, 0),
        "2a_video_scrape.py": (5, 5),
        "3_classification.py": (0, 0),
        "4_extraction.py": (0, 0),
        "5_resolution.py": (0, 0),
        "6_deduplication.py": (0, 0),
        "7_cross_reference.py": (0, 0),
        "8_graph_mutation.py": (0, 0),
        "9_truth_evolution.py": (0, 0),
        "10_revalidation.py": (0, 0),
    }

    assert "2a_video_scrape.py" in StageScheduler().tick(pressures)


def test_scheduler_accepts_legacy_scalar_queue_depths(monkeypatch):
    pressures = {
        "active_investigations": 0,
        "2_scrape.py": 0,
        "3_classification.py": 0,
        "4_extraction.py": 0,
        "5_resolution.py": 0,
        "6_deduplication.py": 0,
        "7_cross_reference.py": 0,
        "8_graph_mutation.py": 0,
        "9_truth_evolution.py": 3,
        "10_revalidation.py": 0,
    }

    assert StageScheduler().tick(pressures) == []


def test_public_feed_ingestion_is_not_dispatched_by_default(monkeypatch):
    pressures = {
        "active_investigations": (0, 0),
        "2_scrape.py": (0, 0),
        "2a_video_scrape.py": (0, 0),
        "3_classification.py": (0, 0),
        "4_extraction.py": (0, 0),
        "5_resolution.py": (0, 0),
        "6_deduplication.py": (0, 0),
        "7_cross_reference.py": (0, 0),
        "8_graph_mutation.py": (0, 0),
        "9_truth_evolution.py": (0, 0),
        "10_revalidation.py": (0, 0),
    }

    scheduler = StageScheduler()
    dispatched = scheduler.tick(pressures)

    assert "1_ingest.py" not in dispatched
    assert dispatched == []
    assert "no active investigation" in scheduler._actions["1_ingest.py"]
    assert "[GLOBAL: separate maintenance]" in scheduler._actions["9_truth_evolution.py"]
    assert "[GLOBAL: separate maintenance]" in scheduler._actions["10_revalidation.py"]


def test_orchestrator_waits_for_active_graph_projection_outbox():
    pressures = {
        "active_investigations": (1, 1),
        "untriaged_investigations": (0, 0),
        "graph_projection_pending": (1, 1),
        "2_scrape.py": (0, 0),
        "2a_video_scrape.py": (0, 0),
        "3_classification.py": (0, 0),
        "4_extraction.py": (0, 0),
        "5_resolution.py": (0, 0),
        "6_deduplication.py": (0, 0),
        "7_cross_reference.py": (0, 0),
        "8_graph_mutation.py": (0, 0),
        "9_truth_evolution.py": (0, 0),
        "10_revalidation.py": (0, 0),
    }

    scheduler = StageScheduler()

    assert scheduler.tick(pressures) == []
    assert "pipeline work" in scheduler._actions["orchestrator"]


def test_only_case_linked_queue_items_are_processed_by_default(monkeypatch):
    pressures = {
        "active_investigations": (0, 0),
        "2_scrape.py": (5, 3),
        "2a_video_scrape.py": (5, 0),
        "3_classification.py": (0, 0),
        "4_extraction.py": (0, 0),
        "5_resolution.py": (0, 0),
        "6_deduplication.py": (0, 0),
        "7_cross_reference.py": (0, 0),
        "8_graph_mutation.py": (0, 0),
        "9_truth_evolution.py": (0, 0),
        "10_revalidation.py": (0, 0),
    }

    dispatched = StageScheduler().tick(pressures)

    assert dispatched == []


def test_case_led_pipeline_dispatches_one_stage_in_forward_order(monkeypatch):
    pressures = {
        "active_investigations": (1, 1),
        "2_scrape.py": (120, 120),
        "2a_video_scrape.py": (20, 20),
        "3_classification.py": (30, 30),
        "4_extraction.py": (10, 10),
        "5_resolution.py": (0, 0),
        "6_deduplication.py": (0, 0),
        "7_cross_reference.py": (0, 0),
        "8_graph_mutation.py": (0, 0),
        "9_truth_evolution.py": (0, 0),
        "10_revalidation.py": (0, 0),
    }

    dispatched = StageScheduler().tick(pressures)

    assert dispatched == ["2_scrape.py"]


def test_untriaged_investigation_runs_triage_before_queued_pipeline_stages():
    pressures = {
        "active_investigations": (1, 1),
        "untriaged_investigations": (1, 0),
        "2_scrape.py": (5, 5),
        "2a_video_scrape.py": (0, 0),
        "3_classification.py": (0, 0),
        "4_extraction.py": (0, 0),
        "5_resolution.py": (0, 0),
        "6_deduplication.py": (0, 0),
        "7_cross_reference.py": (0, 0),
        "8_graph_mutation.py": (0, 0),
        "9_truth_evolution.py": (0, 0),
        "10_revalidation.py": (0, 0),
    }

    scheduler = StageScheduler()
    assert scheduler.tick(pressures) == ["orchestrator"]
    assert "triage required" in scheduler._actions["orchestrator"]
    assert "WAIT: investigation triage" in scheduler._actions["2_scrape.py"]


def test_unreadable_queue_state_fails_closed_instead_of_reporting_empty(monkeypatch):
    class FakeCursor:
        query = ""

        def execute(self, query):
            self.query = query
            if query == PRESSURE_QUERIES["untriaged_investigations"]:
                raise RuntimeError("triage state query failed")

        def fetchone(self):
            if self.query == PRESSURE_QUERIES["active_investigations"]:
                return (1,)
            return (0, 0)

        def close(self):
            pass

    class FakeConnection:
        autocommit = False

        def cursor(self):
            return FakeCursor()

        def close(self):
            pass

    monkeypatch.setattr(worker.psycopg2, "connect", lambda *_args, **_kwargs: FakeConnection())

    with pytest.raises(RuntimeError, match="Unable to read pipeline queue pressure"):
        worker.get_pressure_map()


def test_case_led_pipeline_finishes_video_scraping_before_classification(monkeypatch):
    pressures = {
        "active_investigations": (1, 1),
        "2_scrape.py": (0, 0),
        "2a_video_scrape.py": (4, 4),
        "3_classification.py": (12, 12),
        "4_extraction.py": (0, 0),
        "5_resolution.py": (0, 0),
        "6_deduplication.py": (0, 0),
        "7_cross_reference.py": (0, 0),
        "8_graph_mutation.py": (0, 0),
        "9_truth_evolution.py": (0, 0),
        "10_revalidation.py": (0, 0),
    }

    assert StageScheduler().tick(pressures) == ["2a_video_scrape.py"]


def test_case_led_pipeline_waits_for_current_stage_before_dispatching_next(monkeypatch):
    process = SimpleNamespace(poll=lambda: None)
    scheduler = StageScheduler()
    scheduler._active_tasks["2_scrape.py"] = [(process, worker.time.time())]
    pressures = {
        "active_investigations": (1, 1),
        "2_scrape.py": (5, 5),
        "2a_video_scrape.py": (5, 5),
        "3_classification.py": (5, 5),
        "4_extraction.py": (0, 0),
        "5_resolution.py": (0, 0),
        "6_deduplication.py": (0, 0),
        "7_cross_reference.py": (0, 0),
        "8_graph_mutation.py": (0, 0),
        "9_truth_evolution.py": (0, 0),
        "10_revalidation.py": (0, 0),
    }

    assert scheduler.tick(pressures) == []


def test_scheduler_terminates_stage_process_after_timeout(monkeypatch):
    class FakeProcess:
        def __init__(self):
            self.terminated = False

        def poll(self):
            return None if not self.terminated else -15

        def terminate(self):
            self.terminated = True

        def wait(self, timeout=None):
            return -15

    process = FakeProcess()
    scheduler = StageScheduler()
    active_task = (
        process,
        worker.time.time() - scheduler._TASK_TIMEOUT["2a_video_scrape.py"] - 1,
    )
    scheduler._active_tasks["2a_video_scrape.py"] = [active_task]

    scheduler._prune_completed_tasks()

    assert process.terminated
    assert scheduler._active_tasks["2a_video_scrape.py"] == []


def test_stage_process_runs_plain_task_runner_without_broker(monkeypatch):
    calls = []
    process = object()

    def fake_popen(args, cwd):
        calls.append((args, cwd))
        return process

    monkeypatch.setattr(worker.subprocess, "Popen", fake_popen)

    assert worker._launch_stage_process("2_scrape.py") is process
    args, cwd = calls[0]
    assert args[1].endswith(os.path.join("ai_engine", "tasks.py"))
    assert args[2] == "2_scrape.py"
    assert cwd.endswith("ai_engine")
