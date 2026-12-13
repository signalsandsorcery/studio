"""
Tests for /v1/embed/text (semantic patch search query embeddings).

The endpoint is a thin adapter over an ONNX session + tokenizer, so the tests
guard the contract: auth required, inert-503 when unconfigured, input limits,
and the exact feed/response shape when a runtime is present (faked here — the
real-artifact parity check lives in sas-patch-service, which validates the same
tokenizer settings + session semantics against the torch reference).
"""
from unittest.mock import patch

import numpy as np
import pytest
from fastapi.testclient import TestClient

from app.auth import get_current_user_claims
from app.main import app
import app.routes.embed as embed_module


@pytest.fixture
def client():
    app.dependency_overrides[get_current_user_claims] = lambda: {
        "sub": "user_embed_test",
        "email": "embed@test.dev",
    }
    with TestClient(app) as c:
        yield c
    app.dependency_overrides.clear()


@pytest.fixture
def unauthed_client():
    with TestClient(app) as c:
        yield c


class FakeEncoding:
    def __init__(self, ids, attention_mask):
        self.ids = ids
        self.attention_mask = attention_mask


class FakeTokenizer:
    def encode_batch(self, texts):
        # fixed-length fake tokenization; content-independent
        return [FakeEncoding([0, 42, 2], [1, 1, 1]) for _ in texts]


class FakeSession:
    def __init__(self, dims=512):
        self.dims = dims
        self.last_feeds = None

    def run(self, _outputs, feeds):
        self.last_feeds = feeds
        batch = feeds["input_ids"].shape[0]
        out = np.zeros((batch, self.dims), dtype=np.float32)
        out[:, 0] = 1.0  # unit vectors
        return [out]


@pytest.fixture
def fake_runtime():
    session = FakeSession()
    with patch.object(embed_module, "get_embed_runtime", return_value=(session, FakeTokenizer())):
        yield session


class TestAuthAndConfig:
    def test_requires_auth(self, unauthed_client):
        r = unauthed_client.post("/v1/embed/text", json={"texts": ["warm bass"]})
        assert r.status_code in (401, 403)

    def test_503_when_unconfigured(self, client):
        # settings.embed_model_path is unset in the test env → inert endpoint
        embed_module._runtime = None
        r = client.post("/v1/embed/text", json={"texts": ["warm bass"]})
        assert r.status_code == 503
        assert "not configured" in r.json()["detail"]


class TestValidation:
    def test_empty_texts_rejected(self, client, fake_runtime):
        assert client.post("/v1/embed/text", json={"texts": []}).status_code == 422

    def test_too_many_texts_rejected(self, client, fake_runtime):
        r = client.post("/v1/embed/text", json={"texts": ["x"] * 17})
        assert r.status_code == 422

    def test_blank_text_rejected(self, client, fake_runtime):
        r = client.post("/v1/embed/text", json={"texts": ["   "]})
        assert r.status_code == 400

    def test_overlong_text_rejected(self, client, fake_runtime):
        r = client.post("/v1/embed/text", json={"texts": ["a" * 501]})
        assert r.status_code == 400
        assert "too long" in r.json()["detail"]


class TestEmbedding:
    def test_shape_and_model_id(self, client, fake_runtime):
        r = client.post("/v1/embed/text", json={"texts": ["warm bass", "icy pad"]})
        assert r.status_code == 200
        body = r.json()
        assert body["dims"] == 512
        assert len(body["vectors"]) == 2
        assert len(body["vectors"][0]) == 512
        assert body["model"]  # reported so the client can verify index-pack match

    def test_session_feeds_are_int64_ids_and_mask(self, client, fake_runtime):
        client.post("/v1/embed/text", json={"texts": ["warm bass"]})
        feeds = fake_runtime.last_feeds
        assert set(feeds.keys()) == {"input_ids", "attention_mask"}
        assert feeds["input_ids"].dtype == np.int64
        assert feeds["attention_mask"].dtype == np.int64
        assert feeds["input_ids"].shape == feeds["attention_mask"].shape
