import pytest

from ai_engine.core.inference_pool import InferenceEmbedPool


def test_embedding_request_requires_configured_api_key():
    pool = InferenceEmbedPool("https://embeddings.example", api_key="")

    with pytest.raises(RuntimeError, match="INFERENCE_API_KEY"):
        pool._make_request(["case evidence"])

    assert "Authorization" not in pool.session.headers
