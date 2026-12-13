"""Migration 012 (Local Arranger desktop sync) against the test DB engine.

The full alembic chain is Postgres-only (001 uses Postgres DDL), so this runs
012's own upgrade()/downgrade() through alembic's Operations on a SQLite file
holding a SNAPSHOT of the pre-012 arranger tables — the columns 012 touches,
with real rows — and checks the new columns, their defaults, the head
backfill (newest draft per arrangement) and the CHECK constraints.
"""
import importlib.util
import uuid
from datetime import datetime, timedelta
from pathlib import Path

import pytest
import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations

MIGRATION = Path(__file__).resolve().parents[1] / "alembic" / "versions" / "012_arranger_desktop_sync.py"

def _pre_012_metadata() -> sa.MetaData:
    """The pre-012 shape of the three tables 012 touches (what 008-011 left)."""
    md = sa.MetaData()
    sa.Table("projects", md,
             sa.Column("id", sa.Uuid(), primary_key=True),
             sa.Column("user_id", sa.Uuid(), nullable=False),
             sa.Column("document_id", sa.String(255), nullable=False))
    sa.Table("arrangements", md,
             sa.Column("id", sa.Uuid(), primary_key=True),
             sa.Column("project_id", sa.Uuid(), sa.ForeignKey("projects.id", ondelete="CASCADE"),
                       nullable=False),
             sa.Column("title", sa.String(500)),
             sa.Column("created_at", sa.DateTime(), nullable=False))
    sa.Table("drafts", md,
             sa.Column("id", sa.Uuid(), primary_key=True),
             sa.Column("arrangement_id", sa.Uuid(),
                       sa.ForeignKey("arrangements.id", ondelete="CASCADE"), nullable=False),
             sa.Column("bundle_id", sa.Uuid(), nullable=False),
             sa.Column("parent_draft_id", sa.Uuid()),
             sa.Column("contract", sa.JSON(), nullable=False),
             sa.Column("contract_hash", sa.String(64), nullable=False),
             sa.Column("seed", sa.BigInteger(), nullable=False),
             sa.Column("generator_version", sa.String(50), nullable=False),
             sa.Column("status", sa.String(20), nullable=False),
             sa.Column("master_key", sa.String(1000)),
             sa.Column("created_at", sa.DateTime(), nullable=False),
             sa.CheckConstraint("status IN ('queued','rendering','ready','failed')",
                                name="ck_drafts_status"))
    return md


def _load_migration():
    spec = importlib.util.spec_from_file_location("mig012", MIGRATION)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def engine(tmp_path):
    eng = sa.create_engine(f"sqlite:///{tmp_path / 'pre012.db'}")
    _pre_012_metadata().create_all(eng)
    return eng


def _hex():
    return uuid.uuid4().hex


def _seed(conn):
    """Two arrangements: one with three drafts (newest last), one empty."""
    project = _hex()
    conn.exec_driver_sql("INSERT INTO projects VALUES (?, ?, 'doc')", (project, _hex()))
    busy, empty = _hex(), _hex()
    now = datetime(2026, 9, 1)
    for arr in (busy, empty):
        conn.exec_driver_sql("INSERT INTO arrangements VALUES (?, ?, NULL, ?)", (arr, project, now))
    drafts = []
    for k in range(3):
        d = _hex()
        drafts.append(d)
        conn.exec_driver_sql(
            "INSERT INTO drafts (id, arrangement_id, bundle_id, contract, contract_hash, seed, "
            "generator_version, status, created_at) VALUES (?, ?, ?, '{}', 'h', 0, 'g', 'ready', ?)",
            (d, busy, _hex(), now + timedelta(minutes=k)),
        )
    return busy, empty, drafts


def _upgrade(conn, mig):
    with Operations.context(MigrationContext.configure(conn)):
        mig.upgrade()


def _downgrade(conn, mig):
    with Operations.context(MigrationContext.configure(conn)):
        mig.downgrade()


def test_revision_chain():
    mig = _load_migration()
    assert mig.revision == "012" and mig.down_revision == "011"


def test_upgrade_adds_columns_and_backfills_the_head(engine):
    mig = _load_migration()
    with engine.begin() as conn:
        busy, empty, drafts = _seed(conn)
        _upgrade(conn, mig)

    cols = {c["name"] for c in sa.inspect(engine).get_columns("drafts")}
    assert {"doc", "doc_hash", "contract_version", "origin", "ops", "is_proposal",
            "proposal_source", "master_source", "master_report", "preview_status"} <= cols
    arr_cols = {c["name"] for c in sa.inspect(engine).get_columns("arrangements")}
    assert {"head_draft_id", "origin", "doc_id"} <= arr_cols

    with engine.connect() as conn:
        heads = dict(conn.exec_driver_sql("SELECT id, head_draft_id FROM arrangements").fetchall())
        assert heads[busy] == drafts[-1]  # the newest draft
        assert heads[empty] is None
        rows = conn.exec_driver_sql(
            "SELECT origin, is_proposal, preview_status, doc FROM drafts").fetchall()
        assert all(r[0] == "cloud" and not r[1] and r[2] is None and r[3] is None for r in rows)
        assert {r[0] for r in conn.exec_driver_sql("SELECT origin FROM arrangements")} == {"cloud"}


@pytest.mark.parametrize("sql", [
    "UPDATE drafts SET origin = 'phone'",
    "UPDATE drafts SET preview_status = 'maybe'",
    "UPDATE drafts SET master_source = 'someone'",
    "UPDATE drafts SET proposal_source = 'vibes'",
    "UPDATE arrangements SET origin = 'phone'",
])
def test_check_constraints_hold(engine, sql):
    mig = _load_migration()
    with engine.begin() as conn:
        _seed(conn)
        _upgrade(conn, mig)
    with pytest.raises(sa.exc.IntegrityError):
        with engine.begin() as conn:
            conn.exec_driver_sql(sql)


def test_one_desktop_lineage_per_doc_id(engine):
    mig = _load_migration()
    with engine.begin() as conn:
        busy, empty, _drafts = _seed(conn)
        _upgrade(conn, mig)
        conn.exec_driver_sql("UPDATE arrangements SET doc_id = 'arr-1' WHERE id = ?", (busy,))
    with pytest.raises(sa.exc.IntegrityError):
        with engine.begin() as conn:
            conn.exec_driver_sql("UPDATE arrangements SET doc_id = 'arr-1' WHERE id = ?", (empty,))


def test_downgrade_restores_the_pre_012_shape(engine):
    mig = _load_migration()
    with engine.begin() as conn:
        _seed(conn)
        _upgrade(conn, mig)
        _downgrade(conn, mig)
    cols = {c["name"] for c in sa.inspect(engine).get_columns("drafts")}
    assert "doc" not in cols and "preview_status" not in cols and "status" in cols
    assert "head_draft_id" not in {c["name"] for c in sa.inspect(engine).get_columns("arrangements")}
    with engine.connect() as conn:
        assert conn.exec_driver_sql("SELECT count(*) FROM drafts").scalar() == 3
