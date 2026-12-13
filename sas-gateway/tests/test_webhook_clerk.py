"""
Tests for the Clerk Billing webhook handler at POST /v1/webhooks/clerk.

These tests sign payloads with the real svix library (no mocks at the
boundary) and exercise the handler end-to-end through TestClient.
"""
import base64
import json
from datetime import datetime, timezone
from typing import Optional, Tuple

import pytest
from svix.webhooks import Webhook

from app.config import settings
from app.models.signup_event import SignupEvent
from app.models.user import User
from app.services.signup_event_service import EventType


# A test-only signing secret (svix: "whsec_" + base64). The suite signs with it and the handler verifies with it,
# so no test depends on the value an env file happens to carry.
TEST_WEBHOOK_SECRET = "whsec_" + base64.b64encode(b"sas-gateway-test-only-not-a-real-secret").decode("ascii")


@pytest.fixture(autouse=True)
def _test_webhook_secret(monkeypatch):
    monkeypatch.setattr(settings, "clerk_webhook_secret", TEST_WEBHOOK_SECRET)


# Plan ID configured in app/config.py — must match settings.clerk_paid_plan_id.
PAID_PLAN_ID = settings.clerk_paid_plan_id
OTHER_PLAN_ID = "cplan_someOtherFreePlan999"


def _sign(payload: dict, msg_id: str = "msg_test_001") -> Tuple[bytes, dict]:
    """
    Sign a payload with the configured webhook secret and return the raw
    body bytes plus the svix headers ready to attach to a TestClient request.
    """
    wh = Webhook(TEST_WEBHOOK_SECRET)
    body = json.dumps(payload).encode("utf-8")
    ts = datetime.now(tz=timezone.utc)
    signature = wh.sign(msg_id, ts, body.decode("utf-8"))
    headers = {
        "svix-id": msg_id,
        "svix-timestamp": str(int(ts.timestamp())),
        "svix-signature": signature,
        "content-type": "application/json",
    }
    return body, headers


def _make_event(event_type: str, user_id: str, plan_id: Optional[str] = PAID_PLAN_ID) -> dict:
    """Build a minimal Clerk Billing webhook payload."""
    data: dict = {
        "id": "subi_test_item",
        "payer": {"user_id": user_id, "type": "user"},
    }
    if plan_id is not None:
        data["plan"] = {"id": plan_id, "slug": "paid"}
    return {"type": event_type, "data": data}


def test_active_event_upgrades_user_to_paid(client, db, test_user):
    """A subscriptionItem.active for the paid plan flips users.plan free -> paid."""
    assert test_user.plan == "free"

    body, headers = _sign(_make_event("subscriptionItem.active", test_user.clerk_user_id))
    response = client.post("/v1/webhooks/clerk", content=body, headers=headers)

    assert response.status_code == 200
    payload = response.json()
    assert payload["ok"] is True
    assert payload["plan"] == "paid"
    assert payload["previous_plan"] == "free"

    db.refresh(test_user)
    assert test_user.plan == "paid"


def test_canceled_event_does_not_downgrade_until_ended(client, db, paid_test_user):
    """
    Per Clerk's docs, subscriptionItem.canceled means "cancellation scheduled
    but the payer retains Plan features until the end of the current billing
    period". We must NOT flip users.plan to free on this event — the real
    downgrade happens later on subscriptionItem.ended.
    """
    assert paid_test_user.plan == "paid"

    body, headers = _sign(
        _make_event("subscriptionItem.canceled", paid_test_user.clerk_user_id),
        msg_id="msg_test_002",
    )
    response = client.post("/v1/webhooks/clerk", content=body, headers=headers)

    assert response.status_code == 200
    payload = response.json()
    # Acknowledged, not acted upon
    assert payload["ok"] is True
    assert payload["acknowledged"] == "subscriptionItem.canceled"
    assert "plan" not in payload  # no state change

    db.refresh(paid_test_user)
    assert paid_test_user.plan == "paid"  # unchanged — user keeps access until ended


