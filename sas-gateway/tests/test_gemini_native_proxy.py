"""
Tests for the native Gemini passthrough endpoint at
    POST /v1/gemini/v1beta/models/{model}:generateContent

This is the endpoint the @google/genai SDK targets when configured with
`httpOptions.baseUrl: '<gateway>/v1/gemini'`. It accepts Gemini's native
request shape and returns Gemini's native response shape unchanged. Token
usage is tracked silently on 2xx responses via `usageMetadata`.
"""
import json
from unittest.mock import patch, MagicMock, AsyncMock

import httpx
import pytest

from app.models.user_token_usage import UserTokenUsage


# -----------------------------------------------------------------------------
# Fixtures and helpers
# -----------------------------------------------------------------------------


def _mock_upstream_response(body, status_code=200):
    """Build a mock httpx.Response-like object."""
    raw = json.dumps(body).encode("utf-8") if isinstance(body, dict) else body
    mock_resp = MagicMock()
    mock_resp.status_code = status_code
    mock_resp.content = raw
    mock_resp.json.return_value = body if isinstance(body, dict) else None
    if not isinstance(body, dict):
        mock_resp.json.side_effect = ValueError("not json")
    return mock_resp


def _wire_async_client_mock(mock_async_client_class, post_mock):
    """Wire `async with httpx.AsyncClient() as upstream: upstream.post(...)`."""
    upstream = MagicMock()
    upstream.post = post_mock
    mock_async_client_class.return_value.__aenter__ = AsyncMock(return_value=upstream)
    mock_async_client_class.return_value.__aexit__ = AsyncMock(return_value=None)


@pytest.fixture
def native_response_body():
    """Realistic Gemini-native generateContent response shape."""
    return {
        "candidates": [
            {
                "content": {
                    "role": "model",
                    "parts": [{"text": "Hello!"}],
                },
                "finishReason": "STOP",
                "index": 0,
            }
        ],
        "usageMetadata": {
            "promptTokenCount": 12,
            "candidatesTokenCount": 8,
            "totalTokenCount": 20,
        },
    }


@pytest.fixture
def native_tool_call_response_body():
    """Gemini-native response carrying a functionCall part (tool-use turn)."""
    return {
        "candidates": [
            {
                "content": {
                    "role": "model",
                    "parts": [
                        {
                            "functionCall": {
                                "name": "scene_get_tracks",
                                "args": {},
                            }
                        }
                    ],
                },
                "finishReason": "STOP",
                "index": 0,
            }
        ],
        "usageMetadata": {
            "promptTokenCount": 30,
            "candidatesTokenCount": 5,
            "totalTokenCount": 35,
        },
    }


# -----------------------------------------------------------------------------
# Tests
# -----------------------------------------------------------------------------


