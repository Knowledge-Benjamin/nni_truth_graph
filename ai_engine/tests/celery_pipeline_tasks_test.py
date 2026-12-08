import sys
from types import SimpleNamespace

import pytest

from ai_engine import tasks


def test_video_pipeline_stage_invokes_video_entrypoint(monkeypatch):
    calls = []
    module = SimpleNamespace(process_video=lambda: calls.append("processed"))
    monkeypatch.setattr(
        tasks, "importlib", SimpleNamespace(import_module=lambda _: module)
    )

    result = tasks.launch_pipeline_stage.run("2a_video_scrape.py")

    assert result == "Successfully executed 2a_video_scrape.py via process_video"
    assert calls == ["processed"]


def test_pipeline_stage_exception_is_raised_for_celery_failure(monkeypatch):
    failure = RuntimeError("stage failed")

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
    monkeypatch.setattr(
        tasks, "importlib", SimpleNamespace(import_module=lambda _: SimpleNamespace())
    )

    with pytest.raises(AttributeError, match="process_scraping_queue"):
        tasks.launch_pipeline_stage.run("2_scrape.py")


def test_tier_three_ingestion_exception_is_raised_for_celery_failure(monkeypatch):
    module = SimpleNamespace(
        fetch_openalex_abstracts=lambda **_: (_ for _ in ()).throw(
            RuntimeError("OpenAlex failed")
        ),
        fetch_gdelt_events=lambda **_: None,
    )
    monkeypatch.setitem(sys.modules, "scripts.seed_tier3_authorities", module)
    monkeypatch.setattr(tasks.time, "sleep", lambda _: None)

    with pytest.raises(RuntimeError, match="OpenAlex failed"):
        tasks.run_tier3_ingestion.run()
