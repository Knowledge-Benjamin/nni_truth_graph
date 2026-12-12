import importlib
import sys
from types import ModuleType, SimpleNamespace


video_scraper = importlib.import_module("ai_engine.pipeline.2a_video_scrape")


def test_groq_fallback_is_skipped_when_api_key_is_missing(monkeypatch):
    messages = []
    monkeypatch.setattr(video_scraper, "GROQ_API_KEY", None)
    monkeypatch.setattr(video_scraper, "print", messages.append)

    def unexpected_groq_client(**_kwargs):
        raise AssertionError("Groq client must not be constructed without an API key")

    monkeypatch.setitem(
        sys.modules,
        "groq",
        SimpleNamespace(Groq=unexpected_groq_client),
    )

    assert video_scraper._transcribe_audio_with_groq("video.mp4") is None
    assert "fallback disabled" in messages[0]


def test_groq_fallback_uses_whisper_only_when_configured(monkeypatch, tmp_path):
    audio_path = tmp_path / "video.mp4"
    audio_path.write_bytes(b"audio")
    client_options = {}
    request_options = {}

    class FakeGroq:
        def __init__(self, *, api_key):
            client_options["api_key"] = api_key
            self.audio = SimpleNamespace(
                transcriptions=SimpleNamespace(create=self._transcribe)
            )

        @staticmethod
        def _transcribe(**kwargs):
            request_options.update(kwargs)
            return SimpleNamespace(text="recognized words")

    groq_module = ModuleType("groq")
    groq_module.Groq = FakeGroq
    monkeypatch.setitem(sys.modules, "groq", groq_module)
    monkeypatch.setattr(video_scraper, "GROQ_API_KEY", "configured-test-key")

    result = video_scraper._transcribe_audio_with_groq(str(audio_path))

    assert result == "recognized words"
    assert client_options["api_key"] == "configured-test-key"
    assert request_options["model"] == "whisper-large-v3-turbo"
    assert request_options["file"] == ("video.mp4", b"audio")
