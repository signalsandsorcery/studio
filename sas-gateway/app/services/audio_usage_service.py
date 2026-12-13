"""
Audio generation usage service for tracking and enforcing user audio generation limits.
Handles both daily and monthly usage tracking with UTC-based periods.
"""
from datetime import datetime, date
from typing import Optional, Tuple, Union
from uuid import UUID
from sqlalchemy.orm import Session
from sqlalchemy import update
from fastapi import HTTPException

from app.models.user import User
from app.models.user_audio_usage import UserAudioUsage
from app.models.subscription_tier import SubscriptionTier
from app.services.token_usage_service import is_super_admin


def get_current_period_start() -> date:
    """Get the first day of the current month (UTC)."""
    now = datetime.utcnow()
    return date(year=now.year, month=now.month, day=1)


def get_current_day() -> date:
    """Get the current day (UTC)."""
    return datetime.utcnow().date()


def get_or_create_audio_usage_row(
    db: Session,
    user_id: UUID,
    period_start: date,
    day: Optional[date] = None,
) -> UserAudioUsage:
    """
    Get or create an audio usage row for a specific user and period.

    This function handles concurrent creation attempts by catching integrity
    errors and re-fetching the row that was created by another transaction.

    Args:
        db: Database session
        user_id: User UUID
        period_start: First day of the month
        day: Specific day for daily tracking (None for monthly aggregate)

    Returns:
        UserAudioUsage instance
    """
    from sqlalchemy.exc import IntegrityError

    usage_row = db.query(UserAudioUsage).filter(
        UserAudioUsage.user_id == user_id,
        UserAudioUsage.period_start == period_start,
        UserAudioUsage.day == day,
    ).first()

    if usage_row:
        return usage_row

    # Try to create new usage row
    try:
        usage_row = UserAudioUsage(
            user_id=user_id,
            period_start=period_start,
            day=day,
            generations_used=0,
            requests_count=0,
        )
        db.add(usage_row)
        db.flush()
        return usage_row
    except IntegrityError:
        # Another transaction created the row - rollback and fetch it
        db.rollback()
        usage_row = db.query(UserAudioUsage).filter(
            UserAudioUsage.user_id == user_id,
            UserAudioUsage.period_start == period_start,
            UserAudioUsage.day == day,
        ).first()
        if usage_row:
            return usage_row
        # If still not found, re-raise the error
        raise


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


