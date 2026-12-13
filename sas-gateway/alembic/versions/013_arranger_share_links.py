"""arranger share links (the Local Arranger web companion, S-075)

Revision ID: 013
Revises: 012
Create Date: 2026-09-29

Opt-in public share links: the owner of a DESKTOP arrangement mints one
unguessable token; GET /v1/arranger/share/{token} (the only unauthenticated
arranger route) answers with the lineage head's playable mix.

Design notes:
- The token is never stored in the clear. token_hash (SHA-256, unique) is
  the lookup key: a DB read alone can't enumerate or replay links.
  token_ciphertext (Fernet under the ARRANGER_SHARE_KEY Fly secret) lets the
  owner copy the link again.
- One LIVE link per arrangement: a partial unique index on arrangement_id
  WHERE revoked_at IS NULL. Revoked rows stay as history (and make a rotate
  a revoke + insert in one transaction).
- Everything cascades from arrangements and users: deleting a project or a
  user deletes its links. Purely additive — no existing table changes.
"""
from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision: str = '013'
down_revision: Union[str, None] = '012'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        'arrangement_shares',
        sa.Column('id', sa.Uuid(), primary_key=True),
        sa.Column('arrangement_id', sa.Uuid(),
                  sa.ForeignKey('arrangements.id', ondelete='CASCADE'), nullable=False),
        sa.Column('user_id', sa.Uuid(),
                  sa.ForeignKey('users.id', ondelete='CASCADE'), nullable=False),
        sa.Column('token_hash', sa.String(64), nullable=False),
        sa.Column('token_ciphertext', sa.Text(), nullable=False),
        sa.Column('created_at', sa.DateTime(), nullable=False),
        sa.Column('revoked_at', sa.DateTime(), nullable=True),
        sa.UniqueConstraint('token_hash', name='uq_arrangement_shares_token_hash'),
    )
    op.create_index('ix_arrangement_shares_arrangement_id', 'arrangement_shares', ['arrangement_id'])
    op.create_index(
        'uq_arrangement_shares_active', 'arrangement_shares', ['arrangement_id'], unique=True,
        postgresql_where=sa.text('revoked_at IS NULL'), sqlite_where=sa.text('revoked_at IS NULL'),
    )


def downgrade() -> None:
    op.drop_index('uq_arrangement_shares_active', table_name='arrangement_shares')
    op.drop_index('ix_arrangement_shares_arrangement_id', table_name='arrangement_shares')
    op.drop_table('arrangement_shares')