def test_ended_event_downgrades_user_to_free(client, db, paid_test_user):
    """
    subscriptionItem.ended is the ACTUAL end of paid access — flip users.plan
    from paid to free here (not on subscriptionItem.canceled).
    """
    body, headers = _sign(
        _make_event("subscriptionItem.ended", paid_test_user.clerk_user_id),
        msg_id="msg_test_003",
    )
    response = client.post("/v1/webhooks/clerk", content=body, headers=headers)

    assert response.status_code == 200
    assert response.json()["plan"] == "free"

    db.refresh(paid_test_user)
    assert paid_test_user.plan == "free"


def test_active_event_for_unknown_user_creates_stub(client, db):
    """If we get an upgrade for a user we've never seen, create a stub row."""
    new_clerk_id = "user_brand_new_999"
    assert db.query(User).filter(User.clerk_user_id == new_clerk_id).first() is None

    body, headers = _sign(
        _make_event("subscriptionItem.active", new_clerk_id),
        msg_id="msg_test_004",
    )
    response = client.post("/v1/webhooks/clerk", content=body, headers=headers)

    assert response.status_code == 200
    payload = response.json()
    assert payload["ok"] is True
    assert payload["plan"] == "paid"
    assert payload.get("created") is True

    user = db.query(User).filter(User.clerk_user_id == new_clerk_id).first()
    assert user is not None
    assert user.plan == "paid"
    assert user.email is None  # /v1/me will fill this in later


def test_bad_signature_returns_400(client, db, test_user):
    """Tampered/invalid signature must return 400 and not touch the DB."""
    body = json.dumps(_make_event("subscriptionItem.active", test_user.clerk_user_id)).encode()
    headers = {
        "svix-id": "msg_test_bad",
        "svix-timestamp": "0",
        "svix-signature": "v1,bogusbogusbogusbogusbogusbogusbogusbogus",
        "content-type": "application/json",
    }

    response = client.post("/v1/webhooks/clerk", content=body, headers=headers)

    assert response.status_code == 400
    db.refresh(test_user)
    assert test_user.plan == "free"  # untouched


def test_unhandled_event_type_is_ignored(client, db, test_user):
    """Events we don't subscribe to (e.g. paymentAttempt.created) return 200 ignored."""
    body, headers = _sign(
        _make_event("paymentAttempt.created", test_user.clerk_user_id),
        msg_id="msg_test_006",
    )
    response = client.post("/v1/webhooks/clerk", content=body, headers=headers)

    assert response.status_code == 200
    payload = response.json()
    assert payload["ok"] is True
    assert payload["ignored"] == "paymentAttempt.created"

    db.refresh(test_user)
    assert test_user.plan == "free"


def test_active_event_for_non_paid_plan_is_ignored(client, db, test_user):
    """
    Clerk emits subscriptionItem.active even for the default free plan.
    We must NOT upgrade users in that case — only when plan_id matches
    settings.clerk_paid_plan_id.
    """
    body, headers = _sign(
        _make_event("subscriptionItem.active", test_user.clerk_user_id, plan_id=OTHER_PLAN_ID),
        msg_id="msg_test_007",
    )
    response = client.post("/v1/webhooks/clerk", content=body, headers=headers)

    assert response.status_code == 200
    assert response.json()["ignored"] == "non_paid_plan"

    db.refresh(test_user)
    assert test_user.plan == "free"


def test_idempotent_redelivery(client, db, test_user):
    """
    Svix retries on non-2xx, so the handler must be idempotent. Delivering
    the same active event twice should leave the user in the paid state
    with no error.
    """
    payload = _make_event("subscriptionItem.active", test_user.clerk_user_id)

    body1, headers1 = _sign(payload, msg_id="msg_test_dup_1")
    r1 = client.post("/v1/webhooks/clerk", content=body1, headers=headers1)
    assert r1.status_code == 200
    assert r1.json()["plan"] == "paid"

    body2, headers2 = _sign(payload, msg_id="msg_test_dup_2")
    r2 = client.post("/v1/webhooks/clerk", content=body2, headers=headers2)
    assert r2.status_code == 200
    assert r2.json()["plan"] == "paid"
    assert r2.json().get("noop") is True

    db.refresh(test_user)
    assert test_user.plan == "paid"