class TestGeminiNativeProxyForwarding:
    """Body-passthrough and URL construction."""

    @patch("app.auth.verify_clerk_token")
    @patch("app.routes.gemini_proxy.httpx.AsyncClient")
    def test_forwards_body_verbatim_to_google(
        self,
        mock_async_client,
        mock_verify,
        client,
        db,
        test_user,
        native_response_body,
    ):
        mock_verify.return_value = {
            "sub": test_user.clerk_user_id,
            "email": test_user.email,
        }
        post_mock = AsyncMock(return_value=_mock_upstream_response(native_response_body))
        _wire_async_client_mock(mock_async_client, post_mock)

        request_body = {
            "contents": [
                {"role": "user", "parts": [{"text": "Hi"}]}
            ],
            "tools": [
                {
                    "functionDeclarations": [
                        {
                            "name": "scene_get_tracks",
                            "description": "List tracks in the active scene",
                            "parameters": {"type": "object", "properties": {}},
                        }
                    ]
                }
            ],
            "systemInstruction": {"parts": [{"text": "You are an assistant."}]},
        }

        with patch("app.routes.gemini_proxy.settings") as mock_settings:
            mock_settings.gemini_api_key = "test-gemini-key"

            response = client.post(
                "/v1/gemini/v1beta/models/gemini-2.5-flash:generateContent",
                headers={"Authorization": "Bearer mock_token"},
                json=request_body,
            )

        assert response.status_code == 200
        assert response.json() == native_response_body

        # Body forwarded verbatim
        post_mock.assert_called_once()
        call = post_mock.call_args
        assert call.args[0] == (
            "https://generativelanguage.googleapis.com/v1beta/models/"
            "gemini-2.5-flash:generateContent"
        )
        assert call.kwargs["json"] == request_body
        # Central API key injected
        assert call.kwargs["headers"]["x-goog-api-key"] == "test-gemini-key"

    @patch("app.auth.verify_clerk_token")
    @patch("app.routes.gemini_proxy.httpx.AsyncClient")
    def test_passes_through_function_call_response(
        self,
        mock_async_client,
        mock_verify,
        client,
        db,
        test_user,
        native_tool_call_response_body,
    ):
        """Function-call parts in Gemini's response come back unchanged."""
        mock_verify.return_value = {
            "sub": test_user.clerk_user_id,
            "email": test_user.email,
        }
        post_mock = AsyncMock(
            return_value=_mock_upstream_response(native_tool_call_response_body)
        )
        _wire_async_client_mock(mock_async_client, post_mock)

        with patch("app.routes.gemini_proxy.settings") as mock_settings:
            mock_settings.gemini_api_key = "test-gemini-key"

            response = client.post(
                "/v1/gemini/v1beta/models/gemini-2.5-flash:generateContent",
                headers={"Authorization": "Bearer mock_token"},
                json={"contents": [{"role": "user", "parts": [{"text": "Show tracks"}]}]},
            )

        assert response.status_code == 200
        body = response.json()
        function_call = body["candidates"][0]["content"]["parts"][0]["functionCall"]
        assert function_call["name"] == "scene_get_tracks"
        assert function_call["args"] == {}


class TestGeminiNativeProxyTokenUsage:
    """Usage extraction from response.usageMetadata."""

    @patch("app.auth.verify_clerk_token")
    @patch("app.routes.gemini_proxy.httpx.AsyncClient")
    def test_records_token_usage_from_response(
        self,
        mock_async_client,
        mock_verify,
        client,
        db,
        test_user,
        native_response_body,
    ):
        mock_verify.return_value = {
            "sub": test_user.clerk_user_id,
            "email": test_user.email,
        }
        post_mock = AsyncMock(return_value=_mock_upstream_response(native_response_body))
        _wire_async_client_mock(mock_async_client, post_mock)

        with patch("app.routes.gemini_proxy.settings") as mock_settings:
            mock_settings.gemini_api_key = "test-gemini-key"

            response = client.post(
                "/v1/gemini/v1beta/models/gemini-2.5-flash:generateContent",
                headers={"Authorization": "Bearer mock_token"},
                json={"contents": [{"role": "user", "parts": [{"text": "Hi"}]}]},
            )

        assert response.status_code == 200

        # Monthly usage row should now reflect 12 + 8 = 20 tokens
        monthly = (
            db.query(UserTokenUsage)
            .filter(UserTokenUsage.user_id == test_user.id)
            .filter(UserTokenUsage.day == None)  # noqa: E711 — monthly row
            .first()
        )
        assert monthly is not None
        assert monthly.tokens_used == 20

    @patch("app.auth.verify_clerk_token")
    @patch("app.routes.gemini_proxy.httpx.AsyncClient")
    def test_skips_usage_tracking_when_metadata_missing(
        self,
        mock_async_client,
        mock_verify,
        client,
        db,
        test_user,
    ):
        """Response without usageMetadata still passes through cleanly."""
        mock_verify.return_value = {
            "sub": test_user.clerk_user_id,
            "email": test_user.email,
        }
        body_no_usage = {
            "candidates": [
                {
                    "content": {"role": "model", "parts": [{"text": "Hi"}]},
                    "finishReason": "STOP",
                    "index": 0,
                }
            ]
        }
        post_mock = AsyncMock(return_value=_mock_upstream_response(body_no_usage))
        _wire_async_client_mock(mock_async_client, post_mock)

        with patch("app.routes.gemini_proxy.settings") as mock_settings:
            mock_settings.gemini_api_key = "test-gemini-key"

            response = client.post(
                "/v1/gemini/v1beta/models/gemini-2.5-flash:generateContent",
                headers={"Authorization": "Bearer mock_token"},
                json={"contents": [{"role": "user", "parts": [{"text": "Hi"}]}]},
            )

        assert response.status_code == 200

        usage = (
            db.query(UserTokenUsage)
            .filter(UserTokenUsage.user_id == test_user.id)
            .first()
        )
        # No usage recorded — but the request still succeeded
        assert usage is None or usage.tokens_used == 0


