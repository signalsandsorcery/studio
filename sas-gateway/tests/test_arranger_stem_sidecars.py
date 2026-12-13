"""S-198 (web parity P3, D-085 phones): compressed STEM SIDECARS made at seal,
for the web's Web Audio engine over cellular data. INERT by default
(ARRANGER_STEM_SIDECARS=false); the codec is a parameter
(ARRANGER_STEM_SIDECAR_FORMAT = flac | opus).

- Seal enqueues one `stem_sidecars` row per (project, WAV blob, format) the
  bundle references (stems and J14 cold/tail sidecars; never MIDI) —
  deduplicated across bundles. stem-urls self-heals pre-sidecar bundles.
- The worker transcodes at lower priority than renders and VERIFIES before
  uploading: FLAC must decode bit-exactly to the WAV's PCM; Opus must decode
  to exactly the WAV's frame count (pre-skip + end trim honoured). A failed
  check never uploads; three failures mark the row 'failed' (the web keeps
  the WAV). A copy that isn't worth making or can't be exact is 'skipped' at
  once (tests/test_arranger_sidecar_skips.py).
- Sidecar bytes are EXEMPT from the user storage quota (a derived cache,
  mgmt 2026-10-03); they live under the project prefix and go with it.
- stem-urls keeps `urls` (WAV — the desktop's Ableton export needs WAV)
  byte-identical, and ADDS `sidecars: {format, urls, pending}` when enabled.
"""
import shutil
import struct
import uuid
import wave
from datetime import datetime, timedelta

import pytest

from app.config import settings
from app.models.arranger import Bundle, Draft, StemSidecar
from app.worker import sidecar
from tests.arranger_fixtures import make_manifest
from tests.fake_contract import seeded_doc
from tests.test_arranger_sync_api import api, create, engine, fake_storage, push  # noqa: F401

HAS_FFMPEG = shutil.which(settings.arranger_ffmpeg_path) is not None


@pytest.fixture
def sidecars_on(monkeypatch):
    monkeypatch.setattr(settings, "arranger_stem_sidecars", True)
    monkeypatch.setattr(settings, "arranger_stem_sidecar_format", "flac")


def _rows(db, **filters):
    q = db.query(StemSidecar)
    for k, v in filters.items():
        q = q.filter(getattr(StemSidecar, k) == v)
    return q.all()


def _wav_shas(manifest):
    return sorted({f["sha256"] for f in manifest["files"] if f["logical_path"].endswith(".wav")})


# -- the switch -------------------------------------------------------------

def test_inert_by_default(api, fake_storage, db):
    """Off by default; when on, Opus-in-WebM is the measured phone default
    (S-198 measurement: ~1 MB per layer-minute vs FLAC's ~7, exact trims in
    Chrome / Android Chrome and Safari WebM)."""
    assert settings.arranger_stem_sidecars is False
    assert settings.arranger_stem_sidecar_format == "opus"
    push(api, fake_storage, db)
    assert db.query(StemSidecar).count() == 0


# -- enqueue at seal --------------------------------------------------------

def test_seal_enqueues_every_wav_blob_once(api, fake_storage, db, sidecars_on):
    manifest = make_manifest()
    manifest["files"].append({"sha256": "c" * 64, "size_bytes": 10, "logical_path": "midi/a.mid", "kind": "midi"})
    push(api, fake_storage, db, manifest=manifest)
    rows = _rows(db)
    assert sorted(r.sha256 for r in rows) == _wav_shas(manifest)
    assert {r.format for r in rows} == {"flac"} and {r.state for r in rows} == {"pending"}
    push(api, fake_storage, db, manifest=manifest)  # a second seal of the same blobs
    assert len(_rows(db)) == len(rows)


def test_a_new_format_gets_its_own_rows(api, fake_storage, db, sidecars_on, monkeypatch):
    push(api, fake_storage, db)
    monkeypatch.setattr(settings, "arranger_stem_sidecar_format", "opus")
    manifest = make_manifest()
    manifest["project"]["title"] = "a later seal"  # a new bundle over the same blobs
    push(api, fake_storage, db, manifest=manifest)
    rows = _rows(db)
    assert {r.format for r in rows} == {"flac", "opus"}
    assert sorted(r.sha256 for r in rows if r.format == "opus") == _wav_shas(manifest)


# -- stem-urls --------------------------------------------------------------

def _first_sync(api, fake_storage, db):
    plan = push(api, fake_storage, db)
    root = create(api, plan["project_id"], seeded_doc("arr-1", ["sc_a", "sc_b"])).json()
    return plan, root


def test_stem_urls_are_unchanged_when_off(api, fake_storage, db):
    _plan, root = _first_sync(api, fake_storage, db)
    body = api.post(f"/v1/arranger/drafts/{root['draft_id']}/stem-urls", json={}).json()
    assert set(body) == {"urls", "expires_in_seconds"}


