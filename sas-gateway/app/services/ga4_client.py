"""
GA4 Measurement Protocol client.

Server-side analog of `sas-app/src/main/services/analytics.ts`. Sends
fire-and-forget POSTs to GA4's measurement protocol endpoint. Identical
fail-quiet semantics: if the network is down, the secret is missing, or GA4
returns an error, we log it once and continue. Analytics MUST never fail a
signup request.

We deliberately use httpx.AsyncClient with a tight 2-second timeout. The
client is constructed lazily (first send) so importing this module never makes
network calls or cares whether httpx is configured for the runtime loop.
"""
from __future__ import annotations

import asyncio
import logging
import threading
import time
from typing import Any, Optional, Set, Tuple
from uuid import uuid4

import httpx

from app.config import settings

logger = logging.getLogger(__name__)

GA4_ENDPOINT = "https://www.google-analytics.com/mp/collect"
_REQUEST_TIMEOUT_SECONDS = 2.0

_client: Optional[httpx.AsyncClient] = None
_warned_missing_secret = False

# Strong references to in-flight detached send tasks. Without this set,
# asyncio is allowed to garbage-collect a task whose only reference is the
# loop's weak set, and the send may silently never run.
_inflight_tasks: Set["asyncio.Task[None]"] = set()


def anon_client_id(funnel_id: Optional[str] = None) -> str:
    """
    GA4 client_id for funnel events: the funnel_id when present, otherwise a
    fresh random ID. The random fallback deliberately makes each anonymous
    event its own GA4 "user" — a fixed sentinel would collapse all anonymous
    traffic into one client and distort user counts.
    """
    if funnel_id:
        return funnel_id
    return f"anon-{uuid4().hex}"


def _get_client() -> httpx.AsyncClient:
    """Lazy-init the shared AsyncClient so module import is side-effect free."""
    global _client
    if _client is None:
        _client = httpx.AsyncClient(timeout=_REQUEST_TIMEOUT_SECONDS)
    return _client


def _is_configured() -> bool:
    global _warned_missing_secret
    if not settings.ga4_mp_api_secret:
        if not _warned_missing_secret:
            logger.warning(
                "GA4_MP_API_SECRET not set — server-side analytics disabled",
                extra={"event_type": "ga4_disabled"},
            )
            _warned_missing_secret = True
        return False
    return True


def _build_request(
    client_id: str,
    name: str,
    params: Optional[dict[str, Any]] = None,
) -> Tuple[str, dict[str, Any]]:
    """Compose the (url, payload) pair shared by the async and sync senders."""
    # GA4 only counts a client as an *active user* when the event carries
    # session_id + engagement_time_msec (the app-side analytics.ts includes
    # both; without them, server-side events appear in event counts but the
    # users behind them register as zero). session_id is day-granular per
    # client so repeated server events for the same client coalesce into one
    # session instead of minting a session per event.
    merged_params: dict[str, Any] = {
        "session_id": str(int(time.time() // 86400)),
        "engagement_time_msec": 100,
        **(params or {}),
    }

    payload = {
        "client_id": client_id,
        "events": [
            {
                "name": name,
                "params": merged_params,
            }
        ],
    }

    url = (
        f"{GA4_ENDPOINT}?measurement_id={settings.ga4_measurement_id}"
        f"&api_secret={settings.ga4_mp_api_secret}"
    )
    return url, payload


async def send_event(
    client_id: str,
    name: str,
    params: Optional[dict[str, Any]] = None,
) -> None:
    """
    Send a single GA4 event. Never raises.

    Args:
        client_id: Stable per-user-or-funnel identifier. Use the funnel_id
            when present, otherwise a hash of the Clerk user ID. Anything is
            acceptable as long as it's stable across events for the same
            entity.
        name: GA4 event name. Should match the canonical signup event vocab
            (see `signup_event_service.EventType`) for events that have a DB
            counterpart.
        params: Event params. GA4 has a 25-param-per-event limit; we don't
            enforce it because we never send more than 5 in practice.
    """
    if not _is_configured():
        return

    url, payload = _build_request(client_id, name, params)

    try:
        client = _get_client()
        response = await client.post(url, json=payload)
        # GA4 MP returns 204 No Content on success. Anything else is an error
        # we want to know about, but it must not affect the caller.
        if response.status_code >= 400:
            logger.warning(
                "GA4 send returned %d for event %s",
                response.status_code, name,
                extra={"event_type": "ga4_send_error"},
            )
    except (httpx.HTTPError, Exception) as exc:  # noqa: BLE001 — fire-and-forget
        logger.warning(
            "GA4 send failed for event %s: %s", name, exc,
            extra={"event_type": "ga4_send_exception"},
        )


def fire_and_forget(
    client_id: str,
    name: str,
    params: Optional[dict[str, Any]] = None,
) -> None:
    """
    Schedule a GA4 send without blocking the caller.

    Use this from request handlers on user-facing paths so a slow GA4
    endpoint can't add up to 2 s of latency to the response. The send still
    runs (on the same event loop) but the calling coroutine returns
    immediately. Tests that patch `send_event` with an `AsyncMock` still
    record the call because the mock is invoked synchronously when the
    coroutine is constructed below.
    """
    task = asyncio.create_task(send_event(client_id, name, params))
    _inflight_tasks.add(task)
    task.add_done_callback(_inflight_tasks.discard)


def send_event_sync(
    client_id: str,
    name: str,
    params: Optional[dict[str, Any]] = None,
) -> None:
    """
    Blocking variant of `send_event` for processes with no event loop (the
    arranger render worker is plain threads). Same fail-quiet contract:
    never raises, no-ops when the MP secret is unset.
    """
    if not _is_configured():
        return

    url, payload = _build_request(client_id, name, params)
    try:
        response = httpx.post(url, json=payload, timeout=_REQUEST_TIMEOUT_SECONDS)
        if response.status_code >= 400:
            logger.warning(
                "GA4 send returned %d for event %s",
                response.status_code, name,
                extra={"event_type": "ga4_send_error"},
            )
    except Exception as exc:  # noqa: BLE001 — fire-and-forget
        logger.warning(
            "GA4 send failed for event %s: %s", name, exc,
            extra={"event_type": "ga4_send_exception"},
        )


def fire_and_forget_sync(
    client_id: str,
    name: str,
    params: Optional[dict[str, Any]] = None,
) -> None:
    """
    Schedule a GA4 send from sync code without blocking the caller: the POST
    runs on a daemon thread so a slow GA4 endpoint can't add latency to a
    render job (and an exiting process never waits on it).
    """
    if not _is_configured():
        return
    threading.Thread(
        target=send_event_sync, args=(client_id, name, params), daemon=True
    ).start()


async def aclose() -> None:
    """Close the shared client. Optional — only relevant for graceful shutdown."""
    global _client
    if _client is not None:
        try:
            await _client.aclose()
        finally:
            _client = None
