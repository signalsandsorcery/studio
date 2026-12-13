"""
Signup event recorder.

Single entry point for writing rows to the `signup_events` table. Callers pass
an event_type from the canonical vocabulary below; everything else is optional.

The vocabulary is intentionally narrow — every value listed here corresponds
to one observable transition in the funnel that we care about for drop-off
analysis. Resist the urge to add new event types without a question they
answer.
"""
from __future__ import annotations

import hashlib
import logging
from typing import Any, Optional
from uuid import UUID

from fastapi import Request
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from app.models.signup_event import SignupEvent

logger = logging.getLogger(__name__)


# === Canonical event types ====================================================
#
# These string constants are the only legal values for `event_type`. Both the
# DB rows and the GA4 events use the same names so cross-checking the two
# sources is mechanical.

class EventType:
    # /auth/electron — the bridge page was actually served. Answers: "did the
    # browser ever load the page?" A funnel with the app's browser_opened but
    # no auth_page_served died at browser launch (offline, DNS, weird default
    # browser); one with auth_page_served but no callback died on Clerk's form.
    AUTH_PAGE_SERVED = "auth_page_served"

    # /auth/callback
    AUTH_CALLBACK_RECEIVED = "auth_callback_received"
    AUTH_CALLBACK_ERROR = "auth_callback_error"

    # Clerk webhook (user.created) — ground truth that a Clerk account exists.
    # Answers: "who signed up on Clerk but never completed the app handshake?"
    # (the gap between clerk_user_created and user_created below).
    CLERK_USER_CREATED = "clerk_user_created"

    # /v1/me upsert
    USER_RETURNING = "user_returning"
    USER_CREATED = "user_created"
    USER_CREATE_FAILED = "user_create_failed"


def hash_clerk_id(clerk_user_id: str) -> str:
    """
    Stable, non-reversible hash of the Clerk user ID.

    Used as a fallback `client_id` for GA4 events and as a metadata field on
    signup_events rows. We hash because GA4's TOS prohibits sending PII as
    client_id, and the raw Clerk ID counts as PII in some jurisdictions.
    """
    return hashlib.sha256(clerk_user_id.encode("utf-8")).hexdigest()[:32]


def record_event(
    db: Session,
    event_type: str,
    *,
    funnel_id: Optional[str] = None,
    user_id: Optional[UUID] = None,
    error_code: Optional[str] = None,
    request: Optional[Request] = None,
    metadata: Optional[dict[str, Any]] = None,
) -> Optional[SignupEvent]:
    """
    Persist one signup event. Never raises — failures are logged and swallowed
    so analytics never break the user-facing flow.

    Returns the created row, or None if the write failed.
    """
    client_ip: Optional[str] = None
    user_agent: Optional[str] = None
    if request is not None:
        client_ip = request.client.host if request.client else None
        ua = request.headers.get("user-agent")
        if ua:
            user_agent = ua[:512]

    event = SignupEvent(
        funnel_id=funnel_id,
        user_id=user_id,
        event_type=event_type,
        error_code=error_code,
        client_ip=client_ip,
        user_agent=user_agent,
        event_metadata=metadata,
    )

    try:
        db.add(event)
        db.commit()
        db.refresh(event)
        logger.info(
            "signup event recorded",
            extra={
                "event_type": event_type,
                "funnel_id": funnel_id,
                "user_id": str(user_id) if user_id else None,
                "error_code": error_code,
            },
        )
        return event
    except SQLAlchemyError as exc:
        # Roll back so the parent request's session is still usable.
        try:
            db.rollback()
        except SQLAlchemyError:
            pass
        logger.error(
            "failed to record signup event %s: %s", event_type, exc,
            extra={"event_type": "signup_event_write_failed"},
        )
        return None
