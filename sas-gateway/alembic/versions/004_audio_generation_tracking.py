"""audio generation tracking

Revision ID: 004
Revises: 76b154c26eb3
Create Date: 2025-12-05 10:00:00

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision: str = '004'
down_revision: Union[str, None] = '76b154c26eb3'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    # Add audio generation limit columns to subscription_tiers
    op.add_column(
        'subscription_tiers',
        sa.Column('daily_audio_generation_limit', sa.BigInteger(), nullable=False, server_default='5')
    )
    op.add_column(
        'subscription_tiers',
        sa.Column('monthly_audio_generation_limit', sa.BigInteger(), nullable=False, server_default='50')
    )

    # Update tier limits with appropriate values
    # Free tier: 5 generations/day, 50/month
    # Paid tier: 20 generations/day, 200/month
    op.execute("""
        UPDATE subscription_tiers
        SET daily_audio_generation_limit = 5, monthly_audio_generation_limit = 50
        WHERE name = 'free';
    """)
    op.execute("""
        UPDATE subscription_tiers
        SET daily_audio_generation_limit = 20, monthly_audio_generation_limit = 200
        WHERE name = 'paid';
    """)

    # Create user_audio_usage table
    op.create_table(
        'user_audio_usage',
        sa.Column('id', sa.Integer(), nullable=False),
        sa.Column('user_id', postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column('period_start', sa.Date(), nullable=False),
        sa.Column('day', sa.Date(), nullable=True),
        sa.Column('generations_used', sa.BigInteger(), nullable=False, server_default='0'),
        sa.Column('requests_count', sa.BigInteger(), nullable=False, server_default='0'),
        sa.Column('created_at', sa.DateTime(), nullable=False, server_default=sa.text('now()')),
        sa.Column('updated_at', sa.DateTime(), nullable=False, server_default=sa.text('now()')),
        sa.ForeignKeyConstraint(['user_id'], ['users.id'], ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('id'),
        sa.UniqueConstraint('user_id', 'period_start', 'day', name='uq_user_audio_period_day')
    )
    op.create_index(op.f('ix_user_audio_usage_user_id'), 'user_audio_usage', ['user_id'])
    op.create_index(op.f('ix_user_audio_usage_period_day'), 'user_audio_usage', ['period_start', 'day'])


def downgrade() -> None:
    # Drop user_audio_usage table
    op.drop_index(op.f('ix_user_audio_usage_period_day'), table_name='user_audio_usage')
    op.drop_index(op.f('ix_user_audio_usage_user_id'), table_name='user_audio_usage')
    op.drop_table('user_audio_usage')

    # Remove audio generation limit columns from subscription_tiers
    op.drop_column('subscription_tiers', 'monthly_audio_generation_limit')
    op.drop_column('subscription_tiers', 'daily_audio_generation_limit')
