from datetime import datetime, date
from typing import Optional
from uuid import UUID
from sqlalchemy import BigInteger, Date, DateTime, Integer, ForeignKey, Uuid, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column, relationship
from app.models.base import Base


class UserAudioUsage(Base):
    """
    Audio generation usage tracking per user.
    Tracks both daily and monthly usage with UTC-based periods.
    """
    __tablename__ = "user_audio_usage"
    __table_args__ = (
        UniqueConstraint('user_id', 'period_start', 'day', name='uq_user_audio_period_day'),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[UUID] = mapped_column(
        Uuid, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    period_start: Mapped[date] = mapped_column(
        Date, nullable=False, index=True
    )  # First day of month (YYYY-MM-01)
    day: Mapped[Optional[date]] = mapped_column(
        Date, nullable=True, index=True
    )  # Specific day for daily tracking, NULL for monthly aggregate
    generations_used: Mapped[int] = mapped_column(
        BigInteger, default=0, nullable=False
    )  # Count of audio generations (each is 30 seconds)
    requests_count: Mapped[int] = mapped_column(
        BigInteger, default=0, nullable=False
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, onupdate=datetime.utcnow, nullable=False
    )

    # Relationship
    user: Mapped["User"] = relationship("User", back_populates="audio_usage")

    def __repr__(self) -> str:
        day_str = self.day.isoformat() if self.day else "monthly"
        return f"<UserAudioUsage(user_id={self.user_id}, {day_str}, generations={self.generations_used})>"
