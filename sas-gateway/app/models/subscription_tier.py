from datetime import datetime
from sqlalchemy import String, BigInteger, DateTime, Integer
from sqlalchemy.orm import Mapped, mapped_column, relationship
from app.models.base import Base


class SubscriptionTier(Base):
    """
    Subscription tier model with configurable token limits.
    Defines different plan levels (free, paid, etc.).
    """
    __tablename__ = "subscription_tiers"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    name: Mapped[str] = mapped_column(
        String(50), unique=True, index=True, nullable=False
    )  # 'free', 'paid'
    display_name: Mapped[str] = mapped_column(
        String(100), nullable=False
    )  # 'Free', 'Paid'
    daily_token_limit: Mapped[int] = mapped_column(
        BigInteger, nullable=False
    )  # Daily token limit
    monthly_token_limit: Mapped[int] = mapped_column(
        BigInteger, nullable=False
    )  # Monthly token limit
    daily_audio_generation_limit: Mapped[int] = mapped_column(
        BigInteger, nullable=False, default=5
    )  # Daily audio generation limit (count of 30s clips)
    monthly_audio_generation_limit: Mapped[int] = mapped_column(
        BigInteger, nullable=False, default=50
    )  # Monthly audio generation limit (count of 30s clips)
    arranger_storage_bytes_limit: Mapped[int] = mapped_column(
        BigInteger, nullable=False, default=2_147_483_648
    )  # Total arranger object storage per user (bundles + drafts)
    arranger_max_bundle_bytes: Mapped[int] = mapped_column(
        BigInteger, nullable=False, default=1_073_741_824
    )  # Max bytes a single Freeze & Push may declare
    arranger_max_projects: Mapped[int] = mapped_column(
        Integer, nullable=False, default=10
    )  # Max arranger-connected projects
    arranger_renders_per_day: Mapped[int] = mapped_column(
        Integer, nullable=False, default=20
    )  # Draft render jobs per UTC day
    created_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, onupdate=datetime.utcnow, nullable=False
    )

    def __repr__(self) -> str:
        return f"<SubscriptionTier(name={self.name}, daily_tokens={self.daily_token_limit}, monthly_tokens={self.monthly_token_limit}, daily_audio={self.daily_audio_generation_limit}, monthly_audio={self.monthly_audio_generation_limit})>"
