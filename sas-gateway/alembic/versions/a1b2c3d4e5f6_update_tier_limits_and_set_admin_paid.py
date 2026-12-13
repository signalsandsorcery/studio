"""update_tier_limits_and_set_admin_paid

Revision ID: a1b2c3d4e5f6
Revises: ef43d0d60109
Create Date: 2025-01-17 00:00:00.000000

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = 'a1b2c3d4e5f6'
down_revision: Union[str, Sequence[str], None] = 'ef43d0d60109'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """
    Update tier limits:
    - Free tier: 24,000 daily / 720,000 monthly tokens
    - Paid tier: 150,000 daily / 4,500,000 monthly tokens
    """
    # Update free tier limits
    op.execute("""
        UPDATE subscription_tiers
        SET daily_token_limit = 24000,
            monthly_token_limit = 720000
        WHERE name = 'free';
    """)

    # Update paid tier limits
    op.execute("""
        UPDATE subscription_tiers
        SET daily_token_limit = 150000,
            monthly_token_limit = 4500000
        WHERE name = 'paid';
    """)


def downgrade() -> None:
    """
    Revert tier limits:
    - Free tier: back to 5,000 daily / 150,000 monthly
    - Paid tier: back to 100,000 daily / 600,000 monthly (latest known values)
    """
    # Revert free tier limits
    op.execute("""
        UPDATE subscription_tiers
        SET daily_token_limit = 5000,
            monthly_token_limit = 150000
        WHERE name = 'free';
    """)

    # Revert paid tier limits
    op.execute("""
        UPDATE subscription_tiers
        SET daily_token_limit = 100000,
            monthly_token_limit = 600000
        WHERE name = 'paid';
    """)
