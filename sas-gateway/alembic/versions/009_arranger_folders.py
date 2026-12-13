"""arranger project folders + manual ordering

Revision ID: 009
Revises: 008
Create Date: 2026-08-06

User-scoped flat folders for the arranger project list, plus manual ordering
of projects within their container (a folder, or the root list when
folder_id IS NULL).

Design notes:
- Deleting a folder must NEVER delete projects — projects.folder_id is
  ON DELETE SET NULL, so a folder delete drops its projects back to root.
  (The route also reindexes; SET NULL is the schema-level guarantee.)
- Folders cascade from users like every other arranger table, keeping
  user deletion a single DELETE + prefix delete (blueprint §11).
- sort_order backfills to 0 for every existing project; reads order by
  (sort_order, updated_at DESC) so pre-folder installs keep their familiar
  most-recent-first order until the user first drags something.
- Flat by design (no parent_folder_id): mirrors the desktop app's one-level
  panel groupings; nesting would complicate drag/drop for no present need.
"""
from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = '009'
down_revision: Union[str, None] = '008'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        'folders',
        sa.Column('id', sa.Uuid(), primary_key=True),
        sa.Column('user_id', sa.Uuid(), sa.ForeignKey('users.id', ondelete='CASCADE'),
                  nullable=False, index=True),
        sa.Column('name', sa.String(200), nullable=False),
        sa.Column('sort_order', sa.Integer(), nullable=False, server_default='0'),
        sa.Column('created_at', sa.DateTime(), nullable=False),
        sa.Column('updated_at', sa.DateTime(), nullable=False),
    )
    op.add_column(
        'projects',
        sa.Column('folder_id', sa.Uuid(),
                  sa.ForeignKey('folders.id', ondelete='SET NULL'), nullable=True),
    )
    op.create_index('ix_projects_folder_id', 'projects', ['folder_id'])
    op.add_column(
        'projects',
        sa.Column('sort_order', sa.Integer(), nullable=False, server_default='0'),
    )


def downgrade() -> None:
    op.drop_column('projects', 'sort_order')
    op.drop_index('ix_projects_folder_id', table_name='projects')
    op.drop_column('projects', 'folder_id')
    op.drop_table('folders')
