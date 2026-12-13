"""S-064 on a REAL PostgreSQL (S-074 deploy prep).

The default suite runs on SQLite; these tests need a Postgres server and are
skipped without one. Locally (no Docker needed):

    URL="$(.venv/bin/python scripts/local_postgres.py start)"
    SAS_TEST_POSTGRES_URL="$URL" .venv/bin/python -m pytest tests/test_arranger_postgres.py -q

Each test creates and drops its own database on that server. What they pin:
- the FULL alembic chain upgrades to 012 and 012 round-trips, with the ORM
  models agreeing with the migrated schema for the tables 012 touches;
- 012's backfill on a realistic snapshot shape (many lineages, timestamp
  ties, masters, thousands of drafts), without rewriting either table;
- an image that doesn't know 012 cannot boot on a 012 database (start.sh
  runs `alembic upgrade head`) — the runbook's rollback rule;
- compare-and-swap under REAL concurrency: N writers on one head, exactly
  one wins, the rest get 409 + the winner's ops (SELECT … FOR UPDATE +
  populate_existing); and N concurrent first syncs of one doc → one lineage.
"""
import concurrent.futures
import os
import random
import shutil
import threading
import time
import uuid
from datetime import datetime, timedelta
from pathlib import Path

import pytest
import sqlalchemy as sa
from sqlalchemy.orm import sessionmaker

ROOT = Path(__file__).resolve().parents[1]
PG_URL = os.environ.get("SAS_TEST_POSTGRES_URL")
HEAD = "016"  # 012 sync (S-064), 013 shares (S-075), 014 stem sidecars (S-198), 015 attribution (S-199), 016 sidecar skips

pytestmark = pytest.mark.skipif(
    not PG_URL, reason="needs SAS_TEST_POSTGRES_URL (scripts/local_postgres.py start)"
)


def _url(dbname: str) -> str:
    """A psycopg URL for `dbname` on the test server. Built by hand: alembic's
    config parser can't take the %-escapes a rendered socket path would get."""
    base = sa.engine.make_url(PG_URL)
    auth = base.username or "postgres"
    if base.password:
        auth += f":{base.password}"
    host = base.query.get("host")
    if host:
        return f"postgresql+psycopg://{auth}@/{dbname}?host={host}"
    return f"postgresql+psycopg://{auth}@{base.host}:{base.port or 5432}/{dbname}"


@pytest.fixture
def fresh_db():
    admin = sa.create_engine(_url(sa.engine.make_url(PG_URL).database or "postgres"),
                             isolation_level="AUTOCOMMIT")
    name = f"s074_{uuid.uuid4().hex[:10]}"
    with admin.connect() as conn:
        conn.exec_driver_sql(f'CREATE DATABASE "{name}"')
    try:
        yield _url(name)
    finally:
        with admin.connect() as conn:
            conn.exec_driver_sql(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)')
        admin.dispose()


def _alembic(url, monkeypatch, fn, *args, script_location=None):
    from alembic import command
    from alembic.config import Config

    cfg = Config(str(ROOT / "alembic.ini"))
    cfg.set_main_option("script_location", str(script_location or ROOT / "alembic"))
    cfg.attributes["configure_logger"] = False  # keep pytest's logging intact
    monkeypatch.setenv("DATABASE_URL", url)
    getattr(command, fn)(cfg, *args)


def _revision(engine) -> str:
    with engine.connect() as conn:
        return conn.exec_driver_sql("SELECT version_num FROM alembic_version").scalar()


# ---------------------------------------------------------------------------
# The chain
# ---------------------------------------------------------------------------

def test_the_full_chain_and_a_012_round_trip(fresh_db, monkeypatch):
    _alembic(fresh_db, monkeypatch, "upgrade", "head")
    engine = sa.create_engine(fresh_db)
    try:
        assert _revision(engine) == HEAD
        insp = sa.inspect(engine)
        draft_cols = {c["name"] for c in insp.get_columns("drafts")}
        assert {"doc", "doc_hash", "contract_version", "origin", "ops", "is_proposal",
                "proposal_source", "preview_status", "master_source", "master_report"} <= draft_cols
        assert {c["name"]: c["type"].__class__.__name__ for c in insp.get_columns("drafts")}["doc"] == "JSONB"
        assert {"ck_drafts_origin", "ck_drafts_preview_status", "ck_drafts_master_source",
                "ck_drafts_proposal_source"} <= {c["name"] for c in insp.get_check_constraints("drafts")}
        assert "uq_arrangements_project_doc" in {
            u["name"] for u in insp.get_unique_constraints("arrangements")}

        # The ORM models agree with the MIGRATED schema for what 012 touched.
        from alembic.autogenerate import compare_metadata
        from alembic.migration import MigrationContext

        import app.models.arranger  # noqa: F401
        import app.models.user  # noqa: F401
        from app.models.base import Base

        with engine.connect() as conn:
            diff = compare_metadata(MigrationContext.configure(conn), Base.metadata)

        def touches(entry):
            flat = entry if isinstance(entry, tuple) else entry[0]
            text = repr(flat)
            return any(t in text for t in ("'drafts'", "'arrangements'", "drafts.", "arrangement_shares"))

        assert [d for d in diff if touches(d)] == []

        _alembic(fresh_db, monkeypatch, "downgrade", "011")
        assert _revision(engine) == "011"
        assert "doc" not in {c["name"] for c in sa.inspect(engine).get_columns("drafts")}
        _alembic(fresh_db, monkeypatch, "upgrade", "head")
        assert _revision(engine) == HEAD
    finally:
        engine.dispose()


