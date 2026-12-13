"""
Admin endpoints for monitoring system usage and statistics.
Protected by password authentication.
"""
import asyncio
import logging
import secrets
from datetime import datetime, timedelta
from typing import Dict, Any, Optional
from fastapi import APIRouter, Depends, HTTPException, Header, Request
from pydantic import BaseModel
from slowapi import Limiter
from slowapi.util import get_remote_address
from sqlalchemy.orm import Session
from sqlalchemy import func

from app.db import get_db
from app.models.user import User
from app.models.user_token_usage import UserTokenUsage
from app.models.signup_event import SignupEvent
from app.models.subscription_tier import SubscriptionTier
from app.config import settings
from app.services.signup_event_service import EventType
from app.services.token_usage_service import get_current_period_start, get_current_day


router = APIRouter()
logger = logging.getLogger(__name__)
limiter = Limiter(key_func=get_remote_address)


def verify_admin_password(request: Request, x_admin_password: str = Header(...)):
    """
    Verify admin password from X-Admin-Password header.

    Hardening (audit CLI-020): constant-time comparison (no timing oracle)
    and WARN-logged failures with the caller's address so brute-force
    attempts leave a trail. The endpoint itself is rate-limited below.

    Args:
        request: Injected for the caller address in failure logs
        x_admin_password: Password from request header

    Raises:
        HTTPException: If password is invalid
    """
    if not secrets.compare_digest(x_admin_password, settings.admin_password):
        logger.warning(
            "Admin auth failure from %s", get_remote_address(request)
        )
        raise HTTPException(
            status_code=401,
            detail="Invalid admin password"
        )
    return True


def _signup_funnel_window(db: Session, since: datetime) -> Dict[str, Any]:
    """
    Aggregate signup_events newer than `since` into per-event counts and
    stage-to-stage conversion ratios.

    Ratios are computed on UNIQUE funnel_ids (rows without a funnel_id count
    toward `count` but not `unique_funnels`, so retries and funnel-less
    traffic don't inflate conversion). Empty denominators yield None, never a
    division error.
    """
    rows = (
        db.query(
            SignupEvent.event_type,
            func.count(SignupEvent.id),
            func.count(func.distinct(SignupEvent.funnel_id)),
        )
        .filter(SignupEvent.created_at >= since)
        .group_by(SignupEvent.event_type)
        .all()
    )
    events: Dict[str, Dict[str, int]] = {
        event_type: {"count": count, "unique_funnels": unique_funnels}
        for event_type, count, unique_funnels in rows
    }

    def unique(event_type: str) -> int:
        return events.get(event_type, {}).get("unique_funnels", 0)

    def ratio(numerator: int, denominator: int) -> Optional[float]:
        if denominator <= 0:
            return None
        return round(numerator / denominator, 3)

    served = unique(EventType.AUTH_PAGE_SERVED)
    callback = unique(EventType.AUTH_CALLBACK_RECEIVED)
    created = unique(EventType.USER_CREATED)

    return {
        "events": events,
        "conversion": {
            "page_served_to_callback": ratio(callback, served),
            "callback_to_user_created": ratio(created, callback),
            "page_served_to_user_created": ratio(created, served),
        },
    }


class AdminStatsResponse(BaseModel):
    """Response model for admin statistics."""
    # User statistics
    total_users: int
    free_users: int
    paid_users: int

    # Token usage statistics (current month)
    total_tokens_used_this_month: int
    total_requests_this_month: int
    avg_tokens_per_user_this_month: float
    avg_tokens_remaining_this_month: float

    # Token usage statistics (today)
    total_tokens_used_today: int
    total_requests_today: int
    avg_tokens_per_user_today: float
    avg_tokens_remaining_today: float

    # Tier limits (for reference)
    tier_limits: Dict[str, Dict[str, int]]

    # Signup funnel: per-event counts + unique-funnel conversion ratios over
    # trailing windows. Keys: "7d", "30d".
    signup_funnel: Dict[str, Any]


