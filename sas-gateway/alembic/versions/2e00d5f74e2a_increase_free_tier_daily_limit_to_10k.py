"""increase_free_tier_daily_limit_to_10k

Revision ID: 2e00d5f74e2a
Revises: 003
Create Date: 2025-11-13 13:02:13.518319

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = '2e00d5f74e2a'
down_revision: Union[str, Sequence[str], None] = '003'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Increase free tier daily token limit from 5,000 to 10,000 for development."""
    op.execute("""
        UPDATE subscription_tiers
        SET daily_token_limit = 10000
        WHERE name = 'free';
    """)


def downgrade() -> None:
    """Revert free tier daily token limit back to 5,000."""
    op.execute("""
        UPDATE subscription_tiers
        SET daily_token_limit = 5000
        WHERE name = 'free';
    """)
