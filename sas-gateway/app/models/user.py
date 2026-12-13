from datetime import datetime
from typing import Optional, TYPE_CHECKING
from uuid import uuid4
from sqlalchemy import String, DateTime, Uuid
from sqlalchemy.orm import Mapped, mapped_column, relationship
from app.models.base import Base

if TYPE_CHECKING:
    from app.models.user_token_usage import UserTokenUsage
    from app.models.user_audio_usage import UserAudioUsage


class User(Base):
    """
    User model for Clerk OAuth authentication.
    Users are identified by their Clerk user ID.
    """
    __tablename__ = "users"

    id: Mapped[uuid4] = mapped_column(Uuid, primary_key=True, default=uuid4)
    clerk_user_id: Mapped[str] = mapped_column(
        String(255), unique=True, index=True, nullable=False
    )
    email: Mapped[Optional[str]] = mapped_column(String(255), nullable=True)
    plan: Mapped[str] = mapped_column(
        String(50), default="free", nullable=False
    )  # 'free' or 'paid'
    status: Mapped[str] = mapped_column(
        String(50), default="active", nullable=False
    )  # 'active', 'suspended', etc.
    created_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, onupdate=datetime.utcnow, nullable=False
    )

    # Relationships
    token_usage: Mapped[list["UserTokenUsage"]] = relationship(
        "UserTokenUsage", back_populates="user", cascade="all, delete-orphan"
    )
    audio_usage: Mapped[list["UserAudioUsage"]] = relationship(
        "UserAudioUsage", back_populates="user", cascade="all, delete-orphan"
    )

    def __repr__(self) -> str:
        return f"<User(id={self.id}, clerk_user_id={self.clerk_user_id}, plan={self.plan})>"
