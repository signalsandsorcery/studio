"""draft attribution: which client and device made each draft (S-199, web parity P2, B4)

Revision ID: 015
Revises: 014
Create Date: 2026-10-03

drafts.client_kind ('desktop' | 'web') and drafts.device_label (≤ 32 safe
characters), taken from the X-SAS-Client / X-SAS-Device request headers, so
web edits can be told apart from desktop ones (origin stays the LINEAGE kind).
proposal_source also accepts 'device-snapshot': a diverged device posts its
local doc as a proposal. Additive; existing rows keep NULLs (unattributed).
"""
from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op

revision: str = '015'
down_revision: Union[str, None] = '014'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

_OLD_SOURCES = "('generate','refresh','remix','edit','restyle','duel')"
_NEW_SOURCES = "('generate','refresh','remix','edit','restyle','duel','device-snapshot')"


def upgrade() -> None:
    with op.batch_alter_table('drafts') as batch:
        batch.add_column(sa.Column('client_kind', sa.String(16), nullable=True))
        batch.add_column(sa.Column('device_label', sa.String(32), nullable=True))
        batch.create_check_constraint(
            'ck_drafts_client_kind', "client_kind IS NULL OR client_kind IN ('desktop','web')")
        batch.drop_constraint('ck_drafts_proposal_source', type_='check')
        batch.create_check_constraint(
            'ck_drafts_proposal_source', f"proposal_source IS NULL OR proposal_source IN {_NEW_SOURCES}")


def downgrade() -> None:
    # Device snapshots are proposals: keep the rows, forget the source.
    op.execute("UPDATE drafts SET proposal_source = NULL WHERE proposal_source = 'device-snapshot'")
    with op.batch_alter_table('drafts') as batch:
        batch.drop_constraint('ck_drafts_proposal_source', type_='check')
        batch.create_check_constraint(
            'ck_drafts_proposal_source', f"proposal_source IS NULL OR proposal_source IN {_OLD_SOURCES}")
        batch.drop_constraint('ck_drafts_client_kind', type_='check')
        batch.drop_column('device_label')
        batch.drop_column('client_kind')
