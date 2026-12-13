"""
Tests for token usage service.
"""
import pytest
from datetime import date, datetime
from fastapi import HTTPException

from app.services.token_usage_service import (
    get_current_period_start,
    get_current_day,
    get_or_create_usage_row,
    get_subscription_tier,
    check_token_limits,
    record_token_usage,
    get_user_usage_info,
)
from app.models.user_token_usage import UserTokenUsage


def test_get_current_period_start():
    """Test getting the first day of current month."""
    period_start = get_current_period_start()
    assert isinstance(period_start, date)
    assert period_start.day == 1


def test_get_current_day():
    """Test getting current day."""
    today = get_current_day()
    assert isinstance(today, date)


def test_get_or_create_usage_row_creates_new(db, test_user):
    """Test creating a new usage row."""
    period_start = date(2025, 11, 1)
    today = date(2025, 11, 12)

    usage_row = get_or_create_usage_row(db, test_user.id, period_start, today)

    assert usage_row is not None
    assert usage_row.user_id == test_user.id
    assert usage_row.period_start == period_start
    assert usage_row.day == today
    assert usage_row.tokens_used == 0
    assert usage_row.requests_count == 0


def test_get_or_create_usage_row_returns_existing(db, test_user):
    """Test returning existing usage row."""
    period_start = date(2025, 11, 1)
    today = date(2025, 11, 12)

    # Create first time
    usage_row1 = get_or_create_usage_row(db, test_user.id, period_start, today)
    usage_row1.tokens_used = 100
    db.commit()

    # Get again - should return same row
    usage_row2 = get_or_create_usage_row(db, test_user.id, period_start, today)

    assert usage_row1.id == usage_row2.id
    assert usage_row2.tokens_used == 100


def test_get_subscription_tier(db):
    """Test getting subscription tier by name."""
    tier = get_subscription_tier(db, "free")

    assert tier is not None
    assert tier.name == "free"
    assert tier.daily_token_limit == 5000
    assert tier.monthly_token_limit == 150000


def test_get_subscription_tier_not_found(db):
    """Test error when tier doesn't exist."""
    with pytest.raises(HTTPException) as exc_info:
        get_subscription_tier(db, "nonexistent")

    assert exc_info.value.status_code == 500
    assert "not found" in exc_info.value.detail


def test_check_token_limits_success(db, test_user):
    """Test successful token limit check."""
    daily_usage, monthly_usage, tier = check_token_limits(db, test_user)

    assert daily_usage is not None
    assert monthly_usage is not None
    assert tier.name == "free"
    assert daily_usage.tokens_used == 0
    assert monthly_usage.tokens_used == 0


def test_check_token_limits_daily_exceeded(db, test_user):
    """Test daily limit exceeded."""
    period_start = get_current_period_start()
    today = get_current_day()

    # Create usage row with tokens at limit
    usage_row = get_or_create_usage_row(db, test_user.id, period_start, today)
    usage_row.tokens_used = 5000  # Free tier daily limit
    db.commit()

    # Also create monthly usage
    get_or_create_usage_row(db, test_user.id, period_start, None)

    with pytest.raises(HTTPException) as exc_info:
        check_token_limits(db, test_user)

    assert exc_info.value.status_code == 429
    assert "daily_limit_exceeded" in str(exc_info.value.detail)


def test_check_token_limits_monthly_exceeded(db, test_user):
    """Test monthly limit exceeded."""
    period_start = get_current_period_start()
    today = get_current_day()

    # Create usage rows
    get_or_create_usage_row(db, test_user.id, period_start, today)

    monthly_usage = get_or_create_usage_row(db, test_user.id, period_start, None)
    monthly_usage.tokens_used = 150000  # Free tier monthly limit
    db.commit()

    with pytest.raises(HTTPException) as exc_info:
        check_token_limits(db, test_user)

    assert exc_info.value.status_code == 429
    assert "monthly_limit_exceeded" in str(exc_info.value.detail)


def test_record_token_usage(db, test_user):
    """Test recording token usage."""
    period_start = get_current_period_start()
    today = get_current_day()

    daily_usage = get_or_create_usage_row(db, test_user.id, period_start, today)
    monthly_usage = get_or_create_usage_row(db, test_user.id, period_start, None)

    record_token_usage(db, daily_usage, monthly_usage, 500)

    # Refresh from DB
    db.refresh(daily_usage)
    db.refresh(monthly_usage)

    assert daily_usage.tokens_used == 500
    assert daily_usage.requests_count == 1
    assert monthly_usage.tokens_used == 500
    assert monthly_usage.requests_count == 1


def test_record_token_usage_multiple_times(db, test_user):
    """Test recording token usage multiple times."""
    period_start = get_current_period_start()
    today = get_current_day()

    daily_usage = get_or_create_usage_row(db, test_user.id, period_start, today)
    monthly_usage = get_or_create_usage_row(db, test_user.id, period_start, None)

    record_token_usage(db, daily_usage, monthly_usage, 500)
    record_token_usage(db, daily_usage, monthly_usage, 300)
    record_token_usage(db, daily_usage, monthly_usage, 200)

    db.refresh(daily_usage)
    db.refresh(monthly_usage)

    assert daily_usage.tokens_used == 1000
    assert daily_usage.requests_count == 3
    assert monthly_usage.tokens_used == 1000
    assert monthly_usage.requests_count == 3


def test_get_user_usage_info(db, test_user):
    """Test getting user usage information."""
    period_start = get_current_period_start()
    today = get_current_day()

    # Create usage with some tokens
    daily_usage = get_or_create_usage_row(db, test_user.id, period_start, today)
    daily_usage.tokens_used = 1000
    daily_usage.requests_count = 5

    monthly_usage = get_or_create_usage_row(db, test_user.id, period_start, None)
    monthly_usage.tokens_used = 2500
    monthly_usage.requests_count = 10
    db.commit()

    usage_info = get_user_usage_info(db, test_user)

    assert usage_info["tier"] == "free"
    assert usage_info["tier_display_name"] == "Free"
    assert usage_info["daily_used"] == 1000
    assert usage_info["daily_limit"] == 5000
    assert usage_info["daily_remaining"] == 4000
    assert usage_info["monthly_used"] == 2500
    assert usage_info["monthly_limit"] == 150000
    assert usage_info["monthly_remaining"] == 147500
    assert usage_info["daily_requests"] == 5
    assert usage_info["monthly_requests"] == 10


def test_get_user_usage_info_paid_tier(db, paid_test_user):
    """Test getting usage info for paid tier user."""
    usage_info = get_user_usage_info(db, paid_test_user)

    assert usage_info["tier"] == "paid"
    assert usage_info["tier_display_name"] == "Paid"
    assert usage_info["daily_limit"] == 20000
    assert usage_info["monthly_limit"] == 600000
