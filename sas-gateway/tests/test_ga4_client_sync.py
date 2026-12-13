"""ga4_client.send_event_sync / fire_and_forget_sync — the no-event-loop
path the arranger render worker uses (plain threads, no asyncio)."""
import httpx

from app.config import settings
from app.services import ga4_client


def test_send_event_sync_noop_without_secret(monkeypatch):
    monkeypatch.setattr(settings, "ga4_mp_api_secret", None)

    def boom(*args, **kwargs):
        raise AssertionError("must not POST when GA4 is unconfigured")

    monkeypatch.setattr(httpx, "post", boom)
    ga4_client.send_event_sync("cid", "arranger_push_sealed")
    ga4_client.fire_and_forget_sync("cid", "arranger_push_sealed")


def test_send_event_sync_posts_active_user_params(monkeypatch):
    monkeypatch.setattr(settings, "ga4_mp_api_secret", "s3cret")
    monkeypatch.setattr(settings, "ga4_measurement_id", "G-TEST")
    captured = {}

    class _Resp:
        status_code = 204

    def fake_post(url, json=None, timeout=None):
        captured["url"] = url
        captured["json"] = json
        return _Resp()

    monkeypatch.setattr(httpx, "post", fake_post)
    ga4_client.send_event_sync("client-1", "arranger_draft_rendered", {"brain": "llm"})

    assert "measurement_id=G-TEST" in captured["url"]
    assert "api_secret=s3cret" in captured["url"]
    assert captured["json"]["client_id"] == "client-1"
    event = captured["json"]["events"][0]
    assert event["name"] == "arranger_draft_rendered"
    assert event["params"]["brain"] == "llm"
    # Active-user prerequisites — same contract as the async sender: without
    # session_id + engagement_time_msec the users behind server events
    # register as zero in GA4.
    assert "session_id" in event["params"]
    assert event["params"]["engagement_time_msec"] == 100


def test_send_event_sync_never_raises(monkeypatch):
    monkeypatch.setattr(settings, "ga4_mp_api_secret", "s3cret")

    def boom(*args, **kwargs):
        raise httpx.ConnectError("network down")

    monkeypatch.setattr(httpx, "post", boom)
    ga4_client.send_event_sync("cid", "arranger_draft_failed")
