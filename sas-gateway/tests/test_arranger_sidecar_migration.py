"""Migration 014 (stem sidecars, S-198) on the test DB engine: the table, one
row per (project, blob, format), and the format/state checks. Runs 014's own
upgrade()/downgrade() like the 013 test (the full chain is Postgres-only:
tests/test_arranger_postgres.py)."""
import importlib.util
import uuid
from datetime import datetime
from pathlib import Path

import pytest
import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations

MIGRATION = Path(__file__).resolve().parents[1] / "alembic" / "versions" / "014_stem_sidecars.py"


def _load():
    spec = importlib.util.spec_from_file_location("mig014", MIGRATION)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def engine(tmp_path):
    eng = sa.create_engine(f"sqlite:///{tmp_path / 'pre014.db'}")
    md = sa.MetaData()
    sa.Table("users", md, sa.Column("id", sa.Uuid(), primary_key=True))
    sa.Table("projects", md, sa.Column("id", sa.Uuid(), primary_key=True))
    md.create_all(eng)
    with eng.begin() as conn:
        with Operations.context(MigrationContext.configure(conn)):
            _load().upgrade()
    return eng


def _insert(conn, project, sha, fmt="flac", state="pending"):
    conn.execute(sa.text(
        "INSERT INTO stem_sidecars (user_id, project_id, sha256, format, state, attempts, created_at) "
        "VALUES (:u, :p, :s, :f, :st, 0, :c)"),
        {"u": uuid.uuid4().hex, "p": project, "s": sha, "f": fmt, "st": state, "c": datetime(2026, 10, 3)})


def test_revision_chain():
    mig = _load()
    assert mig.revision == "014" and mig.down_revision == "013"


def test_one_row_per_project_blob_and_format(engine):
    project = uuid.uuid4().hex
    with engine.begin() as conn:
        _insert(conn, project, "a" * 64, "flac")
        _insert(conn, project, "a" * 64, "opus")          # another format is fine
        _insert(conn, uuid.uuid4().hex, "a" * 64, "flac")  # another project is fine
    with pytest.raises(sa.exc.IntegrityError):
        with engine.begin() as conn:
            _insert(conn, project, "a" * 64, "flac")


@pytest.mark.parametrize("fmt, state", [("mp3", "pending"), ("flac", "done-ish")])
def test_format_and_state_are_checked(engine, fmt, state):
    with pytest.raises(sa.exc.IntegrityError):
        with engine.begin() as conn:
            _insert(conn, uuid.uuid4().hex, "b" * 64, fmt, state)


def test_downgrade_drops_the_table(engine):
    with engine.begin() as conn:
        with Operations.context(MigrationContext.configure(conn)):
            _load().downgrade()
    assert "stem_sidecars" not in sa.inspect(engine).get_table_names()
