"""
User authentication and profile endpoints.
"""
import asyncio
import logging
import time
from datetime import datetime
from typing import Optional, Tuple
from uuid import UUID
from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from app.auth import get_current_user_claims
from app.db import get_db
from app.models.user import User
from app.services import token_usage_service, audio_usage_service, ga4_client, signup_event_service
from app.services.signup_event_service import EventType, hash_clerk_id


logger = logging.getLogger(__name__)
router = APIRouter()

# Debounce for the GA4 `user_returning` event. The app polls /v1/me on every
# launch, token refresh, and several request paths, which produced ~130 GA4
# events per user per month (1,049 events / 8 users in one 30-day window) and
# drowned the funnel reports. One event per user per TTL is plenty — the DB
# `signup_events` row is still recorded on EVERY call, so nothing is lost from
# the audit trail. In-process state is acceptable: a restart just means one
# extra GA4 event per user, and the gateway runs as a single Fly machine.
_RETURNING_EVENT_TTL_SECONDS = 6 * 3600
_returning_last_fired: dict[str, float] = {}
_RETURNING_CACHE_MAX_ENTRIES = 50_000


def _should_fire_user_returning(client_key: str, now: Optional[float] = None) -> bool:
    """True at most once per client_key per TTL window."""
    current = now if now is not None else time.monotonic()
    last = _returning_last_fired.get(client_key)
    if last is not None and (current - last) < _RETURNING_EVENT_TTL_SECONDS:
        return False
    if len(_returning_last_fired) >= _RETURNING_CACHE_MAX_ENTRIES:
        # Blunt but sufficient backstop — worst case is one duplicate event
        # per user after a clear, same as a process restart.
        _returning_last_fired.clear()
    _returning_last_fired[client_key] = current
    return True


class UserResponse(BaseModel):
    """Response model for user data."""
    id: UUID
    clerk_user_id: str
    email: Optional[str] = None
    plan: str
    status: str
    created_at: datetime
    updated_at: datetime

    class Config:
        from_attributes = True


@router.get("/v1/me", response_model=UserResponse)
async def get_me(
    request: Request,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db)
):
    """
    Get or create the current user based on their JWT token.

    This endpoint:
    1. Verifies the JWT token from Clerk
    2. Extracts the user's Clerk ID from the 'sub' claim
    3. Upserts the user in the database
    4. Returns the user's profile data

    Phase B4 instrumentation: every call records exactly ONE signup event:
    `user_returning` for an existing user, `user_created` for a new one,
    or `user_create_failed` if the upsert raises. Cross-surface correlation
    uses the optional `X-Funnel-Id` header set by the Electron app.

    Required header:
        Authorization: Bearer <clerk_jwt_token>
    Optional header:
        X-Funnel-Id: <uuid>  # forwarded by sas-app for funnel correlation

    Returns:
        UserResponse: User profile including id, email, plan, and status
    """
    # Extract user info from JWT claims
    clerk_user_id = claims["sub"]
    email = claims.get("email")
    funnel_id = request.headers.get("X-Funnel-Id")
    clerk_id_hash = hash_clerk_id(clerk_user_id)

    def upsert_user_and_record_event() -> Tuple[User, str]:
        """Sync DB upsert + audit event — runs in a worker thread."""
        try:
            user = db.query(User).filter(User.clerk_user_id == clerk_user_id).first()

            if user:
                # Update email if changed
                if email and user.email != email:
                    user.email = email
                    user.updated_at = datetime.utcnow()
                    db.commit()
                    db.refresh(user)
                event_type = EventType.USER_RETURNING
            else:
                # Create new user — this is the moment a signup is "complete".
                user = User(
                    clerk_user_id=clerk_user_id,
                    email=email,
                    plan="free",
                    status="active"
                )
                db.add(user)
                db.commit()
                db.refresh(user)
                event_type = EventType.USER_CREATED

            signup_event_service.record_event(
                db,
                event_type,
                funnel_id=funnel_id,
                user_id=user.id,
                request=request,
                metadata={"clerk_id_hash": clerk_id_hash, "plan": user.plan},
            )
            return user, event_type
        except SQLAlchemyError:
            try:
                db.rollback()
            except SQLAlchemyError:
                pass
            raise

    try:
        user, event_type = await asyncio.to_thread(upsert_user_and_record_event)
    except SQLAlchemyError as exc:
        def record_failure() -> None:
            signup_event_service.record_event(
                db,
                EventType.USER_CREATE_FAILED,
                funnel_id=funnel_id,
                error_code=type(exc).__name__,
                request=request,
                metadata={"clerk_id_hash": clerk_id_hash},
            )

        await asyncio.to_thread(record_failure)
        ga4_client.fire_and_forget(
            funnel_id or clerk_id_hash,
            EventType.USER_CREATE_FAILED,
            {"error_code": type(exc).__name__, "funnel_id": funnel_id or ""},
        )
        logger.exception(
            "user upsert failed for clerk_id_hash=%s", clerk_id_hash,
            extra={"event_type": "user_upsert_failed"},
        )
        raise

    if event_type == EventType.USER_RETURNING:
        if _should_fire_user_returning(clerk_id_hash):
            ga4_client.fire_and_forget(
                funnel_id or clerk_id_hash,
                EventType.USER_RETURNING,
                {"funnel_id": funnel_id or "", "plan": user.plan},
            )
    else:
        # Use a friendlier GA4 event name for the signup completion so
        # analysts can find it without learning our internal vocab.
        ga4_client.fire_and_forget(
            funnel_id or clerk_id_hash,
            "signup_completed",
            {"funnel_id": funnel_id or "", "plan": user.plan},
        )

    return user


