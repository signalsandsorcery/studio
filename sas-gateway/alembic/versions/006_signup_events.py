"""signup_events table

Revision ID: 006
Revises: 005
Create Date: 2026-04-07 12:00:00

Adds the append-only signup funnel audit log. See app/models/signup_event.py
for the rationale and the canonical event_type vocabulary.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision: str = '006'
down_revision: Union[str, None] = '005'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        'signup_events',
        sa.Column('id', postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column('funnel_id', sa.String(length=64), nullable=True),
        sa.Column('user_id', postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column('event_type', sa.String(length=64), nullable=False),
        sa.Column('error_code', sa.String(length=64), nullable=True),
        sa.Column('client_ip', sa.String(length=45), nullable=True),
        sa.Column('user_agent', sa.String(length=512), nullable=True),
        sa.Column('metadata', postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        sa.Column('created_at', sa.DateTime(), nullable=False, server_default=sa.text('now()')),
        sa.ForeignKeyConstraint(['user_id'], ['users.id'], ondelete='SET NULL'),
        sa.PrimaryKeyConstraint('id'),
    )
    op.create_index(
        'ix_signup_events_funnel_id',
        'signup_events',
        ['funnel_id'],
        postgresql_where=sa.text('funnel_id IS NOT NULL'),
    )
    op.create_index(
        'ix_signup_events_event_type_created',
        'signup_events',
        ['event_type', 'created_at'],
    )


def downgrade() -> None:
    op.drop_index('ix_signup_events_event_type_created', table_name='signup_events')
    op.drop_index('ix_signup_events_funnel_id', table_name='signup_events')
    op.drop_table('signup_events')
