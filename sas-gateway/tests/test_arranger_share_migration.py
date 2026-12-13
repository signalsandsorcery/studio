"""Migration 013 (share links, S-075) on the test DB engine: the table, the
hash index, and ONE active link per arrangement (a partial unique index —
revoked rows don't count). Runs 013's own upgrade()/downgrade() like the 012
test (the full chain is Postgres-only; tests/test_arranger_postgres.py runs it)."""
import importlib.util
import uuid
from datetime import datetime
from pathlib import Path

import pytest
import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations

MIGRATION = Path(__file__).resolve().parents[1] / "alembic" / "versions" / "013_arranger_share_links.py"


def _load():
    spec = importlib.util.spec_from_file_location("mig013", MIGRATION)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def engine(tmp_path):
    eng = sa.create_engine(f"sqlite:///{tmp_path / 'pre013.db'}")
    md = sa.MetaData()
    sa.Table("users", md, sa.Column("id", sa.Uuid(), primary_key=True))
    sa.Table("arrangements", md, sa.Column("id", sa.Uuid(), primary_key=True))
    md.create_all(eng)
    mig = _load()
    with eng.begin() as conn:
        with Operations.context(MigrationContext.configure(conn)):
            mig.upgrade()
    return eng


def _row(arrangement, user, revoked=None):
    return {"id": uuid.uuid4().hex, "arrangement_id": arrangement, "user_id": user,
            "token_hash": uuid.uuid4().hex * 2, "token_ciphertext": "c",
            "created_at": datetime(2026, 9, 29), "revoked_at": revoked}


def _insert(conn, row):
    conn.execute(sa.text(
        "INSERT INTO arrangement_shares (id, arrangement_id, user_id, token_hash, token_ciphertext, "
        "created_at, revoked_at) VALUES (:id, :arrangement_id, :user_id, :token_hash, "
        ":token_ciphertext, :created_at, :revoked_at)"), row)


def test_revision_chain():
    mig = _load()
    assert mig.revision == "013" and mig.down_revision == "012"


def test_one_active_link_per_arrangement(engine):
    arr, user = uuid.uuid4().hex, uuid.uuid4().hex
    with engine.begin() as conn:
        _insert(conn, _row(arr, user, revoked=datetime(2026, 9, 28)))
        _insert(conn, _row(arr, user, revoked=datetime(2026, 9, 28)))  # revoked rows don't count
        _insert(conn, _row(arr, user))
    with pytest.raises(sa.exc.IntegrityError):
        with engine.begin() as conn:
            _insert(conn, _row(arr, user))
    with engine.begin() as conn:
        _insert(conn, _row(uuid.uuid4().hex, user))  # another arrangement is fine


def test_token_hashes_are_unique(engine):
    row = _row(uuid.uuid4().hex, uuid.uuid4().hex, revoked=datetime(2026, 9, 1))
    with engine.begin() as conn:
        _insert(conn, row)
    with pytest.raises(sa.exc.IntegrityError):
        with engine.begin() as conn:
            _insert(conn, {**row, "id": uuid.uuid4().hex, "arrangement_id": uuid.uuid4().hex})


def test_downgrade_drops_the_table(engine):
    with engine.begin() as conn:
        with Operations.context(MigrationContext.configure(conn)):
            _load().downgrade()
    assert "arrangement_shares" not in sa.inspect(engine).get_table_names()