class TestGeminiNativeProxyErrorHandling:
    """Error paths: missing key, upstream errors, timeouts, bad bodies."""

    @patch("app.auth.verify_clerk_token")
    def test_503_when_gemini_key_not_configured(
        self, mock_verify, client, db, test_user
    ):
        mock_verify.return_value = {
            "sub": test_user.clerk_user_id,
            "email": test_user.email,
        }

        with patch("app.routes.gemini_proxy.settings") as mock_settings:
            mock_settings.gemini_api_key = None

            response = client.post(
                "/v1/gemini/v1beta/models/gemini-2.5-flash:generateContent",
                headers={"Authorization": "Bearer mock_token"},
                json={"contents": [{"role": "user", "parts": [{"text": "Hi"}]}]},
            )

        assert response.status_code == 503

    @patch("app.auth.verify_clerk_token")
    @patch("app.routes.gemini_proxy.httpx.AsyncClient")
    def test_502_on_upstream_request_error(
        self, mock_async_client, mock_verify, client, db, test_user
    ):
        mock_verify.return_value = {
            "sub": test_user.clerk_user_id,
            "email": test_user.email,
        }
        post_mock = AsyncMock(
            side_effect=httpx.RequestError("connection refused", request=None)
        )
        _wire_async_client_mock(mock_async_client, post_mock)

        with patch("app.routes.gemini_proxy.settings") as mock_settings:
            mock_settings.gemini_api_key = "test-gemini-key"

            response = client.post(
                "/v1/gemini/v1beta/models/gemini-2.5-flash:generateContent",
                headers={"Authorization": "Bearer mock_token"},
                json={"contents": [{"role": "user", "parts": [{"text": "Hi"}]}]},
            )

        assert response.status_code == 502

    @patch("app.auth.verify_clerk_token")
    @patch("app.routes.gemini_proxy.httpx.AsyncClient")
    def test_504_on_upstream_timeout(
        self, mock_async_client, mock_verify, client, db, test_user
    ):
        mock_verify.return_value = {
            "sub": test_user.clerk_user_id,
            "email": test_user.email,
        }
        post_mock = AsyncMock(side_effect=httpx.TimeoutException("upstream timed out"))
        _wire_async_client_mock(mock_async_client, post_mock)

        with patch("app.routes.gemini_proxy.settings") as mock_settings:
            mock_settings.gemini_api_key = "test-gemini-key"

            response = client.post(
                "/v1/gemini/v1beta/models/gemini-2.5-flash:generateContent",
                headers={"Authorization": "Bearer mock_token"},
                json={"contents": [{"role": "user", "parts": [{"text": "Hi"}]}]},
            )

        assert response.status_code == 504

    @patch("app.auth.verify_clerk_token")
    @patch("app.routes.gemini_proxy.httpx.AsyncClient")
    def test_passes_through_4xx_from_gemini(
        self,
        mock_async_client,
        mock_verify,
        client,
        db,
        test_user,
    ):
        """A 400 from Gemini comes back as 400 to the caller, body intact."""
        mock_verify.return_value = {
            "sub": test_user.clerk_user_id,
            "email": test_user.email,
        }
        gemini_400_body = {"error": {"code": 400, "message": "Invalid request"}}
        post_mock = AsyncMock(
            return_value=_mock_upstream_response(gemini_400_body, status_code=400)
        )
        _wire_async_client_mock(mock_async_client, post_mock)

        with patch("app.routes.gemini_proxy.settings") as mock_settings:
            mock_settings.gemini_api_key = "test-gemini-key"

            response = client.post(
                "/v1/gemini/v1beta/models/gemini-2.5-flash:generateContent",
                headers={"Authorization": "Bearer mock_token"},
                json={"contents": [{"role": "user", "parts": [{"text": "Hi"}]}]},
            )

        assert response.status_code == 400
        assert response.json() == gemini_400_body

    def test_requires_authorization_header(self, client, db):
        """Missing auth returns 401/403/422 — never 200 or 500."""
        response = client.post(
            "/v1/gemini/v1beta/models/gemini-2.5-flash:generateContent",
            json={"contents": [{"role": "user", "parts": [{"text": "Hi"}]}]},
        )
        assert response.status_code in (401, 403, 422), (
            f"Expected non-2xx/non-500 for missing auth, got {response.status_code}: "
            f"{response.text}"
        )