def test_stem_urls_add_the_sidecars_and_keep_the_wavs(api, fake_storage, db, sidecars_on):
    plan, root = _first_sync(api, fake_storage, db)
    project = uuid.UUID(plan["project_id"])
    shas = sorted(r.sha256 for r in _rows(db, project_id=project))
    done = shas[0]
    row = next(r for r in _rows(db, project_id=project) if r.sha256 == done)
    row.state, row.bytes, row.frames, row.sample_rate = "done", 123, 1440000, 48000
    db.commit()
    body = api.post(f"/v1/arranger/drafts/{root['draft_id']}/stem-urls", json={}).json()
    draft = db.get(Draft, uuid.UUID(root["draft_id"]))
    stems = sorted({r["content_hash"] for r in draft.contract["stem_refs"].values()})
    assert sorted(body["urls"]) == stems  # the WAV map, as before
    assert body["sidecars"]["format"] == "flac"
    if done in stems:
        assert list(body["sidecars"]["urls"]) == [done]
        assert body["sidecars"]["urls"][done].split("?")[0].endswith(f"{done}.flac")
    assert done not in body["sidecars"]["pending"]
    if done in stems:  # the web checks decoded buffer.length against these (and falls back to the WAV)
        assert body["sidecars"]["frames"] == {done: 1440000}
        assert body["sidecars"]["sample_rates"] == {done: 48000}
    assert set(body["sidecars"]["pending"]) | set(body["sidecars"]["urls"]) == set(stems)


def test_stem_urls_self_heal_a_bundle_sealed_before_sidecars(api, fake_storage, db, monkeypatch):
    _plan, root = _first_sync(api, fake_storage, db)  # sealed with sidecars OFF
    assert db.query(StemSidecar).count() == 0
    monkeypatch.setattr(settings, "arranger_stem_sidecars", True)
    body = api.post(f"/v1/arranger/drafts/{root['draft_id']}/stem-urls", json={}).json()
    assert body["sidecars"]["urls"] == {} and body["sidecars"]["pending"]
    assert db.query(StemSidecar).count() == len(body["sidecars"]["pending"])


# -- claim / reap -----------------------------------------------------------

def test_claim_takes_one_pending_and_reaps_stale_running(api, fake_storage, db, sidecars_on):
    push(api, fake_storage, db)
    first = sidecar.claim(db, "m1")
    assert first is not None and db.get(StemSidecar, first).state == "running"
    stale = db.get(StemSidecar, first)
    stale.heartbeat_at = datetime.utcnow() - timedelta(seconds=settings.arranger_worker_reap_seconds + 5)
    db.commit()
    assert sidecar.reap_stale(db) == 1 and db.get(StemSidecar, first).state == "pending"


# -- transcode + verify (real ffmpeg) ----------------------------------------

def _write_wav(path, frames, channels=2, rate=48000, width=3):
    with wave.open(str(path), "wb") as w:
        w.setnchannels(channels)
        w.setsampwidth(width)
        w.setframerate(rate)
        data = bytearray()
        for n in range(frames):
            for c in range(channels):
                v = int(((n * 7919 + c * 104729) % 4_000_000) - 2_000_000)
                data += struct.pack("<i", v)[:width]
        w.writeframes(bytes(data))


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not installed")
@pytest.mark.parametrize("frames, channels", [(48000, 2), (48001, 2), (12345, 1)])
def test_flac_is_bit_exact(tmp_path, frames, channels):
    src = tmp_path / "in.wav"
    _write_wav(src, frames, channels)
    out = sidecar.encode("flac", str(src), str(tmp_path))
    sidecar.verify("flac", str(src), out)  # raises on any difference


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not installed")
def test_opus_keeps_the_exact_frame_count(tmp_path):
    src = tmp_path / "in.wav"
    _write_wav(src, 96013, 2)
    out = sidecar.encode("opus", str(src), str(tmp_path))
    assert out.endswith(".webm")
    sidecar.verify("opus", str(src), out)


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not installed")
def test_opus_needs_a_48k_source(tmp_path):
    src = tmp_path / "in44.wav"
    _write_wav(src, 44100, 2, rate=44100)
    out = sidecar.encode("opus", str(src), str(tmp_path))
    with pytest.raises(sidecar.SidecarUnsupported):
        sidecar.verify("opus", str(src), out)


