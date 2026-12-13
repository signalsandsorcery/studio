"""increase_paid_tier_daily_limit_to_100k

Revision ID: ef43d0d60109
Revises: 2e00d5f74e2a
Create Date: 2025-11-13 15:28:26.394990

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = 'ef43d0d60109'
down_revision: Union[str, Sequence[str], None] = '2e00d5f74e2a'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    """Increase paid tier daily token limit from 20,000 to 100,000 for development."""
    op.execute("""
        UPDATE subscription_tiers
        SET daily_token_limit = 100000
        WHERE name = 'paid';
    """)


def downgrade() -> None:
    """Revert paid tier daily token limit back to 20,000."""
    op.execute("""
        UPDATE subscription_tiers
        SET daily_token_limit = 20000
        WHERE name = 'paid';
    """)
