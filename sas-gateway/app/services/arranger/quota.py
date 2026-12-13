"""
Arranger quota enforcement: storage bytes (atomic reserve/commit/release) and
daily render counts. Follows the audio_usage_service atomic-conditional-UPDATE
pattern; storage uses a single row per user (PK user_id) so no sentinel rows
or NULL-day uniqueness hazards exist.
"""
from datetime import datetime
from typing import Optional, Tuple, Union

from sqlalchemy import update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.models.arranger import UserArrangerStorage, UserArrangerUsage
from app.models.subscription_tier import SubscriptionTier
from app.models.user import User
from app.services.audio_usage_service import get_current_day, get_subscription_tier
from app.services.token_usage_service import is_super_admin


def get_or_create_storage_row(db: Session, user_id) -> UserArrangerStorage:
    row = db.get(UserArrangerStorage, user_id)
    if row:
        return row
    try:
        row = UserArrangerStorage(user_id=user_id, bytes_used=0, bytes_reserved=0)
        db.add(row)
        db.flush()
        return row
    except IntegrityError:
        db.rollback()
        row = db.get(UserArrangerStorage, user_id)
        if row:
            return row
        raise


def reserve_storage_bytes(
    db: Session, user: User, delta_bytes: int
) -> Tuple[bool, Union[SubscriptionTier, dict]]:
    """Atomically reserve delta_bytes against the user's storage limit.

    Returns (True, tier) or (False, error_detail). Commits on success.
    """
    tier = get_subscription_tier(db, user.plan)
    row = get_or_create_storage_row(db, user.id)
    # Persist the row BEFORE the conditional update: a failed reserve rolls the
    # transaction back, and a same-transaction INSERT would vanish with it.
    db.commit()

    if delta_bytes <= 0 or is_super_admin(user):
        if delta_bytes > 0:
            row.bytes_reserved += delta_bytes
            row.updated_at = datetime.utcnow()
        db.commit()
        return True, tier

    limit = tier.arranger_storage_bytes_limit
    result = db.execute(
        update(UserArrangerStorage)
        .where(
            UserArrangerStorage.user_id == user.id,
            UserArrangerStorage.bytes_used
            + UserArrangerStorage.bytes_reserved
            + delta_bytes
            <= limit,
        )
        .values(
            bytes_reserved=UserArrangerStorage.bytes_reserved + delta_bytes,
            updated_at=datetime.utcnow(),
        )
    )
    if result.rowcount == 0:
        db.rollback()
        row = db.get(UserArrangerStorage, user.id)
        return False, {
            "error": "arranger_storage_limit_exceeded",
            "message": (
                f"Arranger storage quota exceeded for your {tier.display_name} plan. "
                "Delete a project or old pushes to free space."
            ),
            "tier": tier.display_name,
            "bytes_used": row.bytes_used,
            "bytes_reserved": row.bytes_reserved,
            "bytes_requested": delta_bytes,
            "bytes_limit": limit,
        }
    db.commit()
    return True, tier


def commit_storage_bytes(
    db: Session, user_id, actual_new_bytes: int, release_reserved_bytes: int
) -> None:
    """Move a finished push's reservation into used bytes (no commit — caller's
    transaction owns it)."""
    row = get_or_create_storage_row(db, user_id)
    row.bytes_used += max(0, actual_new_bytes)
    row.bytes_reserved = max(0, row.bytes_reserved - max(0, release_reserved_bytes))
    row.updated_at = datetime.utcnow()


def release_storage_bytes(db: Session, user_id, release_reserved_bytes: int) -> None:
    """Release a reservation without committing bytes (expired/failed push)."""
    row = get_or_create_storage_row(db, user_id)
    row.bytes_reserved = max(0, row.bytes_reserved - max(0, release_reserved_bytes))
    row.updated_at = datetime.utcnow()


def release_used_bytes(db: Session, user_id, freed_bytes: int) -> None:
    """Return freed bytes after a project deletion (no commit)."""
    row = get_or_create_storage_row(db, user_id)
    row.bytes_used = max(0, row.bytes_used - max(0, freed_bytes))
    row.updated_at = datetime.utcnow()


def _get_or_create_render_row(db: Session, user_id) -> UserArrangerUsage:
    day = get_current_day()
    row = (
        db.query(UserArrangerUsage)
        .filter(UserArrangerUsage.user_id == user_id, UserArrangerUsage.day == day)
        .first()
    )
    if row:
        return row
    try:
        row = UserArrangerUsage(user_id=user_id, day=day, renders_used=0)
        db.add(row)
        db.flush()
        return row
    except IntegrityError:
        db.rollback()
        row = (
            db.query(UserArrangerUsage)
            .filter(UserArrangerUsage.user_id == user_id, UserArrangerUsage.day == day)
            .first()
        )
        if row:
            return row
        raise


def reserve_render(
    db: Session, user: User
) -> Tuple[bool, Union[SubscriptionTier, dict]]:
    """Atomically reserve one render-job slot for today (UTC). Commits on success."""
    tier = get_subscription_tier(db, user.plan)
    row = _get_or_create_render_row(db, user.id)
    db.commit()  # persist before the conditional update (see reserve_storage_bytes)

    if is_super_admin(user):
        row.renders_used += 1
        row.updated_at = datetime.utcnow()
        db.commit()
        return True, tier

    result = db.execute(
        update(UserArrangerUsage)
        .where(
            UserArrangerUsage.id == row.id,
            UserArrangerUsage.renders_used < tier.arranger_renders_per_day,
        )
        .values(
            renders_used=UserArrangerUsage.renders_used + 1,
            updated_at=datetime.utcnow(),
        )
    )
    if result.rowcount == 0:
        db.rollback()
        row = _get_or_create_render_row(db, user.id)
        return False, {
            "error": "arranger_render_limit_exceeded",
            "message": (
                f"Daily arrangement render quota exceeded for your {tier.display_name} "
                "plan. Resets at midnight UTC."
            ),
            "tier": tier.display_name,
            "daily_used": row.renders_used,
            "daily_limit": tier.arranger_renders_per_day,
        }
    db.commit()
    return True, tier
