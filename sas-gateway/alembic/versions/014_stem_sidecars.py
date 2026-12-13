"""stem sidecars: compressed web copies of stem blobs (S-198, web parity P3)

Revision ID: 014
Revises: 013
Create Date: 2026-10-03

One row per (project, WAV blob, format): FLAC or Opus copies the worker makes
at seal for the web's Web Audio engine (phones on cellular, D-085), verified
before upload, stored next to the blob (blob key + ".flac"/".opus") under the
project prefix. The table doubles as the worker's job queue (claimed with
SKIP LOCKED). Purely additive; inert until ARRANGER_STEM_SIDECARS is on.
Everything cascades from users and projects.
"""
from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = '014'
down_revision: Union[str, None] = '013'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        'stem_sidecars',
        sa.Column('id', sa.BigInteger().with_variant(sa.Integer(), 'sqlite'), primary_key=True,
                  autoincrement=True),
        sa.Column('user_id', sa.Uuid(), sa.ForeignKey('users.id', ondelete='CASCADE'), nullable=False),
        sa.Column('project_id', sa.Uuid(), sa.ForeignKey('projects.id', ondelete='CASCADE'),
                  nullable=False),
        sa.Column('sha256', sa.String(64), nullable=False),
        sa.Column('format', sa.String(8), nullable=False),
        sa.Column('state', sa.String(16), nullable=False, server_default='pending'),
        sa.Column('bytes', sa.BigInteger(), nullable=True),
        sa.Column('frames', sa.BigInteger(), nullable=True),
        sa.Column('sample_rate', sa.Integer(), nullable=True),
        sa.Column('attempts', sa.Integer(), nullable=False, server_default='0'),
        sa.Column('error', sa.Text(), nullable=True),
        sa.Column('claimed_by', sa.String(100), nullable=True),
        sa.Column('heartbeat_at', sa.DateTime(), nullable=True),
        sa.Column('created_at', sa.DateTime(), nullable=False),
        sa.Column('finished_at', sa.DateTime(), nullable=True),
        sa.UniqueConstraint('project_id', 'sha256', 'format', name='uq_stem_sidecars_blob_format'),
        sa.CheckConstraint("format IN ('flac','opus')", name='ck_stem_sidecars_format'),
        sa.CheckConstraint("state IN ('pending','running','done','failed')", name='ck_stem_sidecars_state'),
    )
    op.create_index('ix_stem_sidecars_state', 'stem_sidecars', ['state'])


def downgrade() -> None:
    op.drop_index('ix_stem_sidecars_state', table_name='stem_sidecars')
    op.drop_table('stem_sidecars')
