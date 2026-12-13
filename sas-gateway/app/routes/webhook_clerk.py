"""
Clerk Billing webhook handler.

Receives subscription lifecycle events from Clerk (delivered via Svix) and
flips users.plan between 'free' and 'paid' accordingly. Clerk Billing wraps
Stripe under the hood, so we never touch Stripe directly.

Subscribed events (configure in Clerk Dashboard -> Webhooks):
    user.created                -> upsert user + signup-funnel ground truth
    subscriptionItem.active     -> upgrade user to 'paid'
    subscriptionItem.canceled   -> downgrade user to 'free'
    subscriptionItem.ended      -> downgrade user to 'free'

The handler is naturally idempotent: it sets users.plan to a fixed value
(rather than incrementing anything), so re-delivery from Svix is safe.

Open item resolved at first delivery: the exact JSON paths to clerk_user_id
and plan_id inside the event payload are confirmed by reading the verbose
log emitted by this handler the first time a real event arrives. If the
naive paths in _extract_clerk_user_id / _extract_plan_id return None,
we log the full payload at WARNING level so we can wire them up correctly.
"""
import asyncio
import json
import logging
from datetime import datetime
from typing import Any, Dict, Optional

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy.orm import Session
from svix.webhooks import Webhook, WebhookVerificationError

from app.config import settings
from app.db import get_db
from app.models.user import User
from app.services import ga4_client, signup_event_service
from app.services.signup_event_service import EventType


router = APIRouter()
logger = logging.getLogger(__name__)


# Events that move a user UP to the paid plan.
UPGRADE_EVENTS = {"subscriptionItem.active"}

# Events that move a user DOWN to the free plan. Per Clerk's docs:
#
#   subscriptionItem.canceled — the payer retains Plan features until the
#     end of the current billing period. We DO NOT downgrade on this event;
#     we just log it so the cancellation is traceable in Fly logs.
#   subscriptionItem.ended — the Subscription Item has actually ended and
#     the payer has lost access. THIS is the real downgrade trigger.
#
# Treating canceled as a downgrade forfeits time the user already paid for.
DOWNGRADE_EVENTS = {"subscriptionItem.ended"}

# Events we acknowledge but deliberately do not act on. Logged at INFO so
# the cancellation flow is debuggable end-to-end without mutating state.
ACKNOWLEDGED_NO_OP_EVENTS = {"subscriptionItem.canceled"}


def _extract_clerk_user_id(data: dict) -> Optional[str]:
    """
    Pull the Clerk user ID out of a subscriptionItem event payload.

    Clerk's published payload schema for Billing webhooks is sparse, so we
    try the most likely paths in order. The handler logs the full payload
    on miss so we can confirm the real shape after the first live delivery.

    For fields explicitly named ``user_id`` / ``clerk_user_id`` we trust the
    value as-is (any non-empty string). For ambiguous fields like a bare
    ``id`` we restrict to values that look like Clerk user IDs (``user_``
    prefix) to avoid mistaking a subscription ID or plan ID for a user.
    """
    if not isinstance(data, dict):
        return None

    def _trust_explicit(d: dict, key: str) -> Optional[str]:
        value = d.get(key)
        if isinstance(value, str) and value:
            return value
        return None

    def _trust_prefixed(d: dict, key: str) -> Optional[str]:
        value = d.get(key)
        if isinstance(value, str) and value.startswith("user_"):
            return value
        return None

    # Most likely: data.payer.user_id (B2C subscriptions)
    payer = data.get("payer")
    if isinstance(payer, dict):
        for key in ("user_id", "clerk_user_id"):
            found = _trust_explicit(payer, key)
            if found:
                return found
        # Bare 'id' on payer is ambiguous — only accept if prefixed
        found = _trust_prefixed(payer, "id")
        if found:
            return found

    # Fallbacks: top-level fields some Clerk payloads use
    for key in ("user_id", "clerk_user_id"):
        found = _trust_explicit(data, key)
        if found:
            return found

    return None


def _extract_primary_email(data: dict) -> Optional[str]:
    """
    Pull the primary email out of a Clerk user.created payload.

    The Clerk User object carries `email_addresses: [{id, email_address, …}]`
    plus a `primary_email_address_id` pointer. Fall back to the first address
    when the pointer is missing or dangling.
    """
    if not isinstance(data, dict):
        return None
    emails = data.get("email_addresses")
    if not isinstance(emails, list):
        return None
    primary_id = data.get("primary_email_address_id")
    fallback: Optional[str] = None
    for entry in emails:
        if not isinstance(entry, dict):
            continue
        addr = entry.get("email_address")
        if not isinstance(addr, str) or not addr:
            continue
        if primary_id and entry.get("id") == primary_id:
            return addr
        if fallback is None:
            fallback = addr
    return fallback


