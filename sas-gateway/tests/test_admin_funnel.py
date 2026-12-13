"""
Tests for the signup_funnel block of GET /v1/admin/stats.

Counts come straight from signup_events; conversion ratios are computed on
UNIQUE funnel_ids so retries and funnel-less rows can't inflate them.
"""
from datetime import datetime, timedelta
from typing import Optional

import pytest

from app.config import settings
from app.models.signup_event import SignupEvent
from app.routes.admin import limiter as admin_limiter
from app.services.signup_event_service import EventType

HEADERS = {"X-Admin-Password": settings.admin_password}


@pytest.fixture(autouse=True)
def _reset_admin_rate_limit():
    """/v1/admin/stats allows 10 req/min per IP and the whole pytest run
    shares one in-memory budget — reset per test so suite ordering can't 429."""
    admin_limiter.reset()
    yield


def _seed(db, event_type: str, funnel_id: Optional[str], days_ago: float = 0.0) -> None:
    db.add(
        SignupEvent(
            event_type=event_type,
            funnel_id=funnel_id,
            created_at=datetime.utcnow() - timedelta(days=days_ago),
        )
    )
    db.commit()


def _funnel(client) -> dict:
    response = client.get("/v1/admin/stats", headers=HEADERS)
    assert response.status_code == 200
    return response.json()["signup_funnel"]


def test_empty_funnel_returns_none_ratios(client, db):
    funnel = _funnel(client)
    for window in ("7d", "30d"):
        assert funnel[window]["events"] == {}
        assert funnel[window]["conversion"] == {
            "page_served_to_callback": None,
            "callback_to_user_created": None,
            "page_served_to_user_created": None,
        }


def test_counts_unique_funnels_and_ratios(client, db):
    # f1 completes the whole funnel; f2 stalls on Clerk's form. The duplicate
    # page_served for f1 (browser refresh) must not inflate unique_funnels.
    _seed(db, EventType.AUTH_PAGE_SERVED, "f1")
    _seed(db, EventType.AUTH_PAGE_SERVED, "f1")
    _seed(db, EventType.AUTH_PAGE_SERVED, "f2")
    _seed(db, EventType.AUTH_CALLBACK_RECEIVED, "f1")
    _seed(db, EventType.USER_CREATED, "f1")

    window = _funnel(client)["7d"]
    assert window["events"][EventType.AUTH_PAGE_SERVED] == {"count": 3, "unique_funnels": 2}
    assert window["events"][EventType.AUTH_CALLBACK_RECEIVED] == {"count": 1, "unique_funnels": 1}
    assert window["events"][EventType.USER_CREATED] == {"count": 1, "unique_funnels": 1}
    assert window["conversion"]["page_served_to_callback"] == 0.5
    assert window["conversion"]["callback_to_user_created"] == 1.0
    assert window["conversion"]["page_served_to_user_created"] == 0.5


def test_windows_split_at_seven_and_thirty_days(client, db):
    _seed(db, EventType.AUTH_PAGE_SERVED, "f-recent", days_ago=1)
    _seed(db, EventType.AUTH_PAGE_SERVED, "f-old", days_ago=10)
    _seed(db, EventType.AUTH_PAGE_SERVED, "f-ancient", days_ago=45)

    funnel = _funnel(client)
    assert funnel["7d"]["events"][EventType.AUTH_PAGE_SERVED]["count"] == 1
    assert funnel["30d"]["events"][EventType.AUTH_PAGE_SERVED]["count"] == 2


def test_null_funnel_ids_count_but_dont_convert(client, db):
    # Rows without a funnel_id (e.g. cookie lost) still show in counts but are
    # excluded from the unique-funnel conversion math.
    _seed(db, EventType.AUTH_PAGE_SERVED, None)
    _seed(db, EventType.AUTH_PAGE_SERVED, None)
    _seed(db, EventType.AUTH_PAGE_SERVED, "f9")
    _seed(db, EventType.AUTH_CALLBACK_RECEIVED, None)

    window = _funnel(client)["7d"]
    assert window["events"][EventType.AUTH_PAGE_SERVED] == {"count": 3, "unique_funnels": 1}
    assert window["events"][EventType.AUTH_CALLBACK_RECEIVED] == {"count": 1, "unique_funnels": 0}
    assert window["conversion"]["page_served_to_callback"] == 0.0
    assert window["conversion"]["callback_to_user_created"] is None
