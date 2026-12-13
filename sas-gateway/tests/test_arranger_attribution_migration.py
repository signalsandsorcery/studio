"""Migration 015 (draft attribution, S-199) on the test DB engine: the two
columns, client_kind's check, proposal_source widened to 'device-snapshot',
and a downgrade that keeps snapshot rows (their source forgotten)."""
import importlib.util
import uuid
from pathlib import Path

import pytest
import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations

MIGRATION = Path(__file__).resolve().parents[1] / "alembic" / "versions" / "015_draft_attribution.py"
OLD = "('generate','refresh','remix','edit','restyle','duel')"


def _load():
    spec = importlib.util.spec_from_file_location("mig015", MIGRATION)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _run(eng, fn):
    with eng.begin() as conn:
        with Operations.context(MigrationContext.configure(conn)):
            getattr(_load(), fn)()


@pytest.fixture
def engine(tmp_path):
    eng = sa.create_engine(f"sqlite:///{tmp_path / 'pre015.db'}")
    md = sa.MetaData()
    sa.Table("drafts", md, sa.Column("id", sa.String(32), primary_key=True),
             sa.Column("proposal_source", sa.String(16), nullable=True),
             sa.CheckConstraint(f"proposal_source IS NULL OR proposal_source IN {OLD}",
                                name="ck_drafts_proposal_source"))
    md.create_all(eng)
    _run(eng, "upgrade")
    return eng


def _insert(conn, **cols):
    cols = {"id": uuid.uuid4().hex, "proposal_source": None, "client_kind": None, "device_label": None, **cols}
    conn.execute(sa.text("INSERT INTO drafts (id, proposal_source, client_kind, device_label) "
                         "VALUES (:id, :proposal_source, :client_kind, :device_label)"), cols)


def test_revision_chain():
    mig = _load()
    assert mig.revision == "015" and mig.down_revision == "014"


def test_attribution_columns_and_the_snapshot_source(engine):
    with engine.begin() as conn:
        _insert(conn, client_kind="web", device_label="iPhone", proposal_source="device-snapshot")
        _insert(conn, client_kind="desktop", device_label="Mac")
        _insert(conn)


@pytest.mark.parametrize("cols", [{"client_kind": "tablet"}, {"proposal_source": "bogus"}])
def test_bad_values_are_refused(engine, cols):
    with pytest.raises(sa.exc.IntegrityError):
        with engine.begin() as conn:
            _insert(conn, **cols)


def test_downgrade_keeps_snapshots_but_forgets_their_source(engine):
    with engine.begin() as conn:
        _insert(conn, id="snap", proposal_source="device-snapshot", client_kind="web")
    _run(engine, "downgrade")
    cols = {c["name"] for c in sa.inspect(engine).get_columns("drafts")}
    assert "client_kind" not in cols and "device_label" not in cols
    with engine.connect() as conn:
        assert conn.execute(sa.text("SELECT proposal_source FROM drafts WHERE id='snap'")).scalar() is None
