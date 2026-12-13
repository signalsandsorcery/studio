"""
S-384: keeps the worker's /data volume from filling up.

/data is never the only copy of anything:
- blobs/<sha> is a content-addressed cache of Tigris objects. ensure_blobs
  downloads a missing blob again.
- jobs/<id>, jobs/<id>_beds, jobs/sidecar_<id> and duels/<id> are per-job
  scratch.

Before this module nothing evicted the cache, and a crash (or the pre-08-14
bed leak) left scratch behind until renders failed ENOSPC (20 GB volume, 14 GB
of blobs + 6.3 GB of August *_beds on 2026-10-24).

Three mechanisms:
- run_cleanup: at worker startup, then every CLEANUP_INTERVAL_SECONDS.
  Evicts least-recently-used blobs down to BLOB_CACHE_CAP_BYTES, and sweeps
  scratch and stale *.part files that no job holds.
- ensure_free_space: called by ensure_blobs before each download. When free
  space is under LOW_DISK_FREE_BYTES it evicts until LOW_DISK_TARGET_FREE_BYTES
  are free, so the render evicts instead of failing.
- Leases: a job runs inside job_scope(), and every blob ensure_blobs hands it
  is leased until the job ends. Scratch dirs are held with hold_dir() /
  release_dir(). Nothing leased or held is ever removed.

The volume is mounted on exactly one worker machine (fly.toml [[mounts]]
processes = ['worker']), and every job that reads it runs in this process, so
the in-process leases are the complete set of in-flight users. The idle and
safety ages are the second fence.
"""
from __future__ import annotations

import logging
import os
import shutil
import threading
import time
from collections import Counter
from contextlib import contextmanager
from typing import Dict, Iterable, Iterator, List, Optional, Tuple

logger = logging.getLogger(__name__)

GiB = 1024 ** 3

# How often the worker's cleanup thread runs (the first run is at startup).
CLEANUP_INTERVAL_SECONDS = 15 * 60

# The blob cache's size cap: 40% of the 20 GB volume. One render's own blobs
# are hundreds of MB, so 8 GB still keeps every recently used project warm
# while leaving about 12 GB for scratch (a render's work dir holds its
# float mix and master, ~1 GB at most) and for downloads between runs.
BLOB_CACHE_CAP_BYTES = 8 * GiB

# A blob used this recently is never evicted, leased or not: the fence for
# a reader outside a job_scope. Every ensure_blobs hit refreshes the mtime.
BLOB_MIN_IDLE_SECONDS = 15 * 60

# Scratch (and *.part) that no job holds is removed only once its newest
# file is this old. Renders take minutes and the reaper requeues a silent
# job after 180 s, so two hours is well past any live job.
SCRATCH_SAFETY_AGE_SECONDS = 2 * 60 * 60

# The low-disk guard: below LOW_DISK_FREE_BYTES free, a download first
# evicts until LOW_DISK_TARGET_FREE_BYTES are free (a render's downloads and
# work dir fit in 2 GB; the gap stops it evicting on every download).
LOW_DISK_FREE_BYTES = 2 * GiB
LOW_DISK_TARGET_FREE_BYTES = 4 * GiB

SCRATCH_DIRS = ("jobs", "duels")
PART_SUFFIX = ".part"

_lock = threading.Lock()  # guards _blob_leases and _held_dirs
_evict_lock = threading.Lock()  # one eviction at a time
_blob_leases: Counter = Counter()
_held_dirs: Counter = Counter()
_tls = threading.local()


# -- leases ----------------------------------------------------------------

@contextmanager
def job_scope() -> Iterator[None]:
    """Hold every blob this thread leases (via lease_blobs) until the block
    exits. The poller wraps each render, duel and sidecar job in one."""
    outer = getattr(_tls, "held", None)
    _tls.held = Counter()
    try:
        yield
    finally:
        held, _tls.held = _tls.held, outer
        with _lock:
            for sha, n in held.items():
                _blob_leases[sha] -= n
                if _blob_leases[sha] <= 0:
                    del _blob_leases[sha]


