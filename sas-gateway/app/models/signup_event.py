"""
SignupEvent model — permanent record of every step in the signup funnel.

This is an append-only audit log. Each row represents one observable moment in
a user's journey from OAuth callback through successful user creation in the
gateway. We persist these in addition to firing GA4 events because:

1. GA4 sampling and retention can drop low-volume events.
2. Joining funnel_id back to a real `users.id` requires SQL we own.
3. Investigating "what error did this specific user hit?" needs raw rows, not
   aggregated reports.

The table is intentionally schema-light: `event_type` is a free-form string
(see `app.services.signup_event_service.EventType` for the canonical set) and
`metadata` is a JSON column for anything event-specific.
"""
from datetime import datetime
from typing import Optional
from uuid import UUID, uuid4

from sqlalchemy import String, DateTime, Uuid, ForeignKey, JSON, Index
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base


class SignupEvent(Base):
    """Append-only signup funnel audit log. See module docstring."""

    __tablename__ = "signup_events"

    id: Mapped[UUID] = mapped_column(Uuid, primary_key=True, default=uuid4)

    # Cross-surface correlation key minted by the microsite (or by the app on
    # first launch if the microsite hop didn't survive). Nullable because
    # gateway events can arrive without one (e.g., user installed the .dmg
    # via a path that bypassed the download button).
    funnel_id: Mapped[Optional[str]] = mapped_column(String(64), nullable=True)

    # Resolved user — null for events that fire BEFORE the user record is
    # created (e.g., auth_callback_received) or for error events that never
    # reached the upsert.
    user_id: Mapped[Optional[UUID]] = mapped_column(
        Uuid, ForeignKey("users.id", ondelete="SET NULL"), nullable=True
    )

    # Canonical event type strings live in signup_event_service.EventType.
    event_type: Mapped[str] = mapped_column(String(64), nullable=False)

    # Stable error code for the event_type — populated only on *_error rows.
    error_code: Mapped[Optional[str]] = mapped_column(String(64), nullable=True)

    # Captured for forensic / abuse investigation. Both nullable because some
    # events fire from internal code paths without a request context.
    client_ip: Mapped[Optional[str]] = mapped_column(String(45), nullable=True)
    user_agent: Mapped[Optional[str]] = mapped_column(String(512), nullable=True)

    # Free-form structured payload (clerk_user_id_hash, plan, etc.).
    event_metadata: Mapped[Optional[dict]] = mapped_column("metadata", JSON, nullable=True)

    created_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, nullable=False
    )

    __table_args__ = (
        Index("ix_signup_events_funnel_id", "funnel_id"),
        Index("ix_signup_events_event_type_created", "event_type", "created_at"),
    )

    def __repr__(self) -> str:
        return f"<SignupEvent(id={self.id}, type={self.event_type}, funnel_id={self.funnel_id})>"
