import asyncio
import importlib.util
import sys
from pathlib import Path
from types import ModuleType
from unittest.mock import Mock

import pytest
from fastapi import HTTPException
from fastapi.security import HTTPAuthorizationCredentials


MODULE_PATH = Path(__file__).resolve().parents[1] / "main.py"
SPEC = importlib.util.spec_from_file_location("workbench_embedding_main", MODULE_PATH)
embedding_main = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = embedding_main
SPEC.loader.exec_module(embedding_main)


class StubVectors:
    def __init__(self, values):
        self.values = values

    def __len__(self):
        return len(self.values)

    def tolist(self):
        return self.values


class StubModel:
    def encode(self, texts):
        return StubVectors([[float(len(text))] * 3 for text in texts])


def test_embed_preserves_response_shape_and_uses_default_model_encode_arguments(monkeypatch):
    monkeypatch.setattr(embedding_main, "API_KEY", "test-key")
    monkeypatch.setattr(embedding_main, "SentenceTransformer", lambda *args, **kwargs: StubModel())

    async def request_embeddings():
        async with embedding_main.lifespan(embedding_main.app):
            return await embedding_main.embed_texts(
                embedding_main.EmbedRequest(texts=["first", "second"]),
                None,
            )

    response = asyncio.run(request_embeddings())

    assert response.embeddings == [[5.0, 5.0, 5.0], [6.0, 6.0, 6.0]]


def test_service_refuses_to_start_without_api_key(monkeypatch):
    monkeypatch.setattr(embedding_main, "API_KEY", "")

    async def start_without_key():
        async with embedding_main.lifespan(embedding_main.app):
            pass

    with pytest.raises(RuntimeError, match="INFERENCE_API_KEY"):
        asyncio.run(start_without_key())


def test_embed_request_enforces_batch_limits():
    with pytest.raises(ValueError):
        embedding_main.EmbedRequest(texts=[])
    with pytest.raises(ValueError):
        embedding_main.EmbedRequest(texts=["text"] * (embedding_main.MAX_BATCH_SIZE + 1))


def test_api_authentication_requires_and_compares_configured_key(monkeypatch):
    monkeypatch.setattr(embedding_main, "API_KEY", "test-key")
    credentials = HTTPAuthorizationCredentials(scheme="Bearer", credentials="test-key")

    assert embedding_main.verify_api_key(credentials) is credentials

    with pytest.raises(HTTPException) as error:
        embedding_main.verify_api_key(
            HTTPAuthorizationCredentials(scheme="Bearer", credentials="wrong-key")
        )
    assert error.value.status_code == 401


def test_embed_returns_service_unavailable_when_model_is_not_loaded(monkeypatch):
    monkeypatch.setattr(embedding_main, "model", None)
    monkeypatch.setattr(embedding_main, "API_KEY", "test-key")
    request = embedding_main.EmbedRequest(texts=["text"])

    with pytest.raises(HTTPException) as error:
        asyncio.run(embedding_main.embed_texts(request, None))

    assert error.value.status_code == 503


def test_run_server_starts_once_on_compatible_default_port(monkeypatch):
    uvicorn = ModuleType("uvicorn")
    uvicorn.run = Mock()
    monkeypatch.setitem(sys.modules, "uvicorn", uvicorn)
    monkeypatch.delenv("PORT", raising=False)

    embedding_main.run_server()

    uvicorn.run.assert_called_once_with(embedding_main.app, host="0.0.0.0", port=8000)
