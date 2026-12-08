import os
import sys

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from worker import PRESSURE_QUERIES, StageScheduler
import worker


def test_video_pressure_query_measures_the_queue_consumed_by_stage_two_a():
    query = PRESSURE_QUERIES["2a_video_scrape.py"]

    assert "status = 'PENDING_VIDEO'" in query
    assert "status = 'PENDING_SCRAPE'" not in query


def test_video_stage_dispatches_when_video_queue_has_work(monkeypatch):
    monkeypatch.setattr(worker, "ENABLE_AUTOMATED_PUBLIC_INGESTION", True)
    pressures = {
        "active_investigations": (0, 0),
        "2_scrape.py": (0, 0),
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

    assert "2a_video_scrape.py" in StageScheduler().tick(pressures)


def test_scheduler_accepts_legacy_scalar_queue_depths(monkeypatch):
    monkeypatch.setattr(worker, "ENABLE_AUTOMATED_PUBLIC_INGESTION", True)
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

    assert "9_truth_evolution.py" in StageScheduler().tick(pressures)


def test_public_feed_ingestion_is_not_dispatched_by_default(monkeypatch):
    monkeypatch.setattr(worker, "ENABLE_AUTOMATED_PUBLIC_INGESTION", False)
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
    assert "DISABLED: CASE-LED ONLY" in scheduler._actions["1_ingest.py"]


def test_only_case_linked_queue_items_are_processed_by_default(monkeypatch):
    monkeypatch.setattr(worker, "ENABLE_AUTOMATED_PUBLIC_INGESTION", False)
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

    assert "2_scrape.py" in dispatched
    assert "2a_video_scrape.py" not in dispatched