def lease_blobs(hashes: Iterable[str]) -> None:
    """Lease blobs to the current job_scope (a no-op outside one). Taken
    BEFORE the cache is checked, so an eviction can never land between the
    existence check and the job's use of the file."""
    held = getattr(_tls, "held", None)
    if held is None:
        return
    with _lock:
        for sha in hashes:
            _blob_leases[sha] += 1
            held[sha] += 1


def hold_dir(path: str) -> None:
    """Mark a scratch dir in use (before it is created)."""
    with _lock:
        _held_dirs[os.path.realpath(path)] += 1


def release_dir(path: str) -> None:
    key = os.path.realpath(path)
    with _lock:
        _held_dirs[key] -= 1
        if _held_dirs[key] <= 0:
            del _held_dirs[key]


def _is_leased(sha: str) -> bool:
    return _blob_leases.get(sha, 0) > 0


def _is_held(path: str) -> bool:
    return _held_dirs.get(os.path.realpath(path), 0) > 0


# -- helpers ---------------------------------------------------------------

def free_bytes(path: str) -> int:
    """Free space on the filesystem holding `path` (tests patch this)."""
    return shutil.disk_usage(path).free


def touch(path: str) -> None:
    """Mark a cache hit: the mtime is the LRU clock (the volume's atime
    may not be kept)."""
    try:
        os.utime(path, None)
    except OSError:
        pass


def _tree_stats(path: str) -> Tuple[int, float]:
    """(bytes, newest mtime) of a file or a whole tree."""
    try:
        st = os.lstat(path)
    except OSError:
        return 0, 0.0
    if not os.path.isdir(path) or os.path.islink(path):
        return st.st_size, st.st_mtime
    total, newest = 0, st.st_mtime
    for root, dirs, files in os.walk(path):
        for name in dirs + files:
            try:
                s = os.lstat(os.path.join(root, name))
            except OSError:
                continue
            newest = max(newest, s.st_mtime)
            if name in files:
                total += s.st_size
    return total, newest


def _remove(path: str) -> None:
    if os.path.isdir(path) and not os.path.islink(path):
        shutil.rmtree(path, ignore_errors=True)
    else:
        try:
            os.remove(path)
        except FileNotFoundError:
            pass


def _cached_blobs(cache_dir: str) -> List[Tuple[str, int, float]]:
    """(sha, bytes, mtime) of every complete blob, oldest first."""
    try:
        names = os.listdir(cache_dir)
    except FileNotFoundError:
        return []
    out = []
    for name in names:
        if name.endswith(PART_SUFFIX):
            continue
        try:
            st = os.lstat(os.path.join(cache_dir, name))
        except OSError:
            continue
        if os.path.isfile(os.path.join(cache_dir, name)):
            out.append((name, st.st_size, st.st_mtime))
    out.sort(key=lambda b: (b[2], b[0]))
    return out


# -- eviction --------------------------------------------------------------

def evict_blobs(
    cache_dir: str,
    cap_bytes: Optional[int],
    target_free_bytes: int = 0,
    now: Optional[float] = None,
) -> Dict[str, int]:
    """Delete least-recently-used blobs until the cache is within cap_bytes
    (None = no cap) AND, when target_free_bytes > 0, the disk has that much
    free. Never
    touches a leased blob or one used within BLOB_MIN_IDLE_SECONDS."""
    now = time.time() if now is None else now
    evicted = freed = skipped = 0
    with _evict_lock:
        blobs = _cached_blobs(cache_dir)
        total = sum(b[1] for b in blobs)

        def satisfied() -> bool:
            if cap_bytes is not None and total > cap_bytes:
                return False
            return target_free_bytes <= 0 or free_bytes(cache_dir) >= target_free_bytes

        for sha, size, mtime in blobs:
            if satisfied():
                break
            path = os.path.join(cache_dir, sha)
            with _lock:  # the lease check and the unlink are one step
                try:
                    current = os.lstat(path).st_mtime  # a hit since the listing?
                except FileNotFoundError:
                    total -= size
                    continue
                if _is_leased(sha) or now - current < BLOB_MIN_IDLE_SECONDS:
                    skipped += 1
                    continue
                try:
                    os.remove(path)
                except FileNotFoundError:
                    pass
            total -= size
            evicted += 1
            freed += size
    return {"evicted": evicted, "freed": freed, "protected": skipped, "cache_bytes": total}


