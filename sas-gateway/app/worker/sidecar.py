"""S-198: the worker's STEM SIDECAR jobs — compressed web copies of WAV
blobs (FLAC or Opus), VERIFIED before upload:

- FLAC must decode to exactly the WAV's PCM (bit-exact; same frames);
- Opus (lossy) must decode to exactly the WAV's frame count at 48 kHz —
  pre-skip and end trimming honoured — so loops stay sample-aligned.

A failed check never uploads; after MAX_ATTEMPTS the row is 'failed' and the
web keeps the WAV. A copy that isn't worth making or can't be exact is
'skipped' at once (final, no retries; the web plays the WAV): a source shorter
than MIN_SECONDS, one the codec can't take, or a copy no smaller than its WAV.
Runs only when no render is claimable (renders first).
"""
import hashlib
import logging
import os
import shutil
import subprocess
import wave
from datetime import datetime, timedelta
from typing import Optional

from sqlalchemy.orm import Session

from app.config import settings
from app.models.arranger import StemSidecar
from app.services.arranger.storage import SIDECAR_CONTENT_TYPE, sidecar_key
from app.worker import disk

logger = logging.getLogger(__name__)
MAX_ATTEMPTS = 3
# Opus can't round-trip a source of ≤ 647 frames @ 48 kHz exactly (it decodes
# 312 frames long; measured on ffmpeg 7.1.5 = prod and 8.0, 2026-10-03), and a
# WAV this short is a few KB anyway: below 20 ms the WAV is the web copy.
MIN_SECONDS = 0.02


class SidecarError(RuntimeError):
    pass


class SidecarSkip(SidecarError):
    """No web copy for this source — not a failure: the row is 'skipped' at
    once (never retried) and the web plays the WAV."""


class SidecarUnsupported(SidecarSkip):
    """The source can't have this kind of sidecar (e.g. Opus from 44.1 kHz)."""


def skip_reason(fmt: str, frames: int, rate: int) -> Optional[str]:
    """Why `fmt` gets no sidecar for this source (None: make one)."""
    if frames < rate * MIN_SECONDS:
        return f"shorter than {MIN_SECONDS * 1000:g} ms ({frames} frames at {rate} Hz): the WAV is the web copy"
    if fmt == "opus" and rate != 48000:
        return f"Opus sidecars need a 48 kHz source (got {rate} Hz)"
    return None


# -- the queue --------------------------------------------------------------

def claim(db: Session, machine_id: str) -> Optional[int]:
    row = (
        db.query(StemSidecar).filter(StemSidecar.state == "pending")
        .order_by(StemSidecar.id).with_for_update(skip_locked=True).first()
    )
    if row is None:
        db.rollback()
        return None
    row.state, row.claimed_by, row.heartbeat_at = "running", machine_id, datetime.utcnow()
    db.commit()
    return row.id


def reap_stale(db: Session) -> int:
    cutoff = datetime.utcnow() - timedelta(seconds=settings.arranger_worker_reap_seconds)
    rows = db.query(StemSidecar).filter(StemSidecar.state == "running",
                                        StemSidecar.heartbeat_at < cutoff).all()
    for row in rows:
        row.state, row.claimed_by = "pending", None
    db.commit()
    return len(rows)


# -- transcode + verify -----------------------------------------------------

def _ffmpeg(*args: str, capture: bool = False) -> bytes:
    proc = subprocess.run([settings.arranger_ffmpeg_path, "-nostdin", "-v", "error", *args],
                          capture_output=True)
    if proc.returncode != 0:
        raise SidecarError(f"ffmpeg failed: {proc.stderr.decode(errors='replace')[-500:]}")
    return proc.stdout if capture else b""


def encode(fmt: str, src: str, work_dir: str) -> str:
    os.makedirs(work_dir, exist_ok=True)
    if fmt == "flac":
        out = os.path.join(work_dir, "sidecar.flac")
        _ffmpeg("-y", "-i", src, "-map", "0:a:0", "-c:a", "flac", "-compression_level", "5", out)
    elif fmt == "opus":
        out = os.path.join(work_dir, "sidecar.webm")
        _ffmpeg("-y", "-i", src, "-map", "0:a:0", "-c:a", "libopus",
                "-b:a", f"{settings.arranger_stem_sidecar_opus_kbps}k", "-vbr", "on",
                "-application", "audio", "-f", "webm", out)
    else:
        raise SidecarError(f"unknown sidecar format {fmt!r}")
    return out


