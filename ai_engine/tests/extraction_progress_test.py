import importlib.util
from pathlib import Path


MODULE_PATH = Path(__file__).resolve().parents[1] / "pipeline" / "4_extraction.py"
SPEC = importlib.util.spec_from_file_location("extraction_progress_module", MODULE_PATH)
MODULE = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(MODULE)


class FakeCursor:
    def __init__(self):
        self.rowcount = 0
        self.statements = []

    def __enter__(self):
        return self

    def __exit__(self, _exc_type, _exc_value, _traceback):
        return False

    def execute(self, statement):
        self.statements.append(statement)
        self.rowcount = 2


class FakeConnection:
    def __init__(self):
        self.fake_cursor = FakeCursor()
        self.committed = False

    def cursor(self):
        return self.fake_cursor

    def commit(self):
        self.committed = True


def test_stale_recovery_preserves_saved_chunk_progress():
    connection = FakeConnection()

    recovered = MODULE.recover_stale_article_states(connection)

    assert recovered == 2
    assert connection.committed is True
    assert len(connection.fake_cursor.statements) == 1
    assert "UPDATE raw_articles" in connection.fake_cursor.statements[0]


def test_source_passage_requires_exact_source_text_match():
    passage = "A $40 processing fee."

    exact = MODULE.classify_source_passage(
        f"Applicants pay {passage}",
        passage,
    )
    punctuation_mismatch = MODULE.classify_source_passage(
        "Applicants pay a $40 processing fee",
        passage,
    )
    unmatched = MODULE.classify_source_passage(
        "Applicants pay an application fee.",
        passage,
    )

    assert exact == {
        "verbatim": True,
        "origin": "SOURCE_DOCUMENT",
        "start": 15,
        "end": 36,
    }
    assert punctuation_mismatch["verbatim"] is False
    assert punctuation_mismatch["origin"] == "UNMATCHED_MODEL_PASSAGE"
    assert unmatched["origin"] == "UNMATCHED_MODEL_PASSAGE"


def test_transcripts_and_visual_narratives_are_not_reported_as_verbatim_source():
    transcript = MODULE.classify_source_passage(
        "They asked me to pay the fee.",
        "pay the fee",
        is_transcribed_media=True,
    )
    translated_transcript = MODULE.classify_source_passage(
        "They asked me to pay the fee.",
        "pay the fee",
        is_transcribed_media=True,
        is_translated_transcript=True,
    )
    visual_narrative = MODULE.classify_source_passage(
        "Original transcript.",
        "A person hands over a document.",
        visual_narrative="A person hands over a document.",
    )

    assert transcript["verbatim"] is False
    assert transcript["origin"] == "CAPTURED_TRANSCRIPT"
    assert translated_transcript["verbatim"] is False
    assert translated_transcript["origin"] == "TRANSLATED_TRANSCRIPT"
    assert visual_narrative["verbatim"] is False
    assert visual_narrative["origin"] == "MODEL_GENERATED_VISUAL_NARRATIVE"


def test_extraction_rejects_empty_or_missing_claims_but_accepts_empty_claim_array():
    import pytest

    with pytest.raises(ValueError, match="claims array"):
        MODULE.parse_extraction_claims("{}")
    with pytest.raises(ValueError, match="claims array"):
        MODULE.parse_extraction_claims('{"result": "no claims key"}')

    assert MODULE.parse_extraction_claims('{"claims": []}') == []


def test_extraction_rejects_provider_fallback_without_text(monkeypatch):
    monkeypatch.setattr(MODULE.groq_pool, "extract_text_from_response", lambda _response: None)

    import pytest

    with pytest.raises(ValueError, match="Unable to extract text"):
        MODULE.parse_extraction_response({})


def test_extraction_parses_valid_claims():
    claims = MODULE.parse_extraction_claims(
        '{"claims": [{"subject": "Riverside Council", '
        '"claim_statement": "Riverside Council approved the 2024 budget.", '
        '"predicate": "APPROVED", "is_verifiable": true, '
        '"extraction_confidence": 0.9, "epistemic_domain": "EMPIRICAL"}]}'
    )

    assert len(claims) == 1
    assert claims[0].subject == "Riverside Council"