def _insert(conn, table: sa.Table, **values):
    """INSERT with every other NOT NULL, default-less column filled by type."""
    row = dict(values)
    for col in table.columns:
        if col.name in row or col.nullable or col.server_default is not None:
            continue
        kind = col.type.__class__.__name__.upper()
        if "UUID" in kind:
            row[col.name] = uuid.uuid4()
        elif "INT" in kind:
            row[col.name] = 0
        elif "BOOL" in kind:
            row[col.name] = False
        elif "TIME" in kind or "DATE" in kind:
            row[col.name] = datetime(2026, 9, 1)
        elif "JSON" in kind:
            row[col.name] = {}
        elif "FLOAT" in kind or "NUMERIC" in kind or "DOUBLE" in kind:
            row[col.name] = 0.0
        else:
            row[col.name] = "x"
    conn.execute(table.insert().values(**row))
    return row


def test_the_backfill_on_a_realistic_snapshot(fresh_db, monkeypatch):
    """Many lineages at 011, then 012: every head is the newest draft (ties:
    the larger id), masters become 'server', nothing is rewritten."""
    _alembic(fresh_db, monkeypatch, "upgrade", "011")
    engine = sa.create_engine(fresh_db)
    rng = random.Random(74)
    contract = {"contract_version": "arrangement/0",
                "blocks": [{"block_id": f"blk_{k:02d}", "lanes": [{"stem_ref": "s", "enter_bar": 1}] * 6}
                           for k in range(24)]}
    expected = {}
    masters = set()
    try:
        md = sa.MetaData()
        md.reflect(bind=engine, only=["users", "projects", "bundles", "arrangements", "drafts"])
        t = md.tables
        base = datetime(2026, 3, 1)
        with engine.begin() as conn:
            for u in range(3):
                user_id = uuid.uuid4()
                _insert(conn, t["users"], id=user_id, clerk_user_id=f"user_{u}", plan="free",
                        status="active")
                for p in range(4):
                    project_id = uuid.uuid4()
                    _insert(conn, t["projects"], id=project_id, user_id=user_id,
                            document_id=f"doc-{u}-{p}")
                    bundle_id = uuid.uuid4()
                    _insert(conn, t["bundles"], id=bundle_id, project_id=project_id,
                            bundle_hash=uuid.uuid4().hex * 2, manifest={}, state="sealed",
                            manifest_version="bundle/0")
                    lineages = 3000 if (u, p) == (0, 0) else rng.randint(1, 30)
                    for a in range(rng.randint(1, 4)):
                        arr_id = uuid.uuid4()
                        _insert(conn, t["arrangements"], id=arr_id, project_id=project_id,
                                created_at=base)
                        drafts = []
                        count = lineages if a == 0 else rng.randint(0, 12)
                        for d in range(count):
                            draft_id = uuid.uuid4()
                            # Coarse timestamps on purpose: plenty of ties.
                            at = base + timedelta(minutes=rng.randint(0, max(1, count // 3)))
                            master = f"u/{user_id}/drafts/{draft_id}/master.wav" if rng.random() < 0.5 else None
                            _insert(conn, t["drafts"], id=draft_id, arrangement_id=arr_id,
                                    bundle_id=bundle_id, contract=contract, contract_hash="h" * 64,
                                    seed=0, generator_version="brain-0.20.0", status="ready",
                                    master_key=master, created_at=at)
                            drafts.append((at, draft_id))
                            if master:
                                masters.add(draft_id)
                        expected[arr_id] = max(drafts)[1] if drafts else None
        with engine.connect() as conn:
            oids = dict(conn.exec_driver_sql(
                "SELECT relname, oid FROM pg_class WHERE relname IN ('drafts','arrangements')").fetchall())
            n_drafts = conn.exec_driver_sql("SELECT count(*) FROM drafts").scalar()
        assert n_drafts > 3000

        started = time.perf_counter()
        _alembic(fresh_db, monkeypatch, "upgrade", "012")
        seconds = time.perf_counter() - started

        with engine.connect() as conn:
            heads = dict(conn.exec_driver_sql("SELECT id, head_draft_id FROM arrangements").fetchall())
            assert heads == expected
            rows = conn.exec_driver_sql(
                "SELECT id, origin, is_proposal, preview_status, master_source, doc FROM drafts").fetchall()
            assert all(r.origin == "cloud" and r.is_proposal is False and r.preview_status is None
                       and r.doc is None for r in rows)
            assert {r.id for r in rows if r.master_source == "server"} == masters
            assert all(r.master_source is None for r in rows if r.id not in masters)
            assert {r[0] for r in conn.exec_driver_sql("SELECT DISTINCT origin FROM arrangements")} == {"cloud"}
            after = dict(conn.exec_driver_sql(
                "SELECT relname, oid FROM pg_class WHERE relname IN ('drafts','arrangements')").fetchall())
        assert after == oids, "012 must ALTER in place on Postgres, never recreate a table"
        assert seconds < 60, f"012 took {seconds:.1f}s on {n_drafts} drafts"
        print(f"\n012 upgrade on {n_drafts} drafts / {len(expected)} arrangements: {seconds:.2f}s")

        # Constraints hold on Postgres; many NULL doc_ids per project are fine.
        with engine.connect() as conn:
            project_id = conn.exec_driver_sql("SELECT project_id FROM arrangements LIMIT 1").scalar()
        with engine.begin() as conn:
            for _ in range(2):
                conn.exec_driver_sql(
                    "INSERT INTO arrangements (id, project_id, created_at) VALUES (%s, %s, now())",
                    (uuid.uuid4(), project_id))
        with pytest.raises(sa.exc.IntegrityError):
            with engine.begin() as conn:
                for _ in range(2):
                    conn.exec_driver_sql(
                        "INSERT INTO arrangements (id, project_id, created_at, origin, doc_id) "
                        "VALUES (%s, %s, now(), 'desktop', 'arr-1')", (uuid.uuid4(), project_id))
        for bad in ("UPDATE drafts SET origin = 'phone'", "UPDATE drafts SET preview_status = 'maybe'",
                    "UPDATE drafts SET proposal_source = 'vibes'"):
            with pytest.raises(sa.exc.IntegrityError):
                with engine.begin() as conn:
                    conn.exec_driver_sql(bad)
    finally:
        engine.dispose()


def test_an_image_without_012_cannot_boot_on_a_012_database(fresh_db, monkeypatch, tmp_path):
    """start.sh runs `alembic upgrade head` on every app boot. The previous
    image has none of 012+ (012 sync, 013 shares, 014 stem sidecars), so once
    prod is at the new head it can't start: rolling back the IMAGE alone
    fails. (Runbook: roll forward, or downgrade first.)"""
    from alembic.util import CommandError

    _alembic(fresh_db, monkeypatch, "upgrade", "head")
    old = tmp_path / "alembic"
    shutil.copytree(ROOT / "alembic", old, ignore=shutil.ignore_patterns("__pycache__"))
    for newer in (old / "versions").glob("*.py"):  # the old image has nothing after 011
        if newer.name[:3].isdigit() and newer.name[:3] > "011":
            newer.unlink()
    with pytest.raises(CommandError, match=f"Can't locate revision identified by '{HEAD}'"):
        _alembic(fresh_db, monkeypatch, "upgrade", "head", script_location=old)


def test_the_rollback_path_downgrades_cleanly_with_desktop_rows(fresh_db, monkeypatch):
    """Runbook §5: drop the desktop lineages, then `alembic downgrade 011`,
    and the previous image would find the database at its own head."""
    from app.services.arranger.rollback_012 import drop_desktop_lineages

    _alembic(fresh_db, monkeypatch, "upgrade", "head")
    engine = sa.create_engine(fresh_db)
    try:
        md = sa.MetaData()
        md.reflect(bind=engine, only=["users", "projects", "bundles", "arrangements", "drafts"])
        t = md.tables
        with engine.begin() as conn:
            user_id, project_id, bundle_id = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
            _insert(conn, t["users"], id=user_id, clerk_user_id="rb", plan="free", status="active")
            _insert(conn, t["projects"], id=project_id, user_id=user_id, document_id="doc-rb")
            _insert(conn, t["bundles"], id=bundle_id, project_id=project_id, bundle_hash="b" * 64,
                    manifest={}, state="sealed", manifest_version="bundle/0")
            for origin, doc_id in (("cloud", None), ("desktop", "arr-1"), ("desktop", "arr-2")):
                arr_id, draft_id = uuid.uuid4(), uuid.uuid4()
                _insert(conn, t["arrangements"], id=arr_id, project_id=project_id, origin=origin,
                        doc_id=doc_id, created_at=datetime(2026, 9, 29))
                _insert(conn, t["drafts"], id=draft_id, arrangement_id=arr_id, bundle_id=bundle_id,
                        contract={}, contract_hash="h", seed=0, generator_version="g",
                        status="ready", origin=origin, created_at=datetime(2026, 9, 29),
                        doc={"id": doc_id} if doc_id else None)
        Session = sessionmaker(bind=engine)
        with Session() as session:
            assert drop_desktop_lineages(session, apply=False) == {"arrangements": 2, "drafts": 2}
            assert drop_desktop_lineages(session, apply=True) == {"arrangements": 2, "drafts": 2}
        _alembic(fresh_db, monkeypatch, "downgrade", "011")
        with engine.connect() as conn:
            assert conn.exec_driver_sql("SELECT count(*) FROM arrangements").scalar() == 1
            assert conn.exec_driver_sql("SELECT count(*) FROM drafts").scalar() == 1
        assert _revision(engine) == "011"
    finally:
        engine.dispose()


# ---------------------------------------------------------------------------
# Concurrency, through the real routes
# ---------------------------------------------------------------------------

@pytest.fixture
def pg_api(fresh_db, monkeypatch):
    from fastapi.testclient import TestClient

    from app.auth import get_current_user_claims
    from app.db import get_db
    from app.main import app
    from app.services.arranger.contract_bridge import get_contract_engine
    from app.services.arranger.storage import get_storage
    from tests.arranger_fixtures import FakeStorage
    from tests.fake_contract import FakeContractEngine

    _alembic(fresh_db, monkeypatch, "upgrade", "head")
    engine = sa.create_engine(fresh_db, pool_size=24, max_overflow=8)
    Session = sessionmaker(bind=engine, autocommit=False, autoflush=False)

    def override_get_db():
        db = Session()
        try:
            yield db
        finally:
            db.close()

    class SlowEngine(FakeContractEngine):
        """Holds every writer inside the engine at once: the widest race."""

        def __init__(self):
            super().__init__()
            self.intervals = []
            self._lock = threading.Lock()

        def apply(self, *args, **kwargs):
            start = time.perf_counter()
            time.sleep(0.3)
            out = super().apply(*args, **kwargs)
            with self._lock:
                self.intervals.append((start, time.perf_counter()))
            return out

        def lower(self, *args, **kwargs):
            time.sleep(0.3)  # first syncs race past the existence check together
            return super().lower(*args, **kwargs)

    storage, contract_engine = FakeStorage(), SlowEngine()
    import app.routes.arranger as arranger_routes
    import app.routes.arranger_sync as sync_routes
    monkeypatch.setattr(arranger_routes, "get_storage", lambda: storage)
    monkeypatch.setattr(sync_routes, "get_storage", lambda: storage)
    app.dependency_overrides.update({
        get_db: override_get_db,
        get_current_user_claims: lambda: {"sub": "pg_user", "email": "pg@example.com"},
        get_storage: lambda: storage,
        get_contract_engine: lambda: contract_engine,
    })
    try:
        with TestClient(app) as client:
            yield client, Session, storage, contract_engine
    finally:
        app.dependency_overrides.clear()
        engine.dispose()


def _push(client, Session, storage):
    from app.models.user import User
    from app.services.arranger.storage import blob_key
    from tests.arranger_fixtures import make_manifest

    manifest = make_manifest()
    plan = client.post("/v1/arranger/bundles",
                       json={"document_id": "doc-pg", "title": "T", "manifest": manifest}).json()
    with Session() as db:
        user = db.query(User).filter(User.clerk_user_id == "pg_user").one()
        for f in manifest["files"]:
            storage.objects[blob_key(str(user.id), plan["project_id"], f["sha256"])] = f["size_bytes"]
    assert client.post(f"/v1/arranger/bundles/{plan['bundle_id']}/finalize").json()["state"] == "sealed"
    return plan


def _overlapping(intervals) -> int:
    return sum(1 for i, a in enumerate(intervals) for b in intervals[i + 1:]
               if a[0] < b[1] and b[0] < a[1])


def test_concurrent_ops_on_one_head_have_exactly_one_winner(pg_api):
    from app.models.arranger import Arrangement, Draft
    from tests.fake_contract import FakeContractEngine, seeded_doc

    client, Session, storage, engine = pg_api
    plan = _push(client, Session, storage)
    root = client.post(f"/v1/arranger/projects/{plan['project_id']}/arrangements",
                       json={"doc": seeded_doc("arr-1", ["sc_a", "sc_b"]),
                             "contract_version": FakeContractEngine.VERSION}).json()
    writers = 8

    def write(i):
        return client.post(f"/v1/arranger/drafts/{root['draft_id']}/ops", json={
            "ops": [{"op": "rename_arrangement", "arrangementId": "arr-1", "name": f"writer-{i}"}],
            "contract_version": FakeContractEngine.VERSION})

    with concurrent.futures.ThreadPoolExecutor(max_workers=writers) as pool:
        responses = list(pool.map(write, range(writers)))

    assert _overlapping(engine.intervals) >= writers - 1, "the writers never actually raced"
    winners = [r for r in responses if r.status_code == 200]
    losers = [r for r in responses if r.status_code == 409]
    assert len(winners) == 1 and len(losers) == writers - 1, [r.status_code for r in responses]
    win = winners[0].json()
    for loser in losers:
        detail = loser.json()["detail"]
        assert detail["error"] == "stale_head" and detail["head_draft_id"] == win["draft_id"]
        assert detail["ops_since"] == win["applied"]
    with Session() as db:
        arrangement = db.query(Arrangement).filter(Arrangement.doc_id == "arr-1").one()
        assert str(arrangement.head_draft_id) == win["draft_id"]
        lineage = db.query(Draft).filter(Draft.arrangement_id == arrangement.id).all()
        assert len(lineage) == 2  # the root and ONE child
        assert arrangement.title == win["applied"][0]["name"]


def test_concurrent_first_syncs_of_one_doc_make_one_lineage(pg_api):
    from app.models.arranger import Arrangement
    from tests.fake_contract import FakeContractEngine, seeded_doc

    client, Session, storage, _engine = pg_api
    plan = _push(client, Session, storage)
    attempts = 6

    def first_sync(_i):
        return client.post(f"/v1/arranger/projects/{plan['project_id']}/arrangements",
                           json={"doc": seeded_doc("arr-x", ["sc_a"]),
                                 "contract_version": FakeContractEngine.VERSION})

    with concurrent.futures.ThreadPoolExecutor(max_workers=attempts) as pool:
        responses = list(pool.map(first_sync, range(attempts)))
    codes = sorted(r.status_code for r in responses)
    assert codes == [201] + [409] * (attempts - 1), codes
    assert all(r.json()["detail"]["error"] == "arrangement_exists"
               for r in responses if r.status_code == 409)
    with Session() as db:
        assert db.query(Arrangement).filter(Arrangement.doc_id == "arr-x").count() == 1


def test_concurrent_relinks_serialize_and_never_split_doc_from_head(pg_api):
    """D-051: N concurrent relinks of one project (distinct new docs) all land,
    one after another under the lineage lock — each reports the doc it
    displaced, those form ONE chain, and the lineage's doc_id always names
    its head's doc."""
    from app.models.arranger import Arrangement, Draft
    from tests.fake_contract import FakeContractEngine, seeded_doc

    client, Session, storage, _engine = pg_api
    plan = _push(client, Session, storage)
    first = client.post(f"/v1/arranger/projects/{plan['project_id']}/arrangements",
                        json={"doc": seeded_doc("arr-0", ["sc_a"]),
                              "contract_version": FakeContractEngine.VERSION})
    assert first.status_code == 201
    attempts = 6

    def relink(i):
        return client.post(f"/v1/arranger/projects/{plan['project_id']}/arrangements",
                           json={"doc": seeded_doc(f"arr-r{i}", ["sc_a"]), "relink": True,
                                 "contract_version": FakeContractEngine.VERSION})

    with concurrent.futures.ThreadPoolExecutor(max_workers=attempts) as pool:
        responses = list(pool.map(relink, range(attempts)))
    assert [r.status_code for r in responses] == [201] * attempts, [r.text for r in responses]
    bodies = [r.json() for r in responses]
    assert all(b["relinked"] and b["arrangement_id"] == first.json()["arrangement_id"] for b in bodies)
    displaced = [b["previous_doc_id"] for b in bodies]
    assert len(set(displaced)) == attempts and "arr-0" in displaced  # one chain, no lost update
    with Session() as db:
        [lineage] = db.query(Arrangement).filter(Arrangement.origin == "desktop").all()
        head = db.get(Draft, lineage.head_draft_id)
        assert head.doc["id"] == lineage.doc_id
        assert lineage.doc_id not in displaced  # the last relink holds it
        assert db.query(Draft).filter(Draft.arrangement_id == lineage.id).count() == 1 + attempts


def test_concurrent_mints_of_a_share_link_make_one_live_link(pg_api, monkeypatch):
    """S-075: the partial unique index (one live link per arrangement) holds
    under real concurrency, and every racer gets the SAME token back."""
    from cryptography.fernet import Fernet

    from app.config import settings
    from app.models.arranger import Arrangement, ArrangementShare
    from tests.fake_contract import FakeContractEngine, seeded_doc

    monkeypatch.setattr(settings, "arranger_share_key", Fernet.generate_key().decode())
    client, Session, storage, _engine = pg_api
    plan = _push(client, Session, storage)
    root = client.post(f"/v1/arranger/projects/{plan['project_id']}/arrangements",
                       json={"doc": seeded_doc("arr-s", ["sc_a"]),
                             "contract_version": FakeContractEngine.VERSION}).json()
    with Session() as db:
        arrangement_id = db.query(Arrangement).filter(Arrangement.doc_id == "arr-s").one().id
    racers = 8

    def mint(_i):
        return client.post(f"/v1/arranger/arrangements/{arrangement_id}/share")

    with concurrent.futures.ThreadPoolExecutor(max_workers=racers) as pool:
        responses = list(pool.map(mint, range(racers)))
    assert [r.status_code for r in responses] == [201] * racers
    assert len({r.json()["share"]["token"] for r in responses}) == 1
    with Session() as db:
        live = db.query(ArrangementShare).filter(ArrangementShare.arrangement_id == arrangement_id,
                                                 ArrangementShare.revoked_at.is_(None)).count()
        assert live == 1
    assert root["draft_id"]


def test_concurrent_share_opens_queue_one_preview_and_charge_once(pg_api, monkeypatch):
    """S-198: in on_demand mode N simultaneous opens of a head's share link
    claim it under the row lock — exactly ONE render job, ONE quota charge."""
    from cryptography.fernet import Fernet

    from app.config import settings
    from app.models.arranger import Arrangement, RenderJob, UserArrangerUsage
    from tests.fake_contract import FakeContractEngine, seeded_doc

    monkeypatch.setattr(settings, "arranger_share_key", Fernet.generate_key().decode())
    monkeypatch.setattr(settings, "arranger_preview_mode", "on_demand")
    from app.routes import arranger_share
    arranger_share.share_limiter.reset()
    client, Session, storage, _engine = pg_api
    plan = _push(client, Session, storage)
    root = client.post(f"/v1/arranger/projects/{plan['project_id']}/arrangements",
                       json={"doc": seeded_doc("arr-p", ["sc_a"]),
                             "contract_version": FakeContractEngine.VERSION}).json()
    with Session() as db:
        arrangement_id = db.query(Arrangement).filter(Arrangement.doc_id == "arr-p").one().id
    token = client.post(f"/v1/arranger/arrangements/{arrangement_id}/share").json()["share"]["token"]
    with Session() as db:  # the push's own cloud auto-draft already reserved one render
        before = sum(r.renders_used for r in db.query(UserArrangerUsage).all())
    racers = 8

    def open_link(_i):
        return client.get(f"/v1/arranger/share/{token}")

    with concurrent.futures.ThreadPoolExecutor(max_workers=racers) as pool:
        responses = list(pool.map(open_link, range(racers)))
    assert [r.status_code for r in responses] == [200] * racers
    assert all(r.json()["preview_status"] == "queued" for r in responses)
    with Session() as db:
        jobs = db.query(RenderJob).filter(RenderJob.draft_id == uuid.UUID(root["draft_id"])).count()
        charged = sum(r.renders_used for r in db.query(UserArrangerUsage).all()) - before
    assert jobs == 1 and charged == 1
    arranger_share.share_limiter.reset()


def test_concurrent_sidecar_claims_never_share_a_job(pg_api, monkeypatch):
    """S-198: workers claim stem-sidecar jobs with FOR UPDATE SKIP LOCKED —
    under real concurrency every job goes to exactly one claimer."""
    from app.config import settings
    from app.models.arranger import Project, StemSidecar
    from app.models.user import User
    from app.worker import sidecar

    client, Session, storage, _engine = pg_api
    plan = _push(client, Session, storage)
    with Session() as db:
        project = db.get(Project, uuid.UUID(plan["project_id"]))
        user = db.query(User).filter(User.clerk_user_id == "pg_user").one()
        for n in range(24):
            db.add(StemSidecar(user_id=user.id, project_id=project.id, sha256=f"{n:064x}",
                               format="flac", state="pending"))
        db.commit()
    barrier = threading.Barrier(6)

    def worker(i):
        got = []
        barrier.wait()
        with Session() as db:
            while True:
                job = sidecar.claim(db, f"m{i}")
                if job is None:
                    return got
                got.append(job)

    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
        claimed = [job for jobs in pool.map(worker, range(6)) for job in jobs]
    assert len(claimed) == 24 and len(set(claimed)) == 24
    with Session() as db:
        assert db.query(StemSidecar).filter(StemSidecar.state == "running").count() == 24
    assert settings.arranger_stem_sidecars is False  # the switch stays off; claims are table-level


def test_an_expected_head_relink_and_a_push_race_cleanly(pg_api):
    """S-203: a desktop relink with expected_head=H and a phone push on H,
    both inside the (slow) engine at once, serialize at the lineage lock:
    exactly ONE lands, the other gets 409 stale_head — never a displaced edit,
    and the lineage's doc_id always names its head's doc."""
    from app.models.arranger import Arrangement, Draft
    from tests.fake_contract import FakeContractEngine, seeded_doc

    client, Session, storage, slow = pg_api
    plan = _push(client, Session, storage)
    root = client.post(f"/v1/arranger/projects/{plan['project_id']}/arrangements",
                       json={"doc": seeded_doc("arr-h", ["sc_a"]),
                             "contract_version": FakeContractEngine.VERSION}).json()
    head = root["draft_id"]
    # Deterministic order: the relink's lowering outlasts the push's apply, so
    # the push takes the lock first and the relink MUST see a moved head.
    real_lower = slow.lower

    def slower_lower(*args, **kwargs):
        time.sleep(0.4)
        return real_lower(*args, **kwargs)

    slow.lower = slower_lower

    def relink(_):
        return client.post(f"/v1/arranger/projects/{plan['project_id']}/arrangements",
                           json={"doc": seeded_doc("arr-desk", ["sc_a"]), "relink": True,
                                 "expected_head": head, "contract_version": FakeContractEngine.VERSION})

    def push_ops(_):
        return client.post(f"/v1/arranger/drafts/{head}/ops", json={
            "ops": [{"op": "rename_arrangement", "arrangementId": "arr-h", "name": "phone"}],
            "contract_version": FakeContractEngine.VERSION})

    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        r_future, p_future = pool.submit(relink, 0), pool.submit(push_ops, 0)
        r, p = r_future.result(), p_future.result()
    assert p.status_code == 200, p.text[:200]  # the phone's edit lands …
    assert r.status_code == 409, r.text[:200]  # … and the relink is told, not allowed to displace it
    assert r.json()["detail"]["error"] == "stale_head"
    assert r.json()["detail"]["ops_since"] == p.json()["applied"]
    with Session() as db:
        lineage = db.get(Arrangement, uuid.UUID(root["arrangement_id"]))
        assert lineage.doc_id == "arr-h" and str(lineage.head_draft_id) == p.json()["draft_id"]
        assert db.get(Draft, lineage.head_draft_id).doc["id"] == lineage.doc_id


def test_concurrent_begins_adopt_each_uploaded_blob_once(pg_api):
    """D-089: two begins of one manifest at the same instant (a retried
    background upload) after an earlier session uploaded every file: both
    answer 200 with everything skipped, each blob is ledgered ONCE and its
    bytes counted ONCE, and the reservation is given back exactly once."""
    from app.models.arranger import Blob, UserArrangerStorage
    from app.models.user import User
    from app.services.arranger.storage import blob_key
    from tests.arranger_fixtures import make_manifest

    client, Session, storage, _engine = pg_api
    manifest = make_manifest()
    body = {"document_id": "doc-trickle", "title": "T", "manifest": manifest}
    plan = client.post("/v1/arranger/bundles", json=body).json()
    with Session() as db:
        user_id = db.query(User).filter(User.clerk_user_id == "pg_user").one().id
    for f in manifest["files"]:
        storage.objects[blob_key(str(user_id), plan["project_id"], f["sha256"])] = f["size_bytes"]
    real_head = storage.head_size

    def slow_head(key):
        time.sleep(0.05)  # widen the window: both begins are inside before either commits
        return real_head(key)

    storage.head_size = slow_head
    barrier = threading.Barrier(2)

    def go(_):
        barrier.wait()
        return client.post("/v1/arranger/bundles", json=body)

    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        a, b = list(pool.map(go, range(2)))
    everything = sorted({f["sha256"] for f in manifest["files"]})
    assert (a.status_code, b.status_code) == (200, 200), (a.text[:200], b.text[:200])
    assert sorted(a.json()["skipped"]) == everything and a.json()["upload"] == []
    assert sorted(b.json()["skipped"]) == everything and b.json()["upload"] == []
    with Session() as db:
        assert db.query(Blob).filter(Blob.user_id == user_id).count() == len(everything)
        row = db.get(UserArrangerStorage, user_id)
        assert row.bytes_used == 5_000_000 and row.bytes_reserved == 0


def _trickle_setup(pg_api, doc="doc-trickle"):
    from app.models.user import User
    from tests.arranger_fixtures import make_manifest

    client, Session, storage, _engine = pg_api
    manifest = make_manifest()
    plan = client.post("/v1/arranger/bundles", json={"document_id": doc, "title": "T", "manifest": manifest}).json()
    with Session() as db:
        user_id = db.query(User).filter(User.clerk_user_id == "pg_user").one().id
    real_head = storage.head_size

    def slow_head(key):
        time.sleep(0.05)
        return real_head(key)

    storage.head_size = slow_head
    return client, Session, storage, manifest, plan, user_id


def _both(client, bodies):
    barrier = threading.Barrier(len(bodies))

    def go(body):
        barrier.wait()
        return client.post("/v1/arranger/bundles", json=body)

    with concurrent.futures.ThreadPoolExecutor(max_workers=len(bodies)) as pool:
        return list(pool.map(go, bodies))


def test_concurrent_begins_of_different_manifests_ledger_a_shared_blob_once(pg_api):
    """D-089: two devices begin DIFFERENT manifests (no shared bundle lock)
    that both reference blobs an earlier session uploaded: no 500, each
    shared blob ledgered once and counted once."""
    from app.models.arranger import Blob, UserArrangerStorage
    from app.services.arranger.storage import blob_key

    client, Session, storage, manifest, plan, user_id = _trickle_setup(pg_api)
    shared = [f for f in manifest["files"][1:]]
    for f in shared:
        storage.objects[blob_key(str(user_id), plan["project_id"], f["sha256"])] = f["size_bytes"]
    edited = __import__("copy").deepcopy(manifest)
    edited["files"][0]["sha256"] = "e" * 64
    edited["scenes"][0]["stems"][0]["content_hash"] = "e" * 64
    a, b = _both(client, [{"document_id": "doc-trickle", "title": "T", "manifest": manifest},
                          {"document_id": "doc-trickle", "title": "T", "manifest": edited}])
    assert (a.status_code, b.status_code) == (200, 200), (a.text[:300], b.text[:300])
    want = sorted(f["sha256"] for f in shared)
    assert sorted(a.json()["skipped"]) == want and sorted(b.json()["skipped"]) == want
    with Session() as db:
        assert db.query(Blob).filter(Blob.user_id == user_id).count() == len(shared)
        assert db.get(UserArrangerStorage, user_id).bytes_used == sum(f["size_bytes"] for f in shared)


def test_concurrent_resumes_of_one_bundle_give_its_reservation_back_once(pg_api):
    """D-089: two begins resuming ONE bundle whose files all arrived, while
    another bundle holds its own reservation: the resumed bundle's
    reservation is released exactly once — the other one stays reserved."""
    from app.models.arranger import UserArrangerStorage
    from app.services.arranger.storage import blob_key

    client, Session, storage, manifest, plan, user_id = _trickle_setup(pg_api)
    other = __import__("copy").deepcopy(manifest)
    for i, f in enumerate(other["files"]):
        f["sha256"] = f"{i}" * 64
        other["scenes"][0 if i < 3 else 1]["stems"][i if i < 3 else i - 3]["content_hash"] = f["sha256"]
    held = client.post("/v1/arranger/bundles", json={"document_id": "doc-other", "title": "O", "manifest": other})
    assert held.status_code == 200, held.text[:300]
    for f in manifest["files"]:
        storage.objects[blob_key(str(user_id), plan["project_id"], f["sha256"])] = f["size_bytes"]
    body = {"document_id": "doc-trickle", "title": "T", "manifest": manifest}
    a, b = _both(client, [body, body])
    assert (a.status_code, b.status_code) == (200, 200), (a.text[:300], b.text[:300])
    with Session() as db:
        row = db.get(UserArrangerStorage, user_id)
        assert row.bytes_used == 5_000_000
        assert row.bytes_reserved == 5_000_000  # the OTHER bundle's, intact