def check_audio_limits(
    db: Session,
    user: User,
    estimated_generations: int = 1,
) -> tuple[UserAudioUsage, UserAudioUsage, SubscriptionTier]:
    """
    Check if user has sufficient audio generations available for their subscription tier.

    Args:
        db: Database session
        user: User instance
        estimated_generations: Number of generations requested (default 1)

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
    daily_usage = get_or_create_audio_usage_row(db, user.id, period_start, today)
    monthly_usage = get_or_create_audio_usage_row(db, user.id, period_start, None)

    # Super admins have unlimited access - skip limit checks
    if is_super_admin(user):
        return daily_usage, monthly_usage, tier

    # Check monthly limit (hard limit)
    if monthly_usage.generations_used >= tier.monthly_audio_generation_limit:
        raise HTTPException(
            status_code=429,
            detail={
                "error": "monthly_audio_limit_exceeded",
                "message": f"Monthly audio generation quota exceeded for your {tier.display_name} plan.",
                "tier": tier.display_name,
                "monthly_used": monthly_usage.generations_used,
                "monthly_limit": tier.monthly_audio_generation_limit,
            }
        )

    # Check daily limit (hard limit)
    if daily_usage.generations_used >= tier.daily_audio_generation_limit:
        raise HTTPException(
            status_code=429,
            detail={
                "error": "daily_audio_limit_exceeded",
                "message": f"Daily audio generation quota exceeded for your {tier.display_name} plan. Resets at midnight UTC.",
                "tier": tier.display_name,
                "daily_used": daily_usage.generations_used,
                "daily_limit": tier.daily_audio_generation_limit,
                "monthly_used": monthly_usage.generations_used,
                "monthly_limit": tier.monthly_audio_generation_limit,
            }
        )

    return daily_usage, monthly_usage, tier


def reserve_audio_generation(
    db: Session,
    user: User,
) -> Tuple[bool, Union[dict, SubscriptionTier]]:
    """
    Atomically reserve an audio generation slot using SQL UPDATE with WHERE clause.

    This function prevents race conditions by combining the limit check and usage
    increment into a single atomic database operation. The UPDATE only succeeds
    if the current usage is below the limit.

    Args:
        db: Database session
        user: User instance

    Returns:
        Tuple of (success, tier_or_error_detail):
        - If success=True: (True, SubscriptionTier)
        - If success=False: (False, error_detail_dict)
    """
    # Get subscription tier
    tier = get_subscription_tier(db, user.plan)

    # Get current period
    period_start = get_current_period_start()
    today = get_current_day()

    # Ensure usage rows exist (creates with 0 if not present)
    daily_usage = get_or_create_audio_usage_row(db, user.id, period_start, today)
    monthly_usage = get_or_create_audio_usage_row(db, user.id, period_start, None)
    db.flush()  # Ensure rows are persisted before atomic update

    # Super admins have unlimited access - just record usage without limit checks
    if is_super_admin(user):
        daily_usage.generations_used += 1
        daily_usage.requests_count += 1
        daily_usage.updated_at = datetime.utcnow()
        monthly_usage.generations_used += 1
        monthly_usage.requests_count += 1
        monthly_usage.updated_at = datetime.utcnow()
        db.commit()
        return True, tier

    # First check monthly limit with atomic increment
    # The WHERE clause ensures we only increment if under the limit
    monthly_result = db.execute(
        update(UserAudioUsage)
        .where(
            UserAudioUsage.id == monthly_usage.id,
            UserAudioUsage.generations_used < tier.monthly_audio_generation_limit
        )
        .values(
            generations_used=UserAudioUsage.generations_used + 1,
            requests_count=UserAudioUsage.requests_count + 1,
            updated_at=datetime.utcnow()
        )
    )

    if monthly_result.rowcount == 0:
        # Monthly limit exceeded - rollback and return error
        db.rollback()
        return False, {
            "error": "monthly_audio_limit_exceeded",
            "message": f"Monthly audio generation quota exceeded for your {tier.display_name} plan.",
            "tier": tier.display_name,
            "monthly_used": monthly_usage.generations_used,
            "monthly_limit": tier.monthly_audio_generation_limit,
        }

    # Now check daily limit with atomic increment
    daily_result = db.execute(
        update(UserAudioUsage)
        .where(
            UserAudioUsage.id == daily_usage.id,
            UserAudioUsage.generations_used < tier.daily_audio_generation_limit
        )
        .values(
            generations_used=UserAudioUsage.generations_used + 1,
            requests_count=UserAudioUsage.requests_count + 1,
            updated_at=datetime.utcnow()
        )
    )

    if daily_result.rowcount == 0:
        # Daily limit exceeded - rollback (including monthly increment) and return error
        db.rollback()
        return False, {
            "error": "daily_audio_limit_exceeded",
            "message": f"Daily audio generation quota exceeded for your {tier.display_name} plan. Resets at midnight UTC.",
            "tier": tier.display_name,
            "daily_used": daily_usage.generations_used,
            "daily_limit": tier.daily_audio_generation_limit,
            "monthly_used": monthly_usage.generations_used,
            "monthly_limit": tier.monthly_audio_generation_limit,
        }

    # Both updates succeeded - commit the transaction
    db.commit()
    return True, tier


def record_audio_usage(
    db: Session,
    daily_usage: UserAudioUsage,
    monthly_usage: UserAudioUsage,
    generations_count: int = 1,
) -> None:
    """
    Record audio generation usage for both daily and monthly tracking.

    Args:
        db: Database session
        daily_usage: Daily usage row
        monthly_usage: Monthly usage row
        generations_count: Number of audio generations consumed (default 1)
    """
    # Update daily usage
    daily_usage.generations_used += generations_count
    daily_usage.requests_count += 1
    daily_usage.updated_at = datetime.utcnow()

    # Update monthly usage
    monthly_usage.generations_used += generations_count
    monthly_usage.requests_count += 1
    monthly_usage.updated_at = datetime.utcnow()

    # Commit changes
    db.commit()


def get_user_audio_usage_info(
    db: Session,
    user: User,
) -> dict:
    """
    Get current audio usage information for a user.

    Args:
        db: Database session
        user: User instance

    Returns:
        Dictionary with audio usage information
    """
    # Get subscription tier
    tier = get_subscription_tier(db, user.plan)

    # Get current period
    period_start = get_current_period_start()
    today = get_current_day()

    # Get or create usage rows
    daily_usage = get_or_create_audio_usage_row(db, user.id, period_start, today)
    monthly_usage = get_or_create_audio_usage_row(db, user.id, period_start, None)

    return {
        "tier": tier.name,
        "tier_display_name": tier.display_name,
        "daily_used": daily_usage.generations_used,
        "daily_limit": tier.daily_audio_generation_limit,
        "daily_remaining": max(0, tier.daily_audio_generation_limit - daily_usage.generations_used),
        "monthly_used": monthly_usage.generations_used,
        "monthly_limit": tier.monthly_audio_generation_limit,
        "monthly_remaining": max(0, tier.monthly_audio_generation_limit - monthly_usage.generations_used),
        "daily_requests": daily_usage.requests_count,
        "monthly_requests": monthly_usage.requests_count,
    }