# -----------------------------------------------------------------------------
# Streaming endpoint tests (:streamGenerateContent)
# -----------------------------------------------------------------------------


def _make_streaming_upstream(chunks, status_code=200, content_type="text/event-stream"):
    """
    Build a mock upstream response for the streaming path. Behaves enough like
    httpx.Response that gemini_native_stream_proxy can consume it via
    aiter_raw / aread / aclose without crashing.
    """
    response = MagicMock()
    response.status_code = status_code
    headers = {"content-type": content_type}
    # Headers.get() is what the route uses; emulate the dict interface.
    response.headers = headers

    async def _aiter_raw():
        for c in chunks:
            yield c

    response.aiter_raw = _aiter_raw
    response.aread = AsyncMock(return_value=b"".join(chunks))
    response.aclose = AsyncMock(return_value=None)
    return response


def _wire_streaming_async_client_mock(mock_async_client_class, send_mock):
    """
    Wire the AsyncClient(...).build_request(...) + .send(req, stream=True)
    interaction. Also wires .aclose() so the route's cleanup path runs.
    """
    instance = MagicMock()
    instance.build_request = MagicMock(return_value=MagicMock(name="upstream_request"))
    instance.send = send_mock
    instance.aclose = AsyncMock(return_value=None)
    mock_async_client_class.return_value = instance
    return instance


