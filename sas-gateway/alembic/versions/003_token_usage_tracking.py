"""token usage tracking

Revision ID: 003
Revises: 002
Create Date: 2025-11-12 10:00:00

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision: str = '003'
down_revision: Union[str, None] = '002'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    # Create subscription_tiers table
    op.create_table(
        'subscription_tiers',
        sa.Column('id', sa.Integer(), nullable=False),
        sa.Column('name', sa.String(length=50), nullable=False),
        sa.Column('display_name', sa.String(length=100), nullable=False),
        sa.Column('daily_token_limit', sa.BigInteger(), nullable=False),
        sa.Column('monthly_token_limit', sa.BigInteger(), nullable=False),
        sa.Column('created_at', sa.DateTime(), nullable=False, server_default=sa.text('now()')),
        sa.Column('updated_at', sa.DateTime(), nullable=False, server_default=sa.text('now()')),
        sa.PrimaryKeyConstraint('id')
    )
    op.create_index(op.f('ix_subscription_tiers_name'), 'subscription_tiers', ['name'], unique=True)

    # Create user_token_usage table
    op.create_table(
        'user_token_usage',
        sa.Column('id', sa.Integer(), nullable=False),
        sa.Column('user_id', postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column('period_start', sa.Date(), nullable=False),
        sa.Column('day', sa.Date(), nullable=True),
        sa.Column('tokens_used', sa.BigInteger(), nullable=False, server_default='0'),
        sa.Column('requests_count', sa.BigInteger(), nullable=False, server_default='0'),
        sa.Column('created_at', sa.DateTime(), nullable=False, server_default=sa.text('now()')),
        sa.Column('updated_at', sa.DateTime(), nullable=False, server_default=sa.text('now()')),
        sa.ForeignKeyConstraint(['user_id'], ['users.id'], ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('id'),
        sa.UniqueConstraint('user_id', 'period_start', 'day', name='uq_user_period_day')
    )
    op.create_index(op.f('ix_user_token_usage_user_id'), 'user_token_usage', ['user_id'])
    op.create_index(op.f('ix_user_token_usage_period_day'), 'user_token_usage', ['period_start', 'day'])

    # Seed subscription tiers
    # Free tier: 5,000 tokens/day, 150,000 tokens/month
    # Paid tier: 20,000 tokens/day, 600,000 tokens/month
    op.execute("""
        INSERT INTO subscription_tiers (name, display_name, daily_token_limit, monthly_token_limit)
        VALUES
            ('free', 'Free', 5000, 150000),
            ('paid', 'Paid', 20000, 600000);
    """)


def downgrade() -> None:
    # Drop tables
    op.drop_index(op.f('ix_user_token_usage_period_day'), table_name='user_token_usage')
    op.drop_index(op.f('ix_user_token_usage_user_id'), table_name='user_token_usage')
    op.drop_table('user_token_usage')

    op.drop_index(op.f('ix_subscription_tiers_name'), table_name='subscription_tiers')
    op.drop_table('subscription_tiers')