async def _handle_user_created(db: Session, data: dict) -> dict:
    """
    Record ground truth that a Clerk account exists.

    /v1/me's user_created event only fires when the desktop app completes the
    post-login handshake, so on its own it undercounts signups: someone who
    created a Clerk account but whose app handshake died is invisible. This
    webhook fires the moment the account exists on Clerk's side — the gap
    between clerk_user_created and user_created is exactly the population
    that signed up but never finished in the app.

    Idempotent: re-delivery finds the existing row and records the event with
    metadata.created=False.
    """
    clerk_user_id = data.get("id") if isinstance(data, dict) else None
    if not isinstance(clerk_user_id, str) or not clerk_user_id:
        logger.warning(
            "[ClerkWebhook] user.created payload without a user id: %s",
            json.dumps(data)[:2000],
        )
        return {"ok": True, "ignored": "no_user_id"}

    email = _extract_primary_email(data)

    def upsert_user() -> dict:
        """Sync DB upsert + event write — runs in a worker thread."""
        user = db.query(User).filter(User.clerk_user_id == clerk_user_id).first()
        created = False
        backfilled_email = False
        if user is None:
            user = User(
                clerk_user_id=clerk_user_id,
                email=email,
                plan="free",
                status="active",
            )
            db.add(user)
            db.commit()
            db.refresh(user)
            created = True
            logger.info("[ClerkWebhook] user.created -> created user %s", clerk_user_id)
        elif user.email is None and email:
            # A Billing webhook raced ahead and left an email-less stub.
            user.email = email
            user.updated_at = datetime.utcnow()
            db.commit()
            db.refresh(user)
            backfilled_email = True
            logger.info(
                "[ClerkWebhook] user.created -> backfilled email for %s", clerk_user_id
            )

        signup_event_service.record_event(
            db,
            EventType.CLERK_USER_CREATED,
            user_id=user.id,
            metadata={
                "created": created,
                "backfilled_email": backfilled_email,
                "clerk_id_hash": signup_event_service.hash_clerk_id(clerk_user_id),
            },
        )
        return {
            "ok": True,
            "user_id": str(user.id),
            "plan": user.plan,
            "created": created,
        }

    result = await asyncio.to_thread(upsert_user)

    # Count-only GA4 event: hashed ID as client_id, no email, no PII params.
    ga4_client.fire_and_forget(
        signup_event_service.hash_clerk_id(clerk_user_id),
        EventType.CLERK_USER_CREATED,
        {"created": int(bool(result.get("created")))},
    )
    return result


def _extract_plan_id(data: dict) -> Optional[str]:
    """
    Pull the Clerk plan ID (cplan_…) out of a subscriptionItem event payload.

    Plan IDs are immutable; we match against settings.clerk_paid_plan_id to
    decide whether the event refers to our paid tier or something else
    (e.g. the default free plan, which Clerk also emits events for).
    """
    if not isinstance(data, dict):
        return None

    plan = data.get("plan")
    if isinstance(plan, dict):
        for key in ("id", "plan_id"):
            value = plan.get(key)
            if isinstance(value, str) and value.startswith("cplan_"):
                return value

    for key in ("plan_id", "plan"):
        value = data.get(key)
        if isinstance(value, str) and value.startswith("cplan_"):
            return value

    return None