def test_a_failed_verification_never_uploads(api, fake_storage, db, sidecars_on, monkeypatch, tmp_path):
    push(api, fake_storage, db)
    job = sidecar.claim(db, "m1")
    _write_wav(tmp_path / "x.wav", 4800, 2)  # a real source: the worker reads its length before encoding
    monkeypatch.setattr(sidecar, "_download", lambda *a, **k: str(tmp_path / "x.wav"))
    monkeypatch.setattr(sidecar, "encode", lambda fmt, src, work: str(tmp_path / "x.flac"))

    def bad_verify(*_a):
        raise sidecar.SidecarError("decoded PCM differs")

    monkeypatch.setattr(sidecar, "verify", bad_verify)
    uploads = []
    monkeypatch.setattr(fake_storage, "upload_file", lambda *a, **k: uploads.append(a), raising=False)
    for attempt in range(3):
        sidecar.run_one(db, fake_storage, job, str(tmp_path / "work"))
        row = db.get(StemSidecar, job)
        if row.state == "pending":
            row.state = "running"
            db.commit()
    assert uploads == [] and db.get(StemSidecar, job).state == "failed"
    assert "differs" in db.get(StemSidecar, job).error


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not installed")
def test_a_job_end_to_end_uploads_the_verified_sidecar(api, fake_storage, db, sidecars_on, tmp_path, monkeypatch):
    plan = push(api, fake_storage, db)
    job = sidecar.claim(db, "m1")
    row = db.get(StemSidecar, job)
    src = tmp_path / "blob.wav"
    _write_wav(src, 4800, 2)
    monkeypatch.setattr(sidecar, "_download", lambda *a, **k: str(src))
    uploads = []
    monkeypatch.setattr(fake_storage, "upload_file",
                        lambda path, key, content_type=None: uploads.append((key, content_type)), raising=False)
    sidecar.run_one(db, fake_storage, job, str(tmp_path / "work"))
    row = db.get(StemSidecar, job)
    bundle = db.get(Bundle, uuid.UUID(plan["bundle_id"]))
    assert row.state == "done" and row.bytes and row.bytes > 0
    assert row.frames == 4800 and row.sample_rate == 48000
    [(key, ctype)] = uploads
    assert key.endswith(f"/blobs/{row.sha256}.flac") and ctype == "audio/flac"
    assert bundle is not None


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not installed")
def test_an_opus_job_uploads_webm(api, fake_storage, db, sidecars_on, tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "arranger_stem_sidecar_format", "opus")
    push(api, fake_storage, db)
    job = sidecar.claim(db, "m1")
    src = tmp_path / "blob.wav"
    _write_wav(src, 48000 * 2 + 7, 2)
    monkeypatch.setattr(sidecar, "_download", lambda *a, **k: str(src))
    uploads = []
    monkeypatch.setattr(fake_storage, "upload_file",
                        lambda path, key, content_type=None: uploads.append((key, content_type)), raising=False)
    sidecar.run_one(db, fake_storage, job, str(tmp_path / "work"))
    row = db.get(StemSidecar, job)
    assert row.state == "done" and row.frames == 96007 and row.sample_rate == 48000
    [(key, ctype)] = uploads
    assert key.endswith(f"/blobs/{row.sha256}.webm") and ctype == "audio/webm"


@pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not installed")
def test_an_unsupported_source_is_skipped_at_once(api, fake_storage, db, sidecars_on, tmp_path, monkeypatch):
    """A 44.1 kHz stem can't be an exact-length Opus copy: 'skipped' (not failed), no retries, the web keeps the WAV."""
    monkeypatch.setattr(settings, "arranger_stem_sidecar_format", "opus")
    push(api, fake_storage, db)
    job = sidecar.claim(db, "m1")
    src = tmp_path / "blob44.wav"
    _write_wav(src, 44100, 2, rate=44100)
    monkeypatch.setattr(sidecar, "_download", lambda *a, **k: str(src))
    sidecar.run_one(db, fake_storage, job, str(tmp_path / "work"))
    row = db.get(StemSidecar, job)
    assert row.state == "skipped" and row.attempts == 0 and "48 kHz" in row.error


# -- the worker loop ----------------------------------------------------------

def test_the_worker_makes_sidecars_only_when_no_render_waits(monkeypatch, sidecars_on):
    from app.worker import poller
    worker = poller.Worker("m1", storage=None)
    calls = []
    monkeypatch.setattr(sidecar, "claim", lambda db, machine: calls.append("claim") or 7)
    monkeypatch.setattr(sidecar, "run_one", lambda db, storage, job, work: calls.append(("run", job)))
    monkeypatch.setattr(sidecar, "reap_stale", lambda db: 0)
    assert worker.run_sidecar() is True and ("run", 7) in calls
    monkeypatch.setattr(settings, "arranger_stem_sidecars", False)
    calls.clear()
    assert worker.run_sidecar() is False and calls == []


def test_the_loop_runs_a_render_before_any_sidecar(monkeypatch, sidecars_on):
    from app.worker import poller
    worker = poller.Worker("m1", storage=None)
    order = []
    for name in ("reap_stale", "schedule_previews"):
        monkeypatch.setattr(worker, name, lambda: None)
    claims = iter([(1, "d"), None])
    monkeypatch.setattr(worker, "claim", lambda: next(claims, None))
    monkeypatch.setattr(worker, "run_one", lambda job, draft: order.append("render"))

    def sidecar_once():
        order.append("sidecar")
        worker.stop()
        return False

    monkeypatch.setattr(worker, "run_sidecar", sidecar_once)
    monkeypatch.setattr(worker, "_duel_loop", lambda: None)
    worker.run()
    assert order == ["render", "sidecar"]
