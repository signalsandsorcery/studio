"""double_free_tier_limits

Revision ID: 005
Revises: 004
Create Date: 2026-02-11 12:00:00

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = '005'
down_revision: Union[str, None] = '004'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Double free tier limits: 100k daily / 3M monthly."""
    op.execute("""
        UPDATE subscription_tiers
        SET daily_token_limit = 100000,
            monthly_token_limit = 3000000
        WHERE name = 'free';
    """)


def downgrade() -> None:
    """Revert free tier limits: 50k daily / 1.5M monthly."""
    op.execute("""
        UPDATE subscription_tiers
        SET daily_token_limit = 50000,
            monthly_token_limit = 1500000
        WHERE name = 'free';
    """)
