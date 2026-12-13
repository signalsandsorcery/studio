"""
Token usage service for tracking and enforcing user token limits.
Handles both daily and monthly usage tracking with UTC-based periods.
"""
from datetime import datetime, date
from typing import Optional
from uuid import UUID
from sqlalchemy import update
from sqlalchemy.orm import Session
from fastapi import HTTPException

from app.models.user import User
from app.models.user_token_usage import UserTokenUsage
from app.models.subscription_tier import SubscriptionTier
from app.constants import SUPER_ADMIN_EMAILS


def is_super_admin(user: User) -> bool:
    """Check if user is a super admin with unlimited access."""
    return user.email and user.email.lower() in [e.lower() for e in SUPER_ADMIN_EMAILS]


def get_current_period_start() -> date:
    """Get the first day of the current month (UTC)."""
    now = datetime.utcnow()
    return date(year=now.year, month=now.month, day=1)


def get_current_day() -> date:
    """Get the current day (UTC)."""
    return datetime.utcnow().date()


def get_or_create_usage_row(
    db: Session,
    user_id: UUID,
    period_start: date,
    day: Optional[date] = None,
) -> UserTokenUsage:
    """
    Get or create a token usage row for a specific user and period.

    Args:
        db: Database session
        user_id: User UUID
        period_start: First day of the month
        day: Specific day for daily tracking (None for monthly aggregate)

    Returns:
        UserTokenUsage instance
    """
    usage_row = db.query(UserTokenUsage).filter(
        UserTokenUsage.user_id == user_id,
        UserTokenUsage.period_start == period_start,
        UserTokenUsage.day == day,
    ).first()

    if usage_row:
        return usage_row

    # Create new usage row
    usage_row = UserTokenUsage(
        user_id=user_id,
        period_start=period_start,
        day=day,
        tokens_used=0,
        requests_count=0,
    )
    db.add(usage_row)
    db.flush()
    return usage_row


def get_subscription_tier(db: Session, tier_name: str) -> SubscriptionTier:
    """
    Get subscription tier by name.

    Args:
        db: Database session
        tier_name: Tier name (e.g., 'free', 'paid')

    Returns:
        SubscriptionTier instance

    Raises:
        HTTPException: If tier not found
    """
    tier = db.query(SubscriptionTier).filter(
        SubscriptionTier.name == tier_name
    ).first()

    if not tier:
        raise HTTPException(status_code=500, detail=f"Subscription tier '{tier_name}' not found")

    return tier


def check_token_limits(
    db: Session,
    user: User,
    estimated_tokens: int = 0,
) -> tuple[UserTokenUsage, UserTokenUsage, SubscriptionTier]:
    """
    Check if user has sufficient tokens available for their subscription tier.

    Args:
        db: Database session
        user: User instance
        estimated_tokens: Estimated tokens for the request (optional, for pre-check)

    Returns:
        Tuple of (daily_usage, monthly_usage, tier)

    Raises:
        HTTPException: If user has exceeded daily or monthly limits (429)
    """
    # Get subscription tier
    tier = get_subscription_tier(db, user.plan)

    # Get current period
    period_start = get_current_period_start()
    today = get_current_day()

    # Get or create usage rows
    daily_usage = get_or_create_usage_row(db, user.id, period_start, today)
    monthly_usage = get_or_create_usage_row(db, user.id, period_start, None)

    # Super admins have unlimited access - skip limit checks
    if is_super_admin(user):
        return daily_usage, monthly_usage, tier

    # Check monthly limit (hard limit)
    if monthly_usage.tokens_used >= tier.monthly_token_limit:
        raise HTTPException(
            status_code=429,
            detail={
                "error": "monthly_limit_exceeded",
                "message": f"Monthly token quota exceeded for your {tier.display_name} plan.",
                "tier": tier.display_name,
                "monthly_used": monthly_usage.tokens_used,
                "monthly_limit": tier.monthly_token_limit,
            }
        )

    # Check daily limit (hard limit)
    if daily_usage.tokens_used >= tier.daily_token_limit:
        raise HTTPException(
            status_code=429,
            detail={
                "error": "daily_limit_exceeded",
                "message": f"Daily token quota exceeded for your {tier.display_name} plan. Resets at midnight UTC.",
                "tier": tier.display_name,
                "daily_used": daily_usage.tokens_used,
                "daily_limit": tier.daily_token_limit,
                "monthly_used": monthly_usage.tokens_used,
                "monthly_limit": tier.monthly_token_limit,
            }
        )

    return daily_usage, monthly_usage, tier


def record_token_usage(
    db: Session,
    daily_usage: UserTokenUsage,
    monthly_usage: UserTokenUsage,
    tokens_used: int,
) -> None:
    """
    Record token usage for both daily and monthly tracking.

    Args:
        db: Database session
        daily_usage: Daily usage row
        monthly_usage: Monthly usage row
        tokens_used: Number of tokens consumed
    """
    # Atomic DB-side increment (UPDATE ... SET col = col + :n) rather than a
    # read-modify-write on the ORM objects. Two concurrent requests for the same
    # user would otherwise each read the same value, add their tokens, and
    # commit — losing one update and silently UNDERcounting usage, letting the
    # user exceed their budget. The passed rows may be stale; incrementing at the
    # DB applies against the committed value regardless. (The proxies re-query
    # usage for the response after this, so the stale ORM rows are not read.)
    now = datetime.utcnow()
    for usage_row in (daily_usage, monthly_usage):
        db.execute(
            update(UserTokenUsage)
            .where(UserTokenUsage.id == usage_row.id)
            .values(
                tokens_used=UserTokenUsage.tokens_used + tokens_used,
                requests_count=UserTokenUsage.requests_count + 1,
                updated_at=now,
            )
            .execution_options(synchronize_session=False)
        )

    # Commit changes
    db.commit()


def get_user_usage_info(
    db: Session,
    user: User,
) -> dict:
    """
    Get current usage information for a user.

    Args:
        db: Database session
        user: User instance

    Returns:
        Dictionary with usage information
    """
    # Get subscription tier
    tier = get_subscription_tier(db, user.plan)

    # Get current period
    period_start = get_current_period_start()
    today = get_current_day()

    # Get or create usage rows
    daily_usage = get_or_create_usage_row(db, user.id, period_start, today)
    monthly_usage = get_or_create_usage_row(db, user.id, period_start, None)

    return {
        "tier": tier.name,
        "tier_display_name": tier.display_name,
        "daily_used": daily_usage.tokens_used,
        "daily_limit": tier.daily_token_limit,
        "daily_remaining": max(0, tier.daily_token_limit - daily_usage.tokens_used),
        "monthly_used": monthly_usage.tokens_used,
        "monthly_limit": tier.monthly_token_limit,
        "monthly_remaining": max(0, tier.monthly_token_limit - monthly_usage.tokens_used),
        "daily_requests": daily_usage.requests_count,
        "monthly_requests": monthly_usage.requests_count,
    }
