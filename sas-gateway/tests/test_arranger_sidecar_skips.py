"""Stem sidecars that aren't worth making, or can't be made exactly, are
'skipped', never 'failed' (yapyap's first desktop sync, 2026-10-03: a 1-frame
J14 tail "failed" Opus after 3 attempts). A skip is final, needs no retry, and
the web just plays the WAV:

- a source shorter than 20 ms (Opus can't round-trip ≤ 647 frames @ 48 kHz
  exactly on ffmpeg 7.1.5 or 8.0 — measured — and such a WAV is tiny anyway);
- a source the codec can't take (Opus from a non-48 kHz WAV);
- a copy no smaller than its WAV (any tiny FLAC: ~8 KB of fixed overhead).

Migration 016 lets the state column say 'skipped' and re-queues every
'failed' row once, so the new rules judge them again."""
import importlib.util
import os
import shutil
import uuid
from datetime import datetime
from pathlib import Path

import pytest
import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations

from app.config import settings
from app.models.arranger import StemSidecar
from app.worker import sidecar
from tests.test_arranger_stem_sidecars import _write_wav, sidecars_on  # noqa: F401
from tests.test_arranger_sync_api import api, engine, fake_storage, push  # noqa: F401

HAS_FFMPEG = shutil.which(settings.arranger_ffmpeg_path) is not None
VERSIONS = Path(__file__).resolve().parents[1] / "alembic" / "versions"


def _job(api, fake_storage, db, monkeypatch, tmp_path, src, fmt="opus"):
    monkeypatch.setattr(settings, "arranger_stem_sidecar_format", fmt)
    push(api, fake_storage, db)
    job = sidecar.claim(db, "m1")
    monkeypatch.setattr(sidecar, "_download", lambda *a, **k: str(src))
    uploads = []
    monkeypatch.setattr(fake_storage, "upload_file", lambda *a, **k: uploads.append(a), raising=False)
    return job, uploads


@pytest.mark.parametrize("frames", [1, 647, 959])
def test_a_source_shorter_than_20ms_is_skipped_without_encoding(api, fake_storage, db, sidecars_on,
                                                                  monkeypatch, tmp_path, frames):
    src = tmp_path / "tail.wav"
    _write_wav(src, frames, 2)
    job, uploads = _job(api, fake_storage, db, monkeypatch, tmp_path, src)

    def no_encode(*_a):
        raise AssertionError("a skip must not encode")

    monkeypatch.setattr(sidecar, "encode", no_encode)
    sidecar.run_one(db, fake_storage, job, str(tmp_path / "work"))
    row = db.get(StemSidecar, job)
    assert row.state == "skipped" and row.attempts == 0 and uploads == []
    assert row.frames == frames and row.sample_rate == 48000 and row.finished_at is not None
    assert "20 ms" in row.error and row.claimed_by is None


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not installed")
def test_20ms_is_long_enough_for_an_exact_opus_copy(api, fake_storage, db, sidecars_on, monkeypatch, tmp_path):
    src = tmp_path / "short.wav"
    _write_wav(src, 960, 2)
    job, uploads = _job(api, fake_storage, db, monkeypatch, tmp_path, src)
    sidecar.run_one(db, fake_storage, job, str(tmp_path / "work"))
    row = db.get(StemSidecar, job)
    assert row.state == "done" and row.frames == 960 and len(uploads) == 1


def test_a_copy_no_smaller_than_its_wav_is_skipped(api, fake_storage, db, sidecars_on, monkeypatch, tmp_path):
    src = tmp_path / "stem.wav"
    _write_wav(src, 4800, 2)
    job, uploads = _job(api, fake_storage, db, monkeypatch, tmp_path, src, fmt="flac")

    def fat_encode(_fmt, _src, work):
        os.makedirs(work, exist_ok=True)
        out = os.path.join(work, "sidecar.flac")
        with open(out, "wb") as f:
            f.write(b"\0" * (os.path.getsize(src) + 1))
        return out

    monkeypatch.setattr(sidecar, "encode", fat_encode)
    monkeypatch.setattr(sidecar, "verify", lambda *a: None)
    sidecar.run_one(db, fake_storage, job, str(tmp_path / "work"))
    row = db.get(StemSidecar, job)
    assert row.state == "skipped" and row.attempts == 0 and uploads == []
    assert "no smaller than the WAV" in row.error


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not installed")
def test_a_tiny_real_flac_is_skipped_too(api, fake_storage, db, sidecars_on, monkeypatch, tmp_path):
    src = tmp_path / "tiny.wav"
    _write_wav(src, 1000, 2)  # ≥ 20 ms, but FLAC's fixed overhead outweighs ~6 KB of PCM
    job, uploads = _job(api, fake_storage, db, monkeypatch, tmp_path, src, fmt="flac")
    sidecar.run_one(db, fake_storage, job, str(tmp_path / "work"))
    row = db.get(StemSidecar, job)
    assert row.state == "skipped" and uploads == []


