"""arranger theme brief

Revision ID: 011
Revises: 010
Create Date: 2026-09-04

Theme brief (brain-0.18.0): the artist's intent for how the SCENES are used
— per-scene tier (lead / support / accent), optional open/close pins, a
first-appearance order, and a short note — stored on the PROJECT so it
survives pushes and is editable from the remix view (phone included).

Design notes:
- One nullable JSON column, not a table: the brief is a single small
  document read whole on every draft/remix; scenes are addressed by the
  desktop's stable scene ids, so it needs no foreign keys into bundles.
- Absent (NULL) means "no brief" and every brain output stays byte-identical
  to brain-0.17.0 — the kill switch is simply not having one.
"""
from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision: str = '011'
down_revision: Union[str, None] = '010'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

JsonCol = sa.JSON().with_variant(postgresql.JSONB(), "postgresql")


def upgrade() -> None:
    op.add_column('projects', sa.Column('brief', JsonCol, nullable=True))


def downgrade() -> None:
    op.drop_column('projects', 'brief')
