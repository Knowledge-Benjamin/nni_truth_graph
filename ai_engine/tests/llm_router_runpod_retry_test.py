import threading
from types import SimpleNamespace

from ai_engine.core import llm_router


class FakeNotFoundError(Exception):
    def __init__(self, message, response_text=""):
        super().__init__(message)
        self.response = SimpleNamespace(text=response_text)


class FakeRateLimitError(Exception):
    pass


class FakeCompletions:
    def __init__(self, outcomes):
        self.outcomes = list(outcomes)
        self.calls = 0

    def create(self, **kwargs):
        self.calls += 1
        outcome = self.outcomes.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        return outcome


class FakeRunpodClient:
    provider = "RUNPOD_VLLM"
    weight = 100
    p_config = {
        "model_light": "gemma-4",
        "model_heavy": "gemma-4",
        "model_vision": "gemma-4",
    }

    def __init__(self, completions):
        self.raw_client = SimpleNamespace(
            chat=SimpleNamespace(completions=completions)
        )
        self.disabled = False
        self.cooldown_until = 0.0
        self.successful_requests = 0
        self.runpod_not_found_retry_used = False

    def is_cooling_down(self):
        return llm_router.time.time() < self.cooldown_until

    def disable(self, reason):
        self.disabled = True


def test_runpod_retries_one_404_after_success_without_disabling(monkeypatch, capsys):
    now = [100.0]
    monkeypatch.setattr(llm_router, "NotFoundError", FakeNotFoundError)
    monkeypatch.setattr(llm_router.time, "time", lambda: now[0])
    monkeypatch.setattr(
        llm_router.time,
        "sleep",
        lambda seconds: now.__setitem__(0, now[0] + seconds),
    )
    monkeypatch.setattr(llm_router.random, "uniform", lambda _minimum, _maximum: 0)

    success = SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(content="ok"))]
    )
    completions = FakeCompletions(
        [
            success,
            FakeNotFoundError("Error code: 404", '{"detail":"Not Found"}'),
            success,
        ]
    )
    client = FakeRunpodClient(completions)
    router = llm_router.MultiProviderRouter.__new__(llm_router.MultiProviderRouter)
    router.clients_universal = [client]
    router._lock = threading.Lock()

    router.chat_completions_create(model="TIER_HEAVY")
    response = router.chat_completions_create(model="TIER_HEAVY")

    assert response is success
    assert completions.calls == 3
    assert client.successful_requests == 2
    assert client.disabled is False
    assert client.runpod_not_found_retry_used is False
    assert "response_body=" in capsys.readouterr().out


def test_runpod_rate_limit_does_not_permanently_disable_provider(monkeypatch):
    now = [100.0]
    monkeypatch.setattr(llm_router, "OpenAIRateLimitError", FakeRateLimitError)
    monkeypatch.setattr(llm_router.time, "time", lambda: now[0])

    success = SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(content="ok"))]
    )
    completions = FakeCompletions([FakeRateLimitError("HTTP 429"), success])
    client = FakeRunpodClient(completions)
    router = llm_router.MultiProviderRouter.__new__(llm_router.MultiProviderRouter)
    router.clients_universal = [client]
    router._lock = threading.Lock()

    try:
        router.chat_completions_create(model="TIER_HEAVY")
        raise AssertionError("rate-limited RunPod request should fail")
    except RuntimeError as error:
        assert "RunPod request failed" in str(error)

    assert client.disabled is False
    assert client.cooldown_until == 105.0
    now[0] = 106.0
    assert router.chat_completions_create(model="TIER_HEAVY") is success


def test_runpod_request_error_does_not_permanently_disable_provider(monkeypatch):
    now = [100.0]
    monkeypatch.setattr(llm_router.time, "time", lambda: now[0])
    client = FakeRunpodClient(
        FakeCompletions([ValueError("HTTP 400 bad request")])
    )
    router = llm_router.MultiProviderRouter.__new__(llm_router.MultiProviderRouter)
    router.clients_universal = [client]
    router._lock = threading.Lock()

    try:
        router.chat_completions_create(model="TIER_HEAVY")
        raise AssertionError("invalid request should fail")
    except RuntimeError as error:
        assert "HTTP 400 bad request" in str(error)

    assert client.disabled is False
    assert client.cooldown_until == 102.0