def _wav_info(path: str):
    with wave.open(path, "rb") as w:
        return w.getnframes(), w.getnchannels(), w.getframerate()


def verify(fmt: str, src: str, out: str) -> None:
    frames, channels, rate = _wav_info(src)
    if fmt == "flac":
        want = _ffmpeg("-i", src, "-f", "s32le", "-acodec", "pcm_s32le", "-", capture=True)
        got = _ffmpeg("-i", out, "-f", "s32le", "-acodec", "pcm_s32le", "-", capture=True)
        if len(got) != len(want) or hashlib.sha256(got).digest() != hashlib.sha256(want).digest():
            raise SidecarError(f"FLAC decoded PCM differs from the WAV ({len(got)} vs {len(want)} bytes)")
        return
    if fmt == "opus":
        if rate != 48000:
            raise SidecarUnsupported(f"Opus sidecars need a 48 kHz source (got {rate} Hz)")
        got = _ffmpeg("-i", out, "-f", "f32le", "-acodec", "pcm_f32le", "-ac", str(channels), "-", capture=True)
        got_frames = len(got) // (4 * channels)
        if got_frames != frames:
            raise SidecarError(f"Opus decodes to {got_frames} frames, the WAV has {frames}")
        return
    raise SidecarError(f"unknown sidecar format {fmt!r}")


def _download(storage, user_id: str, project_id: str, sha: str, cache_dir: str) -> str:
    from app.worker.render import ensure_blobs  # the content-addressed, sha-verified cache
    return ensure_blobs(storage, user_id, project_id, [sha], cache_dir)[sha]


def run_one(db: Session, storage, job_id: int, work_root: str) -> None:
    row = db.get(StemSidecar, job_id)
    if row is None:
        return
    work = os.path.join(work_root, f"sidecar_{job_id}")
    disk.hold_dir(work)  # S-384: the cleanup sweep leaves it alone
    try:
        src = _download(storage, str(row.user_id), str(row.project_id), row.sha256,
                        os.path.join(settings.arranger_data_dir, "blobs"))
        row.frames, _channels, row.sample_rate = _wav_info(src)
        reason = skip_reason(row.format, row.frames, row.sample_rate)
        if reason:
            raise SidecarSkip(reason)
        out = encode(row.format, src, work)
        verify(row.format, src, out)
        if os.path.getsize(out) >= os.path.getsize(src):
            raise SidecarSkip(f"the {row.format} copy ({os.path.getsize(out)} B) is no smaller than the WAV "
                              f"({os.path.getsize(src)} B)")
        storage.upload_file(out, sidecar_key(str(row.user_id), str(row.project_id), row.sha256, row.format),
                            content_type=SIDECAR_CONTENT_TYPE[row.format])
        row.state, row.bytes, row.error = "done", os.path.getsize(out), None
        row.finished_at = datetime.utcnow()
        logger.info("arranger.sidecar_done id=%s format=%s bytes=%d", row.id, row.format, row.bytes)
    except SidecarSkip as exc:  # final, and not an error: the web plays the WAV
        row.state, row.error, row.claimed_by = "skipped", str(exc)[-2000:], None
        row.finished_at = datetime.utcnow()
        logger.info("arranger.sidecar_skipped id=%s format=%s: %s", row.id, row.format, row.error[-200:])
    except Exception as exc:  # the job, not the worker, fails
        row.attempts = row.attempts + 1
        row.error = str(exc)[-2000:]
        row.state = "failed" if row.attempts >= MAX_ATTEMPTS else "pending"
        row.claimed_by = None
        logger.warning("arranger.sidecar_failed id=%s attempt=%d: %s", row.id, row.attempts, row.error[-200:])
    finally:
        db.commit()
        shutil.rmtree(work, ignore_errors=True)
        disk.release_dir(work)
