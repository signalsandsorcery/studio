"""arranger core schema

Revision ID: 008
Revises: 007
Create Date: 2026-08-05

Phase 0 of the Arranger program (sas-app/docs/arranger-blueprint.md §12):
frozen-project bundles pushed from the desktop app, arrangement drafts
rendered by the worker process, and the tables later phases build on
(feedback, snapshots). Also adds arranger quota dimensions to
subscription_tiers.

Design notes:
- Every table reaches `users` through an ON DELETE CASCADE chain
  (users → projects → bundles/arrangements → drafts → render_jobs /
  feedback_events), so user deletion is a single DELETE plus one object-store
  prefix delete (blueprint §11).
- `blobs` is the per-project content-dedup ledger — PK (user_id, project_id,
  sha256). Scoping dedup per project (not per user) makes project deletion a
  pure prefix delete with no refcounting.
- Storage accounting deliberately deviates from the blueprint's single
  usage table: `user_arranger_storage` is ONE row per user (PK user_id), so
  atomic reserve/commit UPDATEs need no NULL-day sentinel row. (A UNIQUE
  constraint over a nullable day column does not actually protect the
  aggregate row on Postgres — NULLs compare distinct.) Daily render counts
  live in `user_arranger_usage` with day NOT NULL.
"""
from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision: str = '008'
down_revision: Union[str, None] = '007'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        'projects',
        sa.Column('id', sa.Uuid(), primary_key=True),
        sa.Column('user_id', sa.Uuid(), sa.ForeignKey('users.id', ondelete='CASCADE'),
                  nullable=False, index=True),
        sa.Column('document_id', sa.String(255), nullable=False),
        sa.Column('title', sa.String(500), nullable=True),
        sa.Column('created_at', sa.DateTime(), nullable=False),
        sa.Column('updated_at', sa.DateTime(), nullable=False),
        sa.UniqueConstraint('user_id', 'document_id', name='uq_projects_user_document'),
    )

    op.create_table(
        'project_snapshots',
        sa.Column('id', sa.BigInteger().with_variant(sa.Integer(), 'sqlite'),
                  primary_key=True, autoincrement=True),
        sa.Column('project_id', sa.Uuid(),
                  sa.ForeignKey('projects.id', ondelete='CASCADE'), nullable=False, index=True),
        sa.Column('snapshot_hash', sa.String(64), nullable=False),
        sa.Column('payload', postgresql.JSONB(), nullable=False),
        sa.Column('created_at', sa.DateTime(), nullable=False),
    )

    op.create_table(
        'bundles',
        sa.Column('id', sa.Uuid(), primary_key=True),
        sa.Column('project_id', sa.Uuid(),
                  sa.ForeignKey('projects.id', ondelete='CASCADE'), nullable=False, index=True),
        sa.Column('bundle_hash', sa.String(64), nullable=False),
        sa.Column('manifest', postgresql.JSONB(), nullable=False),
        sa.Column('state', sa.String(20), nullable=False),
        sa.Column('bytes_total', sa.BigInteger(), nullable=False),
        sa.Column('bytes_reserved', sa.BigInteger(), nullable=False),
        sa.Column('file_count', sa.Integer(), nullable=False),
        sa.Column('sample_rate', sa.Integer(), nullable=False),
        sa.Column('manifest_version', sa.String(20), nullable=False),
        sa.Column('created_at', sa.DateTime(), nullable=False),
        sa.Column('sealed_at', sa.DateTime(), nullable=True),
        sa.UniqueConstraint('project_id', 'bundle_hash', name='uq_bundles_project_hash'),
        sa.CheckConstraint("state IN ('uploading','sealed','expired','failed')",
                           name='ck_bundles_state'),
    )

    op.create_table(
        'blobs',
        sa.Column('user_id', sa.Uuid(),
                  sa.ForeignKey('users.id', ondelete='CASCADE'), primary_key=True),
        sa.Column('project_id', sa.Uuid(),
                  sa.ForeignKey('projects.id', ondelete='CASCADE'), primary_key=True),
        sa.Column('sha256', sa.String(64), primary_key=True),
        sa.Column('size_bytes', sa.BigInteger(), nullable=False),
        sa.Column('created_at', sa.DateTime(), nullable=False),
    )

    op.create_table(
        'bundle_files',
        sa.Column('bundle_id', sa.Uuid(),
                  sa.ForeignKey('bundles.id', ondelete='CASCADE'), primary_key=True),
        sa.Column('logical_path', sa.String(1000), primary_key=True),
        sa.Column('sha256', sa.String(64), nullable=False),
        sa.Column('kind', sa.String(20), nullable=False),
        sa.Column('size_bytes', sa.BigInteger(), nullable=False),
    )

    op.create_table(
        'arrangements',
        sa.Column('id', sa.Uuid(), primary_key=True),
        sa.Column('project_id', sa.Uuid(),
                  sa.ForeignKey('projects.id', ondelete='CASCADE'), nullable=False, index=True),
        sa.Column('title', sa.String(500), nullable=True),
        sa.Column('created_at', sa.DateTime(), nullable=False),
    )

    op.create_table(
        'drafts',
        sa.Column('id', sa.Uuid(), primary_key=True),
        sa.Column('arrangement_id', sa.Uuid(),
                  sa.ForeignKey('arrangements.id', ondelete='CASCADE'), nullable=False, index=True),
        sa.Column('bundle_id', sa.Uuid(),
                  sa.ForeignKey('bundles.id', ondelete='CASCADE'), nullable=False, index=True),
        sa.Column('parent_draft_id', sa.Uuid(),
                  sa.ForeignKey('drafts.id', ondelete='SET NULL'), nullable=True),
        sa.Column('contract', postgresql.JSONB(), nullable=False),
        sa.Column('contract_hash', sa.String(64), nullable=False),
        sa.Column('seed', sa.BigInteger(), nullable=False),
        sa.Column('generator_version', sa.String(50), nullable=False),
        sa.Column('orchestrator_version', sa.String(50), nullable=True),
        sa.Column('renderer_version', sa.String(50), nullable=True),
        sa.Column('status', sa.String(20), nullable=False),
        sa.Column('master_wav_hash', sa.String(64), nullable=True),
        sa.Column('audio_key', sa.String(1000), nullable=True),
        sa.Column('peaks_key', sa.String(1000), nullable=True),
        sa.Column('master_key', sa.String(1000), nullable=True),
        sa.Column('duration_seconds', sa.Float(), nullable=True),
        sa.Column('lufs', sa.Float(), nullable=True),
        sa.Column('error', sa.Text(), nullable=True),
        sa.Column('created_at', sa.DateTime(), nullable=False),
        sa.Column('rendered_at', sa.DateTime(), nullable=True),
        sa.CheckConstraint("status IN ('queued','rendering','ready','failed')",
                           name='ck_drafts_status'),
    )

    op.create_table(
        'render_jobs',
        sa.Column('id', sa.BigInteger().with_variant(sa.Integer(), 'sqlite'),
                  primary_key=True, autoincrement=True),
        sa.Column('draft_id', sa.Uuid(),
                  sa.ForeignKey('drafts.id', ondelete='CASCADE'), nullable=False, unique=True),
        sa.Column('state', sa.String(20), nullable=False),
        sa.Column('priority', sa.Integer(), nullable=False),
        sa.Column('attempts', sa.Integer(), nullable=False),
        sa.Column('max_attempts', sa.Integer(), nullable=False),
        sa.Column('claimed_by', sa.String(100), nullable=True),
        sa.Column('heartbeat_at', sa.DateTime(), nullable=True),
        sa.Column('queued_at', sa.DateTime(), nullable=False),
        sa.Column('started_at', sa.DateTime(), nullable=True),
        sa.Column('finished_at', sa.DateTime(), nullable=True),
        sa.Column('error', sa.Text(), nullable=True),
        sa.CheckConstraint("state IN ('queued','running','done','failed','dead')",
                           name='ck_render_jobs_state'),
    )
    op.create_index('ix_render_jobs_claim', 'render_jobs', ['state', 'priority', 'id'])

    op.create_table(
        'feedback_events',
        sa.Column('id', sa.BigInteger().with_variant(sa.Integer(), 'sqlite'),
                  primary_key=True, autoincrement=True),
        sa.Column('draft_id', sa.Uuid(),
                  sa.ForeignKey('drafts.id', ondelete='CASCADE'), nullable=False, index=True),
        sa.Column('user_id', sa.Uuid(),
                  sa.ForeignKey('users.id', ondelete='CASCADE'), nullable=False),
        sa.Column('block_id', sa.String(64), nullable=False),
        sa.Column('verdict', sa.String(10), nullable=False),
        sa.Column('tap_time_seconds', sa.Float(), nullable=True),
        sa.Column('payload', postgresql.JSONB(), nullable=True),
        sa.Column('created_at', sa.DateTime(), nullable=False),
        sa.CheckConstraint("verdict IN ('good','bad','lock','unlock')",
                           name='ck_feedback_verdict'),
    )

    op.create_table(
        'user_arranger_storage',
        sa.Column('user_id', sa.Uuid(),
                  sa.ForeignKey('users.id', ondelete='CASCADE'), primary_key=True),
        sa.Column('bytes_used', sa.BigInteger(), nullable=False),
        sa.Column('bytes_reserved', sa.BigInteger(), nullable=False),
        sa.Column('updated_at', sa.DateTime(), nullable=False),
    )

    op.create_table(
        'user_arranger_usage',
        sa.Column('id', sa.BigInteger().with_variant(sa.Integer(), 'sqlite'),
                  primary_key=True, autoincrement=True),
        sa.Column('user_id', sa.Uuid(),
                  sa.ForeignKey('users.id', ondelete='CASCADE'), nullable=False, index=True),
        sa.Column('day', sa.Date(), nullable=False),
        sa.Column('renders_used', sa.Integer(), nullable=False),
        sa.Column('created_at', sa.DateTime(), nullable=False),
        sa.Column('updated_at', sa.DateTime(), nullable=False),
        sa.UniqueConstraint('user_id', 'day', name='uq_user_arranger_usage_day'),
    )

    # Arranger quota dimensions on the tier table. Free defaults: 2 GB
    # storage, 1 GB per push, 10 projects, 20 renders/day.
    op.add_column('subscription_tiers',
                  sa.Column('arranger_storage_bytes_limit', sa.BigInteger(),
                            nullable=False, server_default='2147483648'))
    op.add_column('subscription_tiers',
                  sa.Column('arranger_max_bundle_bytes', sa.BigInteger(),
                            nullable=False, server_default='1073741824'))
    op.add_column('subscription_tiers',
                  sa.Column('arranger_max_projects', sa.Integer(),
                            nullable=False, server_default='10'))
    op.add_column('subscription_tiers',
                  sa.Column('arranger_renders_per_day', sa.Integer(),
                            nullable=False, server_default='20'))
    op.execute("""
        UPDATE subscription_tiers
        SET arranger_storage_bytes_limit = 21474836480,
            arranger_max_bundle_bytes = 4294967296,
            arranger_max_projects = 50,
            arranger_renders_per_day = 100
        WHERE name = 'paid';
    """)


def downgrade() -> None:
    op.drop_column('subscription_tiers', 'arranger_renders_per_day')
    op.drop_column('subscription_tiers', 'arranger_max_projects')
    op.drop_column('subscription_tiers', 'arranger_max_bundle_bytes')
    op.drop_column('subscription_tiers', 'arranger_storage_bytes_limit')
    op.drop_table('user_arranger_usage')
    op.drop_table('user_arranger_storage')
    op.drop_table('feedback_events')
    op.drop_index('ix_render_jobs_claim', table_name='render_jobs')
    op.drop_table('render_jobs')
    op.drop_table('drafts')
    op.drop_table('arrangements')
    op.drop_table('bundle_files')
    op.drop_table('blobs')
    op.drop_table('bundles')
    op.drop_table('project_snapshots')
    op.drop_table('projects')
