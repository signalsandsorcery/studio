"""arranger section duels

Revision ID: 010
Revises: 009
Create Date: 2026-08-28

Section Duels: pairwise king-of-the-hill search over ONE section of a draft.
A `duels` row is both the worker's clip-pair job (state machine like
render_jobs) and, once picked, an immutable outcome in the duel log that
later feeds Bradley-Terry priors (P3).

Design notes:
- ONE table, not job + log: the pair IS the outcome once `winner` is set;
  a second table would only duplicate the recipes.
- draft_id is ON DELETE SET NULL (never CASCADE): the log is the durable
  asset — provenance survives draft deletion. Sessions fold over
  (draft_id, block_id) while the draft lives; features are content-hash
  keyed so the rows keep teaching afterwards.
- RenderJob.draft_id is unique → duels cannot ride render_jobs; the worker
  polls this table from its own thread so a 4-minute draft render never
  delays a clip pair.
- Recipes/features are JSON (JSONB on Postgres, JSON on SQLite for tests),
  the same variant idiom as 008.
"""
from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision: str = '010'
down_revision: Union[str, None] = '009'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

JsonCol = sa.JSON().with_variant(postgresql.JSONB(), "postgresql")


def upgrade() -> None:
    op.create_table(
        'duels',
        sa.Column('id', sa.Uuid(), primary_key=True),
        sa.Column('project_id', sa.Uuid(),
                  sa.ForeignKey('projects.id', ondelete='CASCADE'), nullable=False),
        sa.Column('user_id', sa.Uuid(),
                  sa.ForeignKey('users.id', ondelete='CASCADE'), nullable=False),
        sa.Column('draft_id', sa.Uuid(),
                  sa.ForeignKey('drafts.id', ondelete='SET NULL'), nullable=True),
        sa.Column('block_id', sa.String(64), nullable=False),
        sa.Column('section_key', sa.String(160), nullable=False),
        sa.Column('round', sa.Integer(), nullable=False, server_default='1'),
        sa.Column('incumbent_side', sa.String(1), nullable=True),
        sa.Column('vary', sa.String(16), nullable=False),
        sa.Column('stage', sa.String(16), nullable=False),
        sa.Column('a_recipe', JsonCol, nullable=False),
        sa.Column('b_recipe', JsonCol, nullable=False),
        sa.Column('a_features', JsonCol, nullable=True),
        sa.Column('b_features', JsonCol, nullable=True),
        sa.Column('a_hash', sa.String(64), nullable=False),
        sa.Column('b_hash', sa.String(64), nullable=False),
        sa.Column('a_key', sa.String(1000), nullable=True),
        sa.Column('b_key', sa.String(1000), nullable=True),
        sa.Column('state', sa.String(20), nullable=False, server_default='queued'),
        sa.Column('attempts', sa.Integer(), nullable=False, server_default='0'),
        sa.Column('claimed_by', sa.String(100), nullable=True),
        sa.Column('started_at', sa.DateTime(), nullable=True),
        sa.Column('error', sa.Text(), nullable=True),
        sa.Column('winner', sa.String(10), nullable=True),
        sa.Column('created_at', sa.DateTime(), nullable=False),
        sa.Column('rendered_at', sa.DateTime(), nullable=True),
        sa.Column('picked_at', sa.DateTime(), nullable=True),
        sa.CheckConstraint(
            "state IN ('queued','rendering','ready','failed')", name='ck_duels_state'
        ),
        sa.CheckConstraint(
            "winner IS NULL OR winner IN ('a','b','both_bad')", name='ck_duels_winner'
        ),
    )
    op.create_index('ix_duels_project_id', 'duels', ['project_id'])
    op.create_index('ix_duels_draft_id', 'duels', ['draft_id'])
    op.create_index('ix_duels_section_key', 'duels', ['section_key'])
    op.create_index('ix_duels_draft_block_id', 'duels', ['draft_id', 'block_id', 'id'])


def downgrade() -> None:
    op.drop_index('ix_duels_draft_block_id', table_name='duels')
    op.drop_index('ix_duels_section_key', table_name='duels')
    op.drop_index('ix_duels_draft_id', table_name='duels')
    op.drop_index('ix_duels_project_id', table_name='duels')
    op.drop_table('duels')
