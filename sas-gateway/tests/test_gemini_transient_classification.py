"""
Transient-vs-deterministic classification for Gemini proxy failures.

Because the client response detail is deliberately redacted (W5.2), a client
cannot tell "Gemini hiccuped, retry" from "this will fail every time" by
reading the body. The gateway therefore states it outright via the
`X-Upstream-Transient` header, and answers 503 (not 500) for retryable
upstream faults. These tests pin that contract down.
"""
import json

import httpx
import pytest
import requests
from unittest.mock import patch, MagicMock

from google.genai import errors as genai_errors

from app.routes.gemini_proxy import TRANSIENT_HEADER, is_transient_upstream


def _api_error(code: int, status: str = "UNAVAILABLE", message: str = "boom"):
    """Build a real google-genai APIError subclass carrying a structured code."""
    resp = requests.Response()
    resp.status_code = code
    resp._content = json.dumps(
        {"error": {"code": code, "status": status, "message": message}}
    ).encode()
    resp.headers["Content-Type"] = "application/json"
    cls = genai_errors.ServerError if code >= 500 else genai_errors.ClientError
    return cls(code, resp)


class TestIsTransientUpstream:
    """Unit tests for the classifier — structural signals only."""

    @pytest.mark.parametrize("code", [500, 502, 503, 504, 408])
    def test_upstream_5xx_and_timeout_codes_are_transient(self, code):
        assert is_transient_upstream(_api_error(code)) is True

    @pytest.mark.parametrize("code", [400, 401, 403, 404, 422])
    def test_client_errors_are_not_transient(self, code):
        assert is_transient_upstream(_api_error(code, status="INVALID_ARGUMENT")) is False

    def test_google_429_is_not_transient(self):
        """RESOURCE_EXHAUSTED keeps its user-facing 429 mapping, not a retry."""
        assert is_transient_upstream(_api_error(429, status="RESOURCE_EXHAUSTED")) is False

    def test_timeouts_and_transport_errors_are_transient(self):
        assert is_transient_upstream(httpx.TimeoutException("timed out")) is True
        assert is_transient_upstream(httpx.ConnectError("refused")) is True
        assert is_transient_upstream(TimeoutError()) is True

    def test_ordinary_exceptions_are_not_transient(self):
        assert is_transient_upstream(RuntimeError("bug in our own code")) is False
        assert is_transient_upstream(ValueError("bad parse")) is False

    def test_generate_in_message_is_not_read_as_rate(self):
        """Regression: substring matching read the 'rate' inside 'generate'."""
        assert is_transient_upstream(RuntimeError("generateContent failed")) is False


class TestTransientHeaderOnResponses:
    """Endpoint-level: every error response states its retryability."""

    def _post(self, client):
        return client.post(
            "/v1/gemini/chat/completions",
            headers={"Authorization": "Bearer mock_token"},
            json={
                "model": "gemini-2.0-flash",
                "messages": [{"role": "user", "content": "Hello"}],
            },
        )

    @patch("app.auth.verify_clerk_token")
    @patch("app.routes.gemini_proxy.get_gemini_client")
    def test_upstream_500_becomes_503_marked_transient(
        self, mock_get_client, mock_verify, client, db, test_user
    ):
        """The exact failure users hit: Google 500 must be retryable, not opaque."""
        mock_verify.return_value = {"sub": test_user.clerk_user_id, "email": test_user.email}
        mock_client = MagicMock()
        mock_get_client.return_value = mock_client
        mock_client.aio.models.generate_content = MagicMock(side_effect=_api_error(500))

        response = self._post(client)

        assert response.status_code == 503
        assert response.headers.get(TRANSIENT_HEADER) == "1"

    @patch("app.auth.verify_clerk_token")
    @patch("app.routes.gemini_proxy.get_gemini_client")
    def test_overloaded_503_marked_transient(
        self, mock_get_client, mock_verify, client, db, test_user
    ):
        mock_verify.return_value = {"sub": test_user.clerk_user_id, "email": test_user.email}
        mock_client = MagicMock()
        mock_get_client.return_value = mock_client
        mock_client.aio.models.generate_content = MagicMock(side_effect=_api_error(503))

        response = self._post(client)

        assert response.status_code == 503
        assert response.headers.get(TRANSIENT_HEADER) == "1"

    @patch("app.auth.verify_clerk_token")
    @patch("app.routes.gemini_proxy.get_gemini_client")
    def test_our_own_bug_stays_500_and_not_transient(
        self, mock_get_client, mock_verify, client, db, test_user
    ):
        """A deterministic server-side bug must NOT invite three more attempts."""
        mock_verify.return_value = {"sub": test_user.clerk_user_id, "email": test_user.email}
        mock_client = MagicMock()
        mock_get_client.return_value = mock_client
        mock_client.aio.models.generate_content = MagicMock(
            side_effect=RuntimeError("INTERNAL_DETAIL /var/secret/path")
        )

        response = self._post(client)

        assert response.status_code == 500
        assert response.headers.get(TRANSIENT_HEADER) == "0"
        # W5.2 redaction still holds.
        assert "/var/secret/path" not in str(response.json().get("detail", ""))

    @patch("app.auth.verify_clerk_token")
    @patch("app.routes.gemini_proxy.get_gemini_client")
    def test_upstream_429_marked_non_transient(
        self, mock_get_client, mock_verify, client, db, test_user
    ):
        mock_verify.return_value = {"sub": test_user.clerk_user_id, "email": test_user.email}
        mock_client = MagicMock()
        mock_get_client.return_value = mock_client
        mock_client.aio.models.generate_content = MagicMock(
            side_effect=_api_error(429, status="RESOURCE_EXHAUSTED")
        )

        response = self._post(client)

        assert response.status_code == 429
        assert response.headers.get(TRANSIENT_HEADER) == "0"

    @patch("app.auth.verify_clerk_token")
    @patch("app.routes.gemini_proxy._gemini_client", None)
    def test_missing_api_key_503_is_not_transient(
        self, mock_verify, client, db, test_user
    ):
        """503 alone is ambiguous — a config error must not be retried."""
        mock_verify.return_value = {"sub": test_user.clerk_user_id, "email": test_user.email}

        response = self._post(client)

        assert response.status_code == 503
        assert response.headers.get(TRANSIENT_HEADER) == "0"