@router.get("/v1/admin/stats", response_model=AdminStatsResponse)
@limiter.limit("10/minute")  # audit CLI-020: brute-force brake on the password header
async def get_admin_stats(
    request: Request,
    db: Session = Depends(get_db),
    _: bool = Depends(verify_admin_password)
):
    """
    Get comprehensive admin statistics.

    This endpoint returns:
    - Total user counts by tier (free/paid)
    - Token usage statistics for current month
    - Token usage statistics for today
    - Average tokens used and remaining per user
    - Tier limit information

    Required header:
        X-Admin-Password: <admin_password>

    Returns:
        AdminStatsResponse: Comprehensive system statistics

    Raises:
        401: Invalid or missing admin password
    """
    # Get current period
    period_start = get_current_period_start()
    today = get_current_day()

    def collect_stats():
        """Sync DB aggregation — runs in a worker thread."""
        # === User Statistics ===
        total_users = db.query(User).count()
        free_users = db.query(User).filter(User.plan == "free").count()
        paid_users = db.query(User).filter(User.plan == "paid").count()

        # === Monthly Token Usage ===
        monthly_stats = db.query(
            func.sum(UserTokenUsage.tokens_used).label("total_tokens"),
            func.sum(UserTokenUsage.requests_count).label("total_requests"),
            func.count(UserTokenUsage.id).label("usage_count")
        ).filter(
            UserTokenUsage.period_start == period_start,
            UserTokenUsage.day.is_(None)  # Monthly aggregate rows
        ).first()

        # === Daily Token Usage ===
        daily_stats = db.query(
            func.sum(UserTokenUsage.tokens_used).label("total_tokens"),
            func.sum(UserTokenUsage.requests_count).label("total_requests")
        ).filter(
            UserTokenUsage.period_start == period_start,
            UserTokenUsage.day == today
        ).first()

        # === Tier rows ===
        free_tier = db.query(SubscriptionTier).filter(SubscriptionTier.name == "free").first()
        paid_tier = db.query(SubscriptionTier).filter(SubscriptionTier.name == "paid").first()

        # === Signup funnel ===
        now = datetime.utcnow()
        signup_funnel = {
            "7d": _signup_funnel_window(db, now - timedelta(days=7)),
            "30d": _signup_funnel_window(db, now - timedelta(days=30)),
        }

        return {
            "total_users": total_users,
            "free_users": free_users,
            "paid_users": paid_users,
            "monthly_stats": monthly_stats,
            "daily_stats": daily_stats,
            "free_tier": free_tier,
            "paid_tier": paid_tier,
            "signup_funnel": signup_funnel,
        }

    stats = await asyncio.to_thread(collect_stats)
    total_users = stats["total_users"]
    free_users = stats["free_users"]
    paid_users = stats["paid_users"]
    monthly_stats = stats["monthly_stats"]
    daily_stats = stats["daily_stats"]
    free_tier = stats["free_tier"]
    paid_tier = stats["paid_tier"]

    total_tokens_month = monthly_stats.total_tokens or 0
    total_requests_month = monthly_stats.total_requests or 0
    avg_tokens_month = (total_tokens_month / total_users) if total_users > 0 else 0

    total_tokens_today = daily_stats.total_tokens or 0
    total_requests_today = daily_stats.total_requests or 0
    avg_tokens_today = (total_tokens_today / total_users) if total_users > 0 else 0

    if not free_tier or not paid_tier:
        raise HTTPException(status_code=500, detail="Subscription tiers not found")

    # Calculate weighted average monthly remaining
    free_monthly_remaining = free_tier.monthly_token_limit - (total_tokens_month / max(free_users, 1))
    paid_monthly_remaining = paid_tier.monthly_token_limit - (total_tokens_month / max(paid_users, 1))
    avg_tokens_remaining_month = (
        (free_users * free_monthly_remaining + paid_users * paid_monthly_remaining) /
        max(total_users, 1)
    )

    # Calculate weighted average daily remaining
    free_daily_remaining = free_tier.daily_token_limit - (total_tokens_today / max(free_users, 1))
    paid_daily_remaining = paid_tier.daily_token_limit - (total_tokens_today / max(paid_users, 1))
    avg_tokens_remaining_today = (
        (free_users * free_daily_remaining + paid_users * paid_daily_remaining) /
        max(total_users, 1)
    )

    # === Tier Limits ===
    tier_limits = {
        "free": {
            "daily_limit": free_tier.daily_token_limit,
            "monthly_limit": free_tier.monthly_token_limit,
        },
        "paid": {
            "daily_limit": paid_tier.daily_token_limit,
            "monthly_limit": paid_tier.monthly_token_limit,
        }
    }

    return AdminStatsResponse(
        total_users=total_users,
        free_users=free_users,
        paid_users=paid_users,
        total_tokens_used_this_month=total_tokens_month,
        total_requests_this_month=total_requests_month,
        avg_tokens_per_user_this_month=avg_tokens_month,
        avg_tokens_remaining_this_month=max(0, avg_tokens_remaining_month),
        total_tokens_used_today=total_tokens_today,
        total_requests_today=total_requests_today,
        avg_tokens_per_user_today=avg_tokens_today,
        avg_tokens_remaining_today=max(0, avg_tokens_remaining_today),
        tier_limits=tier_limits,
        signup_funnel=stats["signup_funnel"],
    )
