"""bump paid tier limits

Revision ID: 007
Revises: 006
Create Date: 2026-04-07 13:00:00

Bump paid tier to feel "basically unlimited" with a safety cap upper bound,
to coincide with enabling Clerk Billing for paid subscriptions:

  daily_token_limit:           150_000  ->  2_000_000
  monthly_token_limit:       4_500_000  -> 50_000_000
  daily_audio_generation_limit:    20  ->         20  (unchanged)
  monthly_audio_generation_limit: 200  ->        400

The audio cap stays at 20/day; bumping monthly to 400 lets a paid user
sustain that 20/day rate across an entire active month without hitting
the rolling monthly ceiling.
"""
from typing import Sequence, Union

from alembic import op


# revision identifiers, used by Alembic.
revision: str = '007'
down_revision: Union[str, None] = '006'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Bump paid tier limits for Clerk Billing launch."""
    op.execute("""
        UPDATE subscription_tiers
        SET daily_token_limit = 2000000,
            monthly_token_limit = 50000000,
            daily_audio_generation_limit = 20,
            monthly_audio_generation_limit = 400
        WHERE name = 'paid';
    """)


def downgrade() -> None:
    """Revert paid tier limits to migration 005 / a1b2c3d4e5f6 values."""
    op.execute("""
        UPDATE subscription_tiers
        SET daily_token_limit = 150000,
            monthly_token_limit = 4500000,
            daily_audio_generation_limit = 20,
            monthly_audio_generation_limit = 200
        WHERE name = 'paid';
    """)