def ensure_free_space(cache_dir: str) -> Optional[Dict[str, int]]:
    """The low-disk guard, run before a download: evict when free space is
    under LOW_DISK_FREE_BYTES. Returns the eviction stats, or None."""
    try:
        free = free_bytes(cache_dir)
    except OSError:
        return None
    if free >= LOW_DISK_FREE_BYTES:
        return None
    stats = evict_blobs(cache_dir, cap_bytes=None, target_free_bytes=LOW_DISK_TARGET_FREE_BYTES)
    logger.warning(
        "arranger.disk_low free_before=%d evicted=%d freed=%d free_after=%d",
        free, stats["evicted"], stats["freed"], _safe_free(cache_dir),
    )
    return stats


# -- scratch ---------------------------------------------------------------

def sweep_scratch(data_dir: str, now: Optional[float] = None) -> Dict[str, int]:
    """Remove scratch no job holds whose newest file is older than
    SCRATCH_SAFETY_AGE_SECONDS: every entry under jobs/ and duels/ (job
    dirs, *_beds, sidecar_*) and every *.part in blobs/ whose blob is not
    leased."""
    now = time.time() if now is None else now
    removed = freed = 0
    candidates: List[Tuple[str, Optional[str]]] = []
    for sub in SCRATCH_DIRS:
        root = os.path.join(data_dir, sub)
        try:
            names = os.listdir(root)
        except FileNotFoundError:
            continue
        candidates += [(os.path.join(root, n), None) for n in names]
    blob_dir = os.path.join(data_dir, "blobs")
    try:
        candidates += [
            (os.path.join(blob_dir, n), n[: -len(PART_SUFFIX)])
            for n in os.listdir(blob_dir) if n.endswith(PART_SUFFIX)
        ]
    except FileNotFoundError:
        pass

    for path, sha in candidates:
        size, newest = _tree_stats(path)
        if now - newest < SCRATCH_SAFETY_AGE_SECONDS:
            continue
        with _lock:
            if (sha is not None and _is_leased(sha)) or (sha is None and _is_held(path)):
                continue
            _remove(path)
        removed += 1
        freed += size
    return {"removed": removed, "freed": freed}


# -- the job ---------------------------------------------------------------

def _safe_free(path: str) -> int:
    try:
        return free_bytes(path)
    except OSError:
        return -1


def run_cleanup(data_dir: str, reason: str = "interval") -> Dict[str, int]:
    """One cleanup pass: sweep scratch, then cap the blob cache. Logs what
    it freed at info level and returns the stats."""
    if not os.path.isdir(data_dir):
        return {"removed": 0, "scratch_freed": 0, "evicted": 0, "blob_freed": 0,
                "protected": 0, "cache_bytes": 0, "free_after": -1}
    scratch = sweep_scratch(data_dir)
    blobs = evict_blobs(os.path.join(data_dir, "blobs"), BLOB_CACHE_CAP_BYTES)
    stats = {
        "removed": scratch["removed"],
        "scratch_freed": scratch["freed"],
        "evicted": blobs["evicted"],
        "blob_freed": blobs["freed"],
        "protected": blobs["protected"],
        "cache_bytes": blobs["cache_bytes"],
        "free_after": _safe_free(data_dir),
    }
    logger.info(
        "arranger.disk_cleanup reason=%s scratch_removed=%d scratch_freed=%d "
        "blobs_evicted=%d blobs_freed=%d blobs_protected=%d cache_bytes=%d free_after=%d",
        reason, stats["removed"], stats["scratch_freed"], stats["evicted"],
        stats["blob_freed"], stats["protected"], stats["cache_bytes"], stats["free_after"],
    )
    return stats