class TestGeminiNativeStreamProxyForwarding:
    """Body, query string, and bytes pass through unchanged."""

    @patch("app.auth.verify_clerk_token")
    @patch("app.routes.gemini_proxy.httpx.AsyncClient")
    def test_streams_sse_chunks_to_client(
        self,
        mock_async_client,
        mock_verify,
        client,
        db,
        test_user,
    ):
        mock_verify.return_value = {
            "sub": test_user.clerk_user_id,
            "email": test_user.email,
        }
        sse_chunks = [
            b'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"He"}]}}]}\n\n',
            b'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"llo"}]}}]}\n\n',
            b'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"!"}]}}],"usageMetadata":{"promptTokenCount":12,"candidatesTokenCount":8,"totalTokenCount":20}}\n\n',
        ]
        upstream = _make_streaming_upstream(sse_chunks)
        send_mock = AsyncMock(return_value=upstream)
        instance = _wire_streaming_async_client_mock(mock_async_client, send_mock)

        with patch("app.routes.gemini_proxy.settings") as mock_settings:
            mock_settings.gemini_api_key = "test-gemini-key"

            response = client.post(
                "/v1/gemini/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
                headers={"Authorization": "Bearer mock_token"},
                json={"contents": [{"role": "user", "parts": [{"text": "Hi"}]}]},
            )

        assert response.status_code == 200
        assert response.headers["content-type"].startswith("text/event-stream")
        assert response.content == b"".join(sse_chunks)

        # build_request used the streaming target URL; query string forwarded.
        instance.build_request.assert_called_once()
        call = instance.build_request.call_args
        assert call.args[0] == "POST"
        assert call.args[1] == (
            "https://generativelanguage.googleapis.com/v1beta/models/"
            "gemini-2.5-flash:streamGenerateContent"
        )
        assert call.kwargs["params"] == {"alt": "sse"}
        assert call.kwargs["headers"]["x-goog-api-key"] == "test-gemini-key"

        # send() was invoked with stream=True so the route can inspect status.
        send_mock.assert_called_once()
        _, send_kwargs = send_mock.call_args
        assert send_kwargs.get("stream") is True

    @patch("app.auth.verify_clerk_token")
    @patch("app.routes.gemini_proxy.httpx.AsyncClient")
    def test_records_token_usage_from_final_sse_event(
        self,
        mock_async_client,
        mock_verify,
        client,
        db,
        test_user,
    ):
        mock_verify.return_value = {
            "sub": test_user.clerk_user_id,
            "email": test_user.email,
        }
        sse_chunks = [
            b'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Hi"}]}}]}\n\n',
            b'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"!"}]}}],"usageMetadata":{"promptTokenCount":7,"candidatesTokenCount":3,"totalTokenCount":10}}\n\n',
        ]
        upstream = _make_streaming_upstream(sse_chunks)
        send_mock = AsyncMock(return_value=upstream)
        _wire_streaming_async_client_mock(mock_async_client, send_mock)

        with patch("app.routes.gemini_proxy.settings") as mock_settings:
            mock_settings.gemini_api_key = "test-gemini-key"

            response = client.post(
                "/v1/gemini/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
                headers={"Authorization": "Bearer mock_token"},
                json={"contents": [{"role": "user", "parts": [{"text": "Hi"}]}]},
            )

        # Drain the streaming body so the relay generator's `finally:` runs and
        # records usage. TestClient buffers the response, so just touching
        # `.content` is enough — included above for symmetry.
        assert response.status_code == 200
        _ = response.content

        monthly = (
            db.query(UserTokenUsage)
            .filter(UserTokenUsage.user_id == test_user.id)
            .filter(UserTokenUsage.day == None)  # noqa: E711 — monthly row
            .first()
        )
        assert monthly is not None
        assert monthly.tokens_used == 10

    @patch("app.auth.verify_clerk_token")
    @patch("app.routes.gemini_proxy.httpx.AsyncClient")
    def test_skips_usage_when_no_metadata_present(
        self,
        mock_async_client,
        mock_verify,
        client,
        db,
        test_user,
    ):
        """Stream that never carries usageMetadata records no usage but still 200s."""
        mock_verify.return_value = {
            "sub": test_user.clerk_user_id,
            "email": test_user.email,
        }
        chunks = [
            b'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Hi"}]}}]}\n\n',
            b'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"!"}]}}]}\n\n',
        ]
        upstream = _make_streaming_upstream(chunks)
        send_mock = AsyncMock(return_value=upstream)
        _wire_streaming_async_client_mock(mock_async_client, send_mock)

        with patch("app.routes.gemini_proxy.settings") as mock_settings:
            mock_settings.gemini_api_key = "test-gemini-key"

            response = client.post(
                "/v1/gemini/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
                headers={"Authorization": "Bearer mock_token"},
                json={"contents": [{"role": "user", "parts": [{"text": "Hi"}]}]},
            )

        assert response.status_code == 200
        _ = response.content
        usage = (
            db.query(UserTokenUsage)
            .filter(UserTokenUsage.user_id == test_user.id)
            .first()
        )
        assert usage is None or usage.tokens_used == 0


