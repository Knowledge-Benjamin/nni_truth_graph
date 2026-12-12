from types import SimpleNamespace

import pytest

from ai_engine import tasks


@pytest.fixture(autouse=True)
def no_untriaged_investigations_by_default(monkeypatch):
    monkeypatch.setattr(tasks, "_has_untriaged_investigations", lambda: False)


def test_video_pipeline_stage_invokes_video_entrypoint(monkeypatch):
    calls = []
    monkeypatch.setattr(tasks, "_has_active_investigations", lambda: True)
    monkeypatch.setattr(tasks, "_next_investigation_stage", lambda: "2a_video_scrape.py")
    module = SimpleNamespace(process_video=lambda: calls.append("processed"))
    monkeypatch.setattr(
        tasks, "importlib", SimpleNamespace(import_module=lambda _: module)
    )

    result = tasks.launch_pipeline_stage.run("2a_video_scrape.py")

    assert result == "Successfully executed 2a_video_scrape.py via process_video"
    assert calls == ["processed"]


def test_pipeline_stage_exception_is_raised_for_celery_failure(monkeypatch):
    failure = RuntimeError("stage failed")
    monkeypatch.setattr(tasks, "_has_active_investigations", lambda: True)
    monkeypatch.setattr(tasks, "_next_investigation_stage", lambda: "2_scrape.py")

    def fail():
        raise failure

    module = SimpleNamespace(process_scraping_queue=fail)
    monkeypatch.setattr(
        tasks, "importlib", SimpleNamespace(import_module=lambda _: module)
    )

    with pytest.raises(RuntimeError, match="stage failed"):
        tasks.launch_pipeline_stage.run("2_scrape.py")


def test_unknown_pipeline_stage_is_raised_for_celery_failure():
    with pytest.raises(ValueError, match="Unknown pipeline stage"):
        tasks.launch_pipeline_stage.run("unknown.py")


def test_missing_pipeline_entrypoint_is_raised_for_celery_failure(monkeypatch):
    monkeypatch.setattr(tasks, "_has_active_investigations", lambda: True)
    monkeypatch.setattr(tasks, "_next_investigation_stage", lambda: "2_scrape.py")
    monkeypatch.setattr(
        tasks, "importlib", SimpleNamespace(import_module=lambda _: SimpleNamespace())
    )

    with pytest.raises(AttributeError, match="process_scraping_queue"):
        tasks.launch_pipeline_stage.run("2_scrape.py")


def test_pipeline_stage_is_skipped_when_no_investigation_is_active(monkeypatch):
    calls = []
    monkeypatch.setattr(tasks, "_has_active_investigations", lambda: False)
    monkeypatch.setattr(
        tasks,
        "importlib",
        SimpleNamespace(import_module=lambda _: calls.append("imported")),
    )

    result = tasks.launch_pipeline_stage.run("2_scrape.py")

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

    result = tasks.launch_pipeline_stage.run("2_scrape.py")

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

    result = tasks.launch_pipeline_stage.run("3_classification.py")

    assert result == "Skipped 3_classification.py: waiting for 2_scrape.py"
    assert calls == []


@pytest.mark.parametrize("stage", ["1_ingest.py", "9_truth_evolution.py", "10_revalidation.py"])
def test_non_investigation_stages_are_always_disabled(stage):
    result = tasks.launch_pipeline_stage.run(stage)

    assert result == f"Skipped disabled non-investigation stage {stage}"


def test_tier_three_public_ingestion_is_disabled():
    assert tasks.run_tier3_ingestion.run() == "Skipped disabled public ingestion"
