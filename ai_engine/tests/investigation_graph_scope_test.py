import importlib

import pytest


resolution = importlib.import_module("ai_engine.pipeline.5_resolution")


class FakeResult:
    def data(self):
        return []


class FakeSession:
    def __init__(self, calls):
        self.calls = calls

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc_value, traceback):
        return False

    def run(self, query, **parameters):
        self.calls.append((query, parameters))
        return FakeResult()


class FakeDriver:
    def __init__(self):
        self.calls = []

    def session(self):
        return FakeSession(self.calls)


def test_resolution_cross_reference_only_reads_claims_from_its_investigation(monkeypatch):
    driver = FakeDriver()
    monkeypatch.setattr(resolution, "_get_neo4j_driver", lambda: driver)

    result = resolution.neo4j_cross_reference(
        "Northbridge",
        "HAS_PARTICIPANT",
        "Person A",
        [0.1, 0.2],
        investigation_id=23,
    )

    assert result["matched_claim_id"] is None
    assert len(driver.calls) == 2
    assert any("db.index.vector.queryNodes" in query for query, _ in driver.calls)
    for query, parameters in driver.calls:
        assert "DISCOVERED_DURING" in query
        assert parameters["investigation_id"] == 23
        assert parameters["predicate"] == "HAS_PARTICIPANT"


def test_resolution_cross_reference_requires_investigation_scope():
    with pytest.raises(ValueError, match="investigation_id is required"):
        resolution.neo4j_cross_reference(
            "Northbridge",
            "HAS_PARTICIPANT",
            "Person A",
            [0.1, 0.2],
            investigation_id=None,
        )
