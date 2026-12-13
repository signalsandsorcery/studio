"""stem sidecars: a 'skipped' state (yapyap's first desktop sync, 2026-10-03)

Revision ID: 016
Revises: 015
Create Date: 2026-10-03

A sidecar that isn't worth making, or can't be made exactly, is 'skipped'
(final, never retried; the web plays the WAV) instead of 'failed': a source
shorter than 20 ms, one the codec can't take (Opus from a non-48 kHz WAV), or
a copy no smaller than its WAV. Every 'failed' row is re-queued ONCE so the
new rules judge it again (prod had one: a 1-frame J14 tail).
"""
from typing import Sequence, Union

from alembic import op

revision: str = '016'
down_revision: Union[str, None] = '015'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

_OLD_STATES = "('pending','running','done','failed')"
_NEW_STATES = "('pending','running','done','failed','skipped')"


def upgrade() -> None:
    with op.batch_alter_table('stem_sidecars') as batch:
        batch.drop_constraint('ck_stem_sidecars_state', type_='check')
        batch.create_check_constraint('ck_stem_sidecars_state', f"state IN {_NEW_STATES}")
    op.execute("UPDATE stem_sidecars SET state = 'pending', attempts = 0, error = NULL, "
               "claimed_by = NULL, heartbeat_at = NULL WHERE state = 'failed'")


def downgrade() -> None:
    # The old code treats a skip as a final failure: same outcome (the web keeps the WAV).
    op.execute("UPDATE stem_sidecars SET state = 'failed' WHERE state = 'skipped'")
    with op.batch_alter_table('stem_sidecars') as batch:
        batch.drop_constraint('ck_stem_sidecars_state', type_='check')
        batch.create_check_constraint('ck_stem_sidecars_state', f"state IN {_OLD_STATES}")