def test_an_opus_copy_of_a_44k_source_is_skipped_at_once(api, fake_storage, db, sidecars_on, monkeypatch, tmp_path):
    src = tmp_path / "s44.wav"
    _write_wav(src, 44100, 2, rate=44100)
    job, uploads = _job(api, fake_storage, db, monkeypatch, tmp_path, src)
    monkeypatch.setattr(sidecar, "encode", lambda *a: (_ for _ in ()).throw(AssertionError("no encode")))
    sidecar.run_one(db, fake_storage, job, str(tmp_path / "work"))
    row = db.get(StemSidecar, job)
    assert row.state == "skipped" and row.attempts == 0 and "48 kHz" in row.error and uploads == []


def test_a_skipped_row_is_never_claimed_and_stem_urls_point_at_the_wav(api, fake_storage, db, sidecars_on):
    from tests.test_arranger_stem_sidecars import _first_sync
    _plan, root = _first_sync(api, fake_storage, db)
    for row in db.query(StemSidecar).all():
        row.state, row.error = "skipped", "shorter than 20 ms"
    db.commit()
    assert sidecar.claim(db, "m1") is None
    body = api.post(f"/v1/arranger/drafts/{root['draft_id']}/stem-urls", json={}).json()
    assert body["urls"]  # the WAVs, as ever
    assert body["sidecars"]["urls"] == {} and body["sidecars"]["pending"] == []
    assert {r.state for r in db.query(StemSidecar).all()} == {"skipped"}  # self-heal doesn't re-queue a skip


# -- migration 016 ------------------------------------------------------------

def _load(name):
    path = next(VERSIONS.glob(f"{name}_*.py"))
    spec = importlib.util.spec_from_file_location(f"mig{name}", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _run(eng, step):
    with eng.begin() as conn:
        with Operations.context(MigrationContext.configure(conn)):
            step()


def _insert(conn, state, attempts=0, error=None):
    conn.execute(sa.text(
        "INSERT INTO stem_sidecars (user_id, project_id, sha256, format, state, attempts, error, created_at) "
        "VALUES (:u, :p, :s, 'opus', :st, :a, :e, :c)"),
        {"u": uuid.uuid4().hex, "p": uuid.uuid4().hex, "s": uuid.uuid4().hex * 2, "st": state,
         "a": attempts, "e": error, "c": datetime(2026, 10, 3)})


@pytest.fixture
def mig_engine(tmp_path):
    eng = sa.create_engine(f"sqlite:///{tmp_path / 'pre016.db'}")
    md = sa.MetaData()
    sa.Table("users", md, sa.Column("id", sa.Uuid(), primary_key=True))
    sa.Table("projects", md, sa.Column("id", sa.Uuid(), primary_key=True))
    md.create_all(eng)
    _run(eng, _load("014").upgrade)
    return eng


def test_016_follows_015():
    mig = _load("016")
    assert mig.revision == "016" and mig.down_revision == "015"


def test_016_allows_skipped_and_requeues_failed_rows_once(mig_engine):
    with mig_engine.begin() as conn:
        _insert(conn, "failed", 3, "Opus decodes to 313 frames, the WAV has 1")
        _insert(conn, "done")
        with pytest.raises(sa.exc.IntegrityError):
            with conn.begin_nested():
                _insert(conn, "skipped")  # 014 doesn't know it
    _run(mig_engine, _load("016").upgrade)
    with mig_engine.begin() as conn:
        rows = conn.execute(sa.text("SELECT state, attempts, error FROM stem_sidecars ORDER BY state")).all()
        assert [tuple(r) for r in rows] == [("done", 0, None), ("pending", 0, None)]
        _insert(conn, "skipped")
        with pytest.raises(sa.exc.IntegrityError):
            with conn.begin_nested():
                _insert(conn, "skipped-ish")


def test_016_downgrade_turns_skips_back_into_failures(mig_engine):
    _run(mig_engine, _load("016").upgrade)
    with mig_engine.begin() as conn:
        _insert(conn, "skipped", 0, "shorter than 20 ms")
    _run(mig_engine, _load("016").downgrade)
    with mig_engine.begin() as conn:
        assert conn.execute(sa.text("SELECT state FROM stem_sidecars")).scalar() == "failed"
        with pytest.raises(sa.exc.IntegrityError):
            with conn.begin_nested():
                _insert(conn, "skipped")
