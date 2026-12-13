"""increase_free_tier_daily_limit_to_50k

Revision ID: 76b154c26eb3
Revises: a1b2c3d4e5f6
Create Date: 2025-11-19 21:38:31.712695

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = '76b154c26eb3'
down_revision: Union[str, Sequence[str], None] = 'a1b2c3d4e5f6'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Increase free tier daily token limit from 24,000 to 50,000."""
    op.execute("""
        UPDATE subscription_tiers
        SET daily_token_limit = 50000,
            monthly_token_limit = 1500000
        WHERE name = 'free';
    """)


def downgrade() -> None:
    """Revert free tier daily token limit back to 24,000."""
    op.execute("""
        UPDATE subscription_tiers
        SET daily_token_limit = 24000,
            monthly_token_limit = 720000
        WHERE name = 'free';
    """)