class TestGeminiNativeStreamProxyErrorHandling:
    """Upstream errors come back without ever switching to a streamed body."""

    @patch("app.auth.verify_clerk_token")
    def test_503_when_gemini_key_not_configured(
        self, mock_verify, client, db, test_user
    ):
        mock_verify.return_value = {
            "sub": test_user.clerk_user_id,
            "email": test_user.email,
        }

        with patch("app.routes.gemini_proxy.settings") as mock_settings:
            mock_settings.gemini_api_key = None

            response = client.post(
                "/v1/gemini/v1beta/models/gemini-2.5-flash:streamGenerateContent",
                headers={"Authorization": "Bearer mock_token"},
                json={"contents": [{"role": "user", "parts": [{"text": "Hi"}]}]},
            )

        assert response.status_code == 503

    @patch("app.auth.verify_clerk_token")
    @patch("app.routes.gemini_proxy.httpx.AsyncClient")
    def test_passes_through_4xx_from_gemini_without_streaming(
        self,
        mock_async_client,
        mock_verify,
        client,
        db,
        test_user,
    ):
        """Gemini 400 → 400 to caller, body intact, no chunked transfer."""
        mock_verify.return_value = {
            "sub": test_user.clerk_user_id,
            "email": test_user.email,
        }
        gemini_400_body = b'{"error":{"code":400,"message":"Invalid request"}}'
        upstream = _make_streaming_upstream(
            [gemini_400_body],
            status_code=400,
            content_type="application/json",
        )
        send_mock = AsyncMock(return_value=upstream)
        _wire_streaming_async_client_mock(mock_async_client, send_mock)

        with patch("app.routes.gemini_proxy.settings") as mock_settings:
            mock_settings.gemini_api_key = "test-gemini-key"

            response = client.post(
                "/v1/gemini/v1beta/models/gemini-2.5-flash:streamGenerateContent",
                headers={"Authorization": "Bearer mock_token"},
                json={"contents": [{"role": "user", "parts": [{"text": "Hi"}]}]},
            )

        assert response.status_code == 400
        assert response.content == gemini_400_body
        upstream.aread.assert_awaited()

    @patch("app.auth.verify_clerk_token")
    @patch("app.routes.gemini_proxy.httpx.AsyncClient")
    def test_504_on_upstream_timeout(
        self, mock_async_client, mock_verify, client, db, test_user
    ):
        mock_verify.return_value = {
            "sub": test_user.clerk_user_id,
            "email": test_user.email,
        }
        send_mock = AsyncMock(side_effect=httpx.TimeoutException("timed out"))
        _wire_streaming_async_client_mock(mock_async_client, send_mock)

        with patch("app.routes.gemini_proxy.settings") as mock_settings:
            mock_settings.gemini_api_key = "test-gemini-key"

            response = client.post(
                "/v1/gemini/v1beta/models/gemini-2.5-flash:streamGenerateContent",
                headers={"Authorization": "Bearer mock_token"},
                json={"contents": [{"role": "user", "parts": [{"text": "Hi"}]}]},
            )

        assert response.status_code == 504

    @patch("app.auth.verify_clerk_token")
    @patch("app.routes.gemini_proxy.httpx.AsyncClient")
    def test_502_on_upstream_request_error(
        self, mock_async_client, mock_verify, client, db, test_user
    ):
        mock_verify.return_value = {
            "sub": test_user.clerk_user_id,
            "email": test_user.email,
        }
        send_mock = AsyncMock(
            side_effect=httpx.RequestError("connection refused", request=None)
        )
        _wire_streaming_async_client_mock(mock_async_client, send_mock)

        with patch("app.routes.gemini_proxy.settings") as mock_settings:
            mock_settings.gemini_api_key = "test-gemini-key"

            response = client.post(
                "/v1/gemini/v1beta/models/gemini-2.5-flash:streamGenerateContent",
                headers={"Authorization": "Bearer mock_token"},
                json={"contents": [{"role": "user", "parts": [{"text": "Hi"}]}]},
            )

        assert response.status_code == 502

    def test_requires_authorization_header(self, client, db):
        response = client.post(
            "/v1/gemini/v1beta/models/gemini-2.5-flash:streamGenerateContent",
            json={"contents": [{"role": "user", "parts": [{"text": "Hi"}]}]},
        )
        assert response.status_code in (401, 403, 422), (
            f"Expected non-2xx/non-500 for missing auth, got {response.status_code}: "
            f"{response.text}"
        )
