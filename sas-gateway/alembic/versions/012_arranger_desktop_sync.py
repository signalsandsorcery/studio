"""arranger desktop sync (the Local Arranger, S-064)

Revision ID: 012
Revises: 011
Create Date: 2026-09-29

The desktop becomes the truth for its arrangements (sas-app/docs/
local-arranger-plan.md §5, D11/D14). The gateway keeps a synced REPLICA as a
lineage of immutable drafts, moved only by compare-and-swap op batches:

arrangements
- head_draft_id: the lineage head. CAS needs a pointer, not "the newest
  draft" (proposals branch off the head without becoming it). Backfilled to
  the newest draft per arrangement, which is what "head" always meant. No FK:
  drafts → arrangements already exists and a cycle buys nothing — drafts only
  disappear together with their arrangement.
- origin ('cloud' | 'desktop') and doc_id (the desktop ArrangementDoc id),
  unique per project: one desktop document = one lineage.

drafts
- origin, doc (ArrangementDoc JSON), doc_hash, contract_version (the contract
  package version that applied the ops — a mismatch pauses sync), ops (the
  applied batch from the parent; NULL on roots).
- is_proposal + proposal_source: cloud-AI results on a desktop lineage.
- preview_status: the throttled server preview of a desktop draft, separate
  from ck_drafts_status because desktop drafts are 'ready' at birth.
- master_source ('server' | 'desktop') + master_report (the desktop's own
  loudness report: sha256, size, format, LUFS-I, true peak, LRA).

Existing rows: origin 'cloud', not proposals, no preview — every cloud flow
reads exactly as before. Batch mode keeps the CHECKs working on SQLite
(tests); on Postgres it is plain ALTER TABLE.
"""
from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision: str = '012'
down_revision: Union[str, None] = '011'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

JsonCol = sa.JSON().with_variant(postgresql.JSONB(), "postgresql")


def upgrade() -> None:
    with op.batch_alter_table('arrangements') as batch:
        batch.add_column(sa.Column('head_draft_id', sa.Uuid(), nullable=True))
        batch.add_column(sa.Column('origin', sa.String(16), nullable=False,
                                   server_default='cloud'))
        batch.add_column(sa.Column('doc_id', sa.String(128), nullable=True))
        batch.create_check_constraint('ck_arrangements_origin', "origin IN ('cloud','desktop')")
        batch.create_unique_constraint('uq_arrangements_project_doc', ['project_id', 'doc_id'])

    with op.batch_alter_table('drafts') as batch:
        batch.add_column(sa.Column('origin', sa.String(16), nullable=False,
                                   server_default='cloud'))
        batch.add_column(sa.Column('doc', JsonCol, nullable=True))
        batch.add_column(sa.Column('doc_hash', sa.String(64), nullable=True))
        batch.add_column(sa.Column('contract_version', sa.String(50), nullable=True))
        batch.add_column(sa.Column('ops', JsonCol, nullable=True))
        batch.add_column(sa.Column('is_proposal', sa.Boolean(), nullable=False,
                                   server_default=sa.false()))
        batch.add_column(sa.Column('proposal_source', sa.String(16), nullable=True))
        batch.add_column(sa.Column('preview_status', sa.String(16), nullable=True))
        batch.add_column(sa.Column('master_source', sa.String(16), nullable=True))
        batch.add_column(sa.Column('master_report', JsonCol, nullable=True))
        batch.create_check_constraint('ck_drafts_origin', "origin IN ('cloud','desktop')")
        batch.create_check_constraint(
            'ck_drafts_preview_status',
            "preview_status IS NULL OR preview_status IN "
            "('pending','queued','rendering','ready','failed','skipped')",
        )
        batch.create_check_constraint(
            'ck_drafts_master_source',
            "master_source IS NULL OR master_source IN ('server','desktop')",
        )
        batch.create_check_constraint(
            'ck_drafts_proposal_source',
            "proposal_source IS NULL OR proposal_source IN "
            "('generate','refresh','remix','edit','restyle','duel')",
        )

    # Head = the newest draft per arrangement (ties: the larger id), which is
    # what the cloud flows have always treated as "the current mix".
    op.execute(
        """
        UPDATE arrangements SET head_draft_id = (
            SELECT d.id FROM drafts d
            WHERE d.arrangement_id = arrangements.id
            ORDER BY d.created_at DESC, d.id DESC
            LIMIT 1
        )
        """
    )
    # Server-rendered masters are the only kind so far.
    op.execute("UPDATE drafts SET master_source = 'server' WHERE master_key IS NOT NULL")


def downgrade() -> None:
    with op.batch_alter_table('drafts') as batch:
        batch.drop_constraint('ck_drafts_proposal_source', type_='check')
        batch.drop_constraint('ck_drafts_master_source', type_='check')
        batch.drop_constraint('ck_drafts_preview_status', type_='check')
        batch.drop_constraint('ck_drafts_origin', type_='check')
        for column in ('master_report', 'master_source', 'preview_status', 'proposal_source',
                       'is_proposal', 'ops', 'contract_version', 'doc_hash', 'doc', 'origin'):
            batch.drop_column(column)

    with op.batch_alter_table('arrangements') as batch:
        batch.drop_constraint('uq_arrangements_project_doc', type_='unique')
        batch.drop_constraint('ck_arrangements_origin', type_='check')
        for column in ('doc_id', 'origin', 'head_draft_id'):
            batch.drop_column(column)