@router.post("/v1/webhooks/clerk")
async def clerk_webhook(request: Request, db: Session = Depends(get_db)) -> dict:
    """
    Receive a Clerk Billing webhook, verify the Svix signature, and update
    the affected user's plan in the local DB.

    Returns 200 with {"ok": True, ...} on success (including for events we
    deliberately ignore — Svix should not retry those). Returns 400 only on
    signature verification failure or malformed JSON.
    """
    if not settings.clerk_webhook_secret:
        # Misconfiguration: log loudly but return 503 so Svix retries once
        # the secret is set, rather than dropping the event.
        logger.error("[ClerkWebhook] CLERK_WEBHOOK_SECRET is not configured")
        raise HTTPException(
            status_code=503,
            detail="Webhook receiver is not configured",
        )

    body = await request.body()
    headers = {k.lower(): v for k, v in request.headers.items()}

    def verify_signature() -> Dict[str, Any]:
        """Sync HMAC verification — runs in a worker thread."""
        wh = Webhook(settings.clerk_webhook_secret)
        return wh.verify(body, headers)

    try:
        payload: Dict[str, Any] = await asyncio.to_thread(verify_signature)
    except WebhookVerificationError as exc:
        logger.warning("[ClerkWebhook] Signature verification failed: %s", exc)
        raise HTTPException(status_code=400, detail="Invalid webhook signature")

    event_type = payload.get("type")
    data = payload.get("data") or {}

    logger.info("[ClerkWebhook] Received event: %s", event_type)

    # Account-creation ground truth for the signup funnel — see
    # _handle_user_created. Requires subscribing `user.created` on the same
    # webhook endpoint in the Clerk dashboard.
    if event_type == "user.created":
        return await _handle_user_created(db, data)

    # Explicit no-op events — e.g. subscriptionItem.canceled, which indicates
    # a cancellation is SCHEDULED but the user retains paid access until the
    # current billing period ends. The real downgrade happens later on
    # subscriptionItem.ended.
    if event_type in ACKNOWLEDGED_NO_OP_EVENTS:
        cancel_user_id = _extract_clerk_user_id(data)
        logger.info(
            "[ClerkWebhook] Cancellation scheduled for user=%s event=%s — "
            "user retains paid access until subscriptionItem.ended event.",
            cancel_user_id,
            event_type,
        )
        return {"ok": True, "acknowledged": event_type, "user_id": cancel_user_id}

    # Only act on subscription item lifecycle events. Everything else
    # (subscription.created, subscription.updated, paymentAttempt.*, etc.)
    # is acknowledged but ignored — Clerk emits a lot of noise.
    if event_type not in UPGRADE_EVENTS and event_type not in DOWNGRADE_EVENTS:
        return {"ok": True, "ignored": event_type}

    clerk_user_id = _extract_clerk_user_id(data)
    plan_id = _extract_plan_id(data)

    # First-delivery debugging: if we can't find the user_id in the payload,
    # log the entire event so we can patch _extract_clerk_user_id.
    if not clerk_user_id:
        logger.warning(
            "[ClerkWebhook] Could not extract clerk_user_id from %s payload. "
            "Full payload follows so the field path can be confirmed: %s",
            event_type,
            json.dumps(payload)[:4000],
        )
        return {"ok": True, "ignored": "no_user_id"}

    # For upgrades, only act if the event refers to OUR paid plan. Clerk
    # also emits subscriptionItem events for the default free plan; those
    # should not be treated as an upgrade.
    if event_type in UPGRADE_EVENTS:
        if plan_id != settings.clerk_paid_plan_id:
            logger.info(
                "[ClerkWebhook] Ignoring %s for non-paid plan_id=%s (paid=%s)",
                event_type,
                plan_id,
                settings.clerk_paid_plan_id,
            )
            return {"ok": True, "ignored": "non_paid_plan", "plan_id": plan_id}
        new_plan = "paid"
    else:
        # Downgrade events: only flip back to free if this canceled item was
        # the paid plan. A canceled free-plan item shouldn't change anything.
        if plan_id and plan_id != settings.clerk_paid_plan_id:
            logger.info(
                "[ClerkWebhook] Ignoring %s for non-paid plan_id=%s",
                event_type,
                plan_id,
            )
            return {"ok": True, "ignored": "non_paid_plan", "plan_id": plan_id}
        new_plan = "free"

    def apply_plan_change() -> dict:
        """Sync DB read + plan upsert — runs in a worker thread."""
        user = db.query(User).filter(User.clerk_user_id == clerk_user_id).first()
        if user is None:
            # User hasn't hit /v1/me yet (e.g. they signed up and immediately
            # checked out before launching the Electron app). Create a stub so
            # the upgrade isn't lost — /v1/me will fill in the email later.
            user = User(
                clerk_user_id=clerk_user_id,
                email=None,
                plan=new_plan,
                status="active",
            )
            db.add(user)
            db.commit()
            db.refresh(user)
            logger.info(
                "[ClerkWebhook] Created stub user for %s with plan=%s",
                clerk_user_id,
                new_plan,
            )
            return {"ok": True, "user_id": str(user.id), "plan": user.plan, "created": True}

        if user.plan == new_plan:
            # Idempotent re-delivery: nothing to do.
            return {"ok": True, "user_id": str(user.id), "plan": user.plan, "noop": True}

        old_plan = user.plan
        user.plan = new_plan
        user.updated_at = datetime.utcnow()
        db.commit()
        db.refresh(user)

        logger.info(
            "[ClerkWebhook] Updated user %s plan: %s -> %s",
            clerk_user_id,
            old_plan,
            new_plan,
        )

        return {
            "ok": True,
            "user_id": str(user.id),
            "plan": user.plan,
            "previous_plan": old_plan,
        }

    return await asyncio.to_thread(apply_plan_change)
