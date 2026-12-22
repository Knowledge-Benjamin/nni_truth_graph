import ai_engine.core.entity_disambiguator as entity_module
from ai_engine.core.entity_disambiguator import EntityDisambiguator


class FakeResult:
    def __init__(self, record=None):
        self.record = record

    def data(self):
        return []

    def single(self):
        return self.record


class FakeSession:
    def __init__(self, calls, record):
        self.calls = calls
        self.record = record

    def __enter__(self):
        return self

    def __exit__(self, _exc_type, _exc_value, _traceback):
        return False

    def run(self, query, **parameters):
        self.calls.append((query, parameters))
        record = self.record if "db.index.vector.queryNodes" in query else None
        return FakeResult(record)


class FakeDriver:
    def __init__(self, record):
        self.calls = []
        self.record = record

    def session(self):
        return FakeSession(self.calls, self.record)


def test_neo4j_disambiguation_uses_index_query_and_cached_embedding(monkeypatch):
    monkeypatch.setattr(entity_module, "_NEO4J_AVAILABLE", True)
    embedding = [0.125] * 768
    embedding_calls = []
    driver = FakeDriver({"name": "Canonical Name", "score": 0.97})
    disambiguator = EntityDisambiguator(
        neo4j_driver=driver,
        embed_fn=lambda name: embedding_calls.append(name) or embedding,
    )

    assert disambiguator._signal_neo4j("An Alias") == "Canonical Name"
    assert disambiguator.embedding_for("An Alias") == embedding

    vector_query, parameters = next(
        call for call in driver.calls if "db.index.vector.queryNodes" in call[0]
    )
    assert "LIMIT 5000" not in vector_query
    assert parameters == {"embedding": embedding, "threshold": 0.92}
    assert embedding_calls == ["Alias"]


def test_wikidata_signal_returns_inline_canonical_label(monkeypatch):
    class FakeResponse:
        def raise_for_status(self):
            return None

        def json(self):
            return {
                "search": [
                    {
                        "label": "Riverside Council",
                        "description": "local government body",
                        "aliases": [],
                    }
                ]
            }

    monkeypatch.setattr(entity_module.requests, "get", lambda *_args, **_kwargs: FakeResponse())
    disambiguator = EntityDisambiguator()

    assert disambiguator._signal_wikidata("Riverside Council") == "Riverside Council"