def test_payload_without_user_id_is_ignored(client, db):
    """If the payload shape is unexpected and we can't find a user_id, return 200 ignored."""
    payload = {"type": "subscriptionItem.active", "data": {"id": "subi_x", "plan": {"id": PAID_PLAN_ID}}}
    body, headers = _sign(payload, msg_id="msg_test_no_user")

    response = client.post("/v1/webhooks/clerk", content=body, headers=headers)
    assert response.status_code == 200
    assert response.json()["ignored"] == "no_user_id"


# === user.created (signup-funnel ground truth) ================================


def _make_user_created_event(
    clerk_user_id: str, email: Optional[str] = "newuser@example.com"
) -> dict:
    """Build a minimal Clerk user.created webhook payload. The primary email
    is deliberately NOT first in the list, so primary-pointer resolution is
    exercised rather than first-entry fallback."""
    data: dict = {"object": "user", "id": clerk_user_id}
    if email is not None:
        data["email_addresses"] = [
            {"id": "idn_secondary", "email_address": "secondary@example.com"},
            {"id": "idn_primary", "email_address": email},
        ]
        data["primary_email_address_id"] = "idn_primary"
    return {"type": "user.created", "data": data}


def test_user_created_creates_free_user_and_records_event(client, db):
    clerk_id = "user_fresh_signup_001"
    body, headers = _sign(_make_user_created_event(clerk_id), msg_id="msg_uc_001")
    response = client.post("/v1/webhooks/clerk", content=body, headers=headers)

    assert response.status_code == 200
    payload = response.json()
    assert payload["ok"] is True
    assert payload["created"] is True
    assert payload["plan"] == "free"

    user = db.query(User).filter(User.clerk_user_id == clerk_id).first()
    assert user is not None
    assert user.email == "newuser@example.com"  # the primary, not the first-listed
    assert user.plan == "free"
    assert user.status == "active"

    events = db.query(SignupEvent).filter(
        SignupEvent.event_type == EventType.CLERK_USER_CREATED
    ).all()
    assert len(events) == 1
    assert events[0].user_id == user.id
    assert events[0].event_metadata["created"] is True
    assert "clerk_id_hash" in events[0].event_metadata


def test_user_created_backfills_billing_stub_email(client, db):
    """A Billing webhook can race ahead and leave an email-less stub — the
    user.created delivery must backfill the email without touching the plan."""
    stub = User(clerk_user_id="user_stub_002", email=None, plan="paid", status="active")
    db.add(stub)
    db.commit()
    db.refresh(stub)

    body, headers = _sign(
        _make_user_created_event("user_stub_002", email="real@example.com"),
        msg_id="msg_uc_002",
    )
    response = client.post("/v1/webhooks/clerk", content=body, headers=headers)

    assert response.status_code == 200
    assert response.json()["created"] is False

    db.refresh(stub)
    assert stub.email == "real@example.com"
    assert stub.plan == "paid"  # billing already set it; user.created must not downgrade


def test_user_created_redelivery_is_idempotent(client, db):
    """Svix retries on non-2xx — a duplicate delivery must not create a second
    user row, and only the first delivery is flagged created."""
    event = _make_user_created_event("user_dup_003")

    body1, headers1 = _sign(event, msg_id="msg_uc_003a")
    r1 = client.post("/v1/webhooks/clerk", content=body1, headers=headers1)
    assert r1.status_code == 200
    assert r1.json()["created"] is True

    body2, headers2 = _sign(event, msg_id="msg_uc_003b")
    r2 = client.post("/v1/webhooks/clerk", content=body2, headers=headers2)
    assert r2.status_code == 200
    assert r2.json()["created"] is False

    assert db.query(User).filter(User.clerk_user_id == "user_dup_003").count() == 1
    # Both deliveries leave an audit row; exactly one is flagged created.
    events = db.query(SignupEvent).filter(
        SignupEvent.event_type == EventType.CLERK_USER_CREATED
    ).all()
    assert len(events) == 2
    assert sorted(e.event_metadata["created"] for e in events) == [False, True]


def test_user_created_without_id_is_ignored(client, db):
    payload = {"type": "user.created", "data": {"object": "user"}}
    body, headers = _sign(payload, msg_id="msg_uc_004")

    response = client.post("/v1/webhooks/clerk", content=body, headers=headers)

    assert response.status_code == 200
    assert response.json()["ignored"] == "no_user_id"
    assert db.query(User).count() == 0
