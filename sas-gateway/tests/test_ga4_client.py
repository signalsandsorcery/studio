"""
Tests for app.services.ga4_client.

Verifies the fail-quiet contract (network errors must NOT raise), the
no-secret no-op behavior, and the payload shape sent to GA4.
"""
import pytest
from unittest.mock import AsyncMock, patch

import httpx

from app.services import ga4_client


@pytest.fixture(autouse=True)
def reset_ga4_state():
    """Reset module-level state between tests to keep them isolated."""
    ga4_client._warned_missing_secret = False
    ga4_client._client = None
    yield
    ga4_client._warned_missing_secret = False
    ga4_client._client = None


class TestSendEventDisabled:
    @pytest.mark.asyncio
    async def test_no_op_when_secret_missing(self, monkeypatch):
        monkeypatch.setattr("app.services.ga4_client.settings.ga4_mp_api_secret", None)

        with patch("httpx.AsyncClient.post", new_callable=AsyncMock) as mock_post:
            await ga4_client.send_event("client-1", "test_event", {"foo": "bar"})
            mock_post.assert_not_called()

    @pytest.mark.asyncio
    async def test_warns_only_once_when_disabled(self, monkeypatch, caplog):
        monkeypatch.setattr("app.services.ga4_client.settings.ga4_mp_api_secret", None)

        with caplog.at_level("WARNING", logger="app.services.ga4_client"):
            await ga4_client.send_event("c", "e1")
            await ga4_client.send_event("c", "e2")
            await ga4_client.send_event("c", "e3")

        warning_count = sum(1 for r in caplog.records if "GA4_MP_API_SECRET" in r.message)
        assert warning_count == 1


class TestSendEventEnabled:
    @pytest.mark.asyncio
    async def test_posts_correct_payload_shape(self, monkeypatch):
        monkeypatch.setattr("app.services.ga4_client.settings.ga4_mp_api_secret", "test-secret")
        monkeypatch.setattr("app.services.ga4_client.settings.ga4_measurement_id", "G-TEST123")

        mock_response = httpx.Response(204)
        with patch("httpx.AsyncClient.post", new_callable=AsyncMock, return_value=mock_response) as mock_post:
            await ga4_client.send_event(
                "client-funnel-abc",
                "signup_completed",
                {"plan": "free", "funnel_id": "abc"},
            )

            mock_post.assert_called_once()
            args, kwargs = mock_post.call_args
            url = args[0] if args else kwargs.get("url")
            assert "measurement_id=G-TEST123" in url
            assert "api_secret=test-secret" in url

            payload = kwargs["json"]
            assert payload["client_id"] == "client-funnel-abc"
            assert len(payload["events"]) == 1
            assert payload["events"][0]["name"] == "signup_completed"
            assert payload["events"][0]["params"]["plan"] == "free"
            assert payload["events"][0]["params"]["funnel_id"] == "abc"

    @pytest.mark.asyncio
    async def test_swallows_network_error(self, monkeypatch):
        monkeypatch.setattr("app.services.ga4_client.settings.ga4_mp_api_secret", "test-secret")

        with patch(
            "httpx.AsyncClient.post",
            new_callable=AsyncMock,
            side_effect=httpx.ConnectError("DNS lookup failed"),
        ):
            # Must NOT raise.
            await ga4_client.send_event("client-1", "test_event")

    @pytest.mark.asyncio
    async def test_swallows_unexpected_exception(self, monkeypatch):
        monkeypatch.setattr("app.services.ga4_client.settings.ga4_mp_api_secret", "test-secret")

        with patch(
            "httpx.AsyncClient.post",
            new_callable=AsyncMock,
            side_effect=RuntimeError("anything"),
        ):
            # Must NOT raise — fail-quiet contract is "ALL exceptions".
            await ga4_client.send_event("client-1", "test_event")

    @pytest.mark.asyncio
    async def test_logs_when_ga4_returns_4xx(self, monkeypatch, caplog):
        monkeypatch.setattr("app.services.ga4_client.settings.ga4_mp_api_secret", "test-secret")

        mock_response = httpx.Response(400, text="bad request")
        with patch("httpx.AsyncClient.post", new_callable=AsyncMock, return_value=mock_response):
            with caplog.at_level("WARNING", logger="app.services.ga4_client"):
                await ga4_client.send_event("client-1", "test_event")

            assert any("GA4 send returned 400" in r.message for r in caplog.records)


class TestUserActivationParams:
    """Server-side events must carry the params GA4 requires to register the
    client as an *active user* (session_id + engagement_time_msec). Without
    them the events appear in event counts but user counts stay at zero —
    exactly the failure mode the 2026-07 analytics audit found."""

    @pytest.mark.asyncio
    async def test_injects_session_and_engagement_params(self, monkeypatch):
        monkeypatch.setattr("app.services.ga4_client.settings.ga4_mp_api_secret", "test-secret")
        monkeypatch.setattr("app.services.ga4_client.settings.ga4_measurement_id", "G-TEST123")

        mock_response = httpx.Response(204)
        with patch("httpx.AsyncClient.post", new_callable=AsyncMock, return_value=mock_response) as mock_post:
            await ga4_client.send_event("client-1", "signup_completed", {"plan": "free"})

            params = mock_post.call_args.kwargs["json"]["events"][0]["params"]
            assert params["engagement_time_msec"] == 100
            # Day-granular session id: same client coalesces into one session
            # per day instead of one session per event.
            assert params["session_id"].isdigit()
            # Caller-supplied params survive the merge.
            assert params["plan"] == "free"

    @pytest.mark.asyncio
    async def test_caller_params_override_injected_defaults(self, monkeypatch):
        monkeypatch.setattr("app.services.ga4_client.settings.ga4_mp_api_secret", "test-secret")
        monkeypatch.setattr("app.services.ga4_client.settings.ga4_measurement_id", "G-TEST123")

        mock_response = httpx.Response(204)
        with patch("httpx.AsyncClient.post", new_callable=AsyncMock, return_value=mock_response) as mock_post:
            await ga4_client.send_event(
                "client-1", "custom_event", {"engagement_time_msec": 5000}
            )

            params = mock_post.call_args.kwargs["json"]["events"][0]["params"]
            assert params["engagement_time_msec"] == 5000