class TokenUsageInfo(BaseModel):
    """Token usage information."""
    daily_used: int
    daily_limit: int
    daily_remaining: int
    monthly_used: int
    monthly_limit: int
    monthly_remaining: int
    daily_requests: int
    monthly_requests: int


class AudioUsageInfo(BaseModel):
    """Audio generation usage information."""
    daily_used: int
    daily_limit: int
    daily_remaining: int
    monthly_used: int
    monthly_limit: int
    monthly_remaining: int
    daily_requests: int
    monthly_requests: int


class UsageResponse(BaseModel):
    """Response model for user usage information (tokens and audio)."""
    tier: str
    tier_display_name: str
    tokens: TokenUsageInfo
    audio: AudioUsageInfo


@router.get("/v1/me/usage", response_model=UsageResponse)
async def get_usage(
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db)
):
    """
    Get current usage information for the authenticated user.

    This endpoint returns:
    - Subscription tier (free/paid)
    - Token usage: Daily and monthly (used/limit/remaining) + request counts
    - Audio generation usage: Daily and monthly (used/limit/remaining) + request counts

    Required header:
        Authorization: Bearer <clerk_jwt_token>

    Returns:
        UsageResponse: Token and audio usage details with subscription info
    """
    # Get user
    clerk_user_id = claims["sub"]
    email = claims.get("email")

    def fetch_usage():
        """Sync DB upsert + usage lookup — runs in a worker thread."""
        user = db.query(User).filter(User.clerk_user_id == clerk_user_id).first()

        if not user:
            # Create new user if not exists
            user = User(
                clerk_user_id=clerk_user_id,
                email=email,
                plan="free",
                status="active"
            )
            db.add(user)
            db.commit()
            db.refresh(user)

        token_info = token_usage_service.get_user_usage_info(db, user)
        audio_info = audio_usage_service.get_user_audio_usage_info(db, user)
        return token_info, audio_info

    token_info, audio_info = await asyncio.to_thread(fetch_usage)

    return UsageResponse(
        tier=token_info["tier"],
        tier_display_name=token_info["tier_display_name"],
        tokens=TokenUsageInfo(
            daily_used=token_info["daily_used"],
            daily_limit=token_info["daily_limit"],
            daily_remaining=token_info["daily_remaining"],
            monthly_used=token_info["monthly_used"],
            monthly_limit=token_info["monthly_limit"],
            monthly_remaining=token_info["monthly_remaining"],
            daily_requests=token_info["daily_requests"],
            monthly_requests=token_info["monthly_requests"],
        ),
        audio=AudioUsageInfo(
            daily_used=audio_info["daily_used"],
            daily_limit=audio_info["daily_limit"],
            daily_remaining=audio_info["daily_remaining"],
            monthly_used=audio_info["monthly_used"],
            monthly_limit=audio_info["monthly_limit"],
            monthly_remaining=audio_info["monthly_remaining"],
            daily_requests=audio_info["daily_requests"],
            monthly_requests=audio_info["monthly_requests"],
        ),
    )
