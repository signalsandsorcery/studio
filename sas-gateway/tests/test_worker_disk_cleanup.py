"""S-384: the worker keeps /data from filling up. On 2026-10-24 the 20 GB
volume was full (14 GB of never-evicted cached blobs + 6.3 GB of leaked
August *_beds scratch) and renders failed ENOSPC.

Pinned here: LRU eviction down to the cap, a blob an in-flight job leased
(or used lately) is never evicted, scratch is swept only when no job holds
it and it is older than the safety age, the low-disk guard evicts before a
download, and missing or empty dirs are a no-op."""
import hashlib
import logging
import os
import threading
import time
from types import SimpleNamespace

import pytest

from app.config import settings
from app.worker import disk, render
from app.worker.poller import Worker

NOW = time.time()
OLD = NOW - 3 * 24 * 3600  # three days ago: past every age
HOUR = 3600


def _blob(cache, data: bytes, mtime: float) -> str:
    sha = hashlib.sha256(data).hexdigest()
    os.makedirs(cache, exist_ok=True)
    path = os.path.join(cache, sha)
    with open(path, "wb") as f:
        f.write(data)
    os.utime(path, (mtime, mtime))
    return sha


def _scratch(path, mtime: float, size: int = 100) -> str:
    os.makedirs(path, exist_ok=True)
    f = os.path.join(path, "mix.wav")
    with open(f, "wb") as fh:
        fh.write(b"\0" * size)
    for p in (f, path):
        os.utime(p, (mtime, mtime))
    return path


class FakeStorage:
    """ensure_blobs' storage: serves blob bytes by sha."""

    def __init__(self, blobs):
        self.blobs = {hashlib.sha256(b).hexdigest(): b for b in blobs}
        self.downloads = []

    def download_file(self, key, dest):
        sha = key.rsplit("/", 1)[-1]
        self.downloads.append(sha)
        with open(dest, "wb") as f:
            f.write(self.blobs[sha])


@pytest.fixture(autouse=True)
def _no_leaks():
    """Every test starts and ends with no leases or held dirs."""
    assert not disk._blob_leases and not disk._held_dirs
    yield
    assert not disk._blob_leases, "a blob lease leaked"
    assert not disk._held_dirs, "a held dir leaked"


# -- LRU eviction ----------------------------------------------------------

def test_eviction_takes_the_least_recently_used_first(tmp_path):
    cache = str(tmp_path / "blobs")
    a = _blob(cache, b"a" * 100, OLD)
    b = _blob(cache, b"b" * 100, OLD + 10)
    c = _blob(cache, b"c" * 100, OLD + 20)

    stats = disk.evict_blobs(cache, cap_bytes=150, now=NOW)

    assert sorted(os.listdir(cache)) == [c]
    assert stats == {"evicted": 2, "freed": 200, "protected": 0, "cache_bytes": 100}
    assert a not in os.listdir(cache) and b not in os.listdir(cache)


def test_under_the_cap_nothing_is_evicted(tmp_path):
    cache = str(tmp_path / "blobs")
    _blob(cache, b"a" * 100, OLD)
    assert disk.evict_blobs(cache, cap_bytes=100, now=NOW)["evicted"] == 0
    assert len(os.listdir(cache)) == 1


def test_a_cache_hit_refreshes_the_lru_clock(tmp_path):
    cache = str(tmp_path / "blobs")
    old = _blob(cache, b"old-but-used", OLD)
    newer = _blob(cache, b"newer-unused", OLD + 10)

    render.ensure_blobs(FakeStorage([]), "u", "p", [old], cache)  # a hit, no download
    assert os.stat(os.path.join(cache, old)).st_mtime > OLD + 10

    disk.evict_blobs(cache, cap_bytes=len(b"old-but-used"), now=time.time() + 2 * disk.BLOB_MIN_IDLE_SECONDS)
    assert os.listdir(cache) == [old]


# -- in-use protection -----------------------------------------------------

def test_a_blob_leased_by_a_running_job_is_never_evicted(tmp_path):
    cache = str(tmp_path / "blobs")
    used = _blob(cache, b"in use", OLD)
    spare = _blob(cache, b"spare", OLD)

    with disk.job_scope():
        disk.lease_blobs([used])
        stats = disk.evict_blobs(cache, cap_bytes=0, now=NOW)
        assert os.listdir(cache) == [used]
        assert stats["protected"] == 1 and stats["evicted"] == 1
    assert spare not in os.listdir(cache)

    disk.evict_blobs(cache, cap_bytes=0, now=NOW)  # the job ended: fair game
    assert os.listdir(cache) == []


def test_ensure_blobs_leases_to_the_job_until_it_ends(tmp_path):
    cache = str(tmp_path / "blobs")
    data = b"stem"
    storage = FakeStorage([data])
    sha = hashlib.sha256(data).hexdigest()

    with disk.job_scope():
        paths = render.ensure_blobs(storage, "u", "p", [sha], cache)
        os.utime(paths[sha], (OLD, OLD))  # even an idle-looking blob stays
        disk.evict_blobs(cache, cap_bytes=0, now=NOW)
        assert os.path.exists(paths[sha])
    assert not disk._blob_leases


def test_leases_from_two_jobs_count_and_a_failing_job_releases_its_own(tmp_path):
    cache = str(tmp_path / "blobs")
    sha = _blob(cache, b"shared", OLD)
    other_has_it = threading.Event()
    release_other = threading.Event()

    def other_job():
        with disk.job_scope():
            disk.lease_blobs([sha])
            other_has_it.set()
            release_other.wait(5)

    t = threading.Thread(target=other_job)
    t.start()
    other_has_it.wait(5)
    with pytest.raises(RuntimeError):
        with disk.job_scope():
            disk.lease_blobs([sha])
            raise RuntimeError("render failed")
    disk.evict_blobs(cache, cap_bytes=0, now=NOW)
    assert os.listdir(cache) == [sha], "the other job still holds it"
    release_other.set()
    t.join(5)
    disk.evict_blobs(cache, cap_bytes=0, now=NOW)
    assert os.listdir(cache) == []


def test_a_recently_used_blob_is_kept_without_a_lease(tmp_path):
    cache = str(tmp_path / "blobs")
    recent = _blob(cache, b"recent", NOW - disk.BLOB_MIN_IDLE_SECONDS + 60)
    stats = disk.evict_blobs(cache, cap_bytes=0, now=NOW)
    assert os.listdir(cache) == [recent] and stats["protected"] == 1


def test_lease_outside_a_job_is_a_no_op():
    disk.lease_blobs(["abc"])
    assert not disk._blob_leases


# -- scratch sweep ---------------------------------------------------------

def test_orphan_scratch_older_than_the_safety_age_is_swept(tmp_path):
    data = tmp_path
    beds = _scratch(str(data / "jobs" / "17_beds"), OLD, 1000)
    job = _scratch(str(data / "jobs" / "18"), OLD, 200)
    side = _scratch(str(data / "jobs" / "sidecar_4"), OLD, 30)
    duel = _scratch(str(data / "duels" / "0f3c"), OLD, 50)

    stats = disk.sweep_scratch(str(data), now=NOW)

    assert stats == {"removed": 4, "freed": 1280}
    for p in (beds, job, side, duel):
        assert not os.path.exists(p)
    assert os.path.isdir(data / "jobs") and os.path.isdir(data / "duels")


def test_scratch_a_running_job_holds_is_kept_however_old(tmp_path):
    held = _scratch(str(tmp_path / "jobs" / "21"), OLD)
    orphan = _scratch(str(tmp_path / "jobs" / "22"), OLD)
    disk.hold_dir(held)
    try:
        disk.sweep_scratch(str(tmp_path), now=NOW)
    finally:
        disk.release_dir(held)
    assert os.path.isdir(held) and not os.path.exists(orphan)


def test_young_scratch_is_kept_even_with_no_job(tmp_path):
    young = _scratch(str(tmp_path / "jobs" / "30"), NOW - disk.SCRATCH_SAFETY_AGE_SECONDS + 60)
    assert disk.sweep_scratch(str(tmp_path), now=NOW)["removed"] == 0
    assert os.path.isdir(young)


def test_the_safety_age_reads_the_newest_file_in_the_tree(tmp_path):
    d = _scratch(str(tmp_path / "jobs" / "31"), OLD)
    fresh = os.path.join(d, "late.wav")
    with open(fresh, "wb") as f:
        f.write(b"x")
    os.utime(fresh, (NOW - 60, NOW - 60))
    os.utime(d, (OLD, OLD))  # the dir itself looks old
    disk.sweep_scratch(str(tmp_path), now=NOW)
    assert os.path.isdir(d)


def test_stale_part_files_go_unless_their_blob_is_leased(tmp_path):
    cache = tmp_path / "blobs"
    cache.mkdir()
    stale = cache / ("a" * 64 + ".part")
    leased = cache / ("b" * 64 + ".part")
    young = cache / ("c" * 64 + ".part")
    for p, m in ((stale, OLD), (leased, OLD), (young, NOW - 60)):
        p.write_bytes(b"partial")
        os.utime(p, (m, m))
    complete = _blob(str(cache), b"done", OLD)

    with disk.job_scope():
        disk.lease_blobs(["b" * 64])
        stats = disk.sweep_scratch(str(tmp_path), now=NOW)

    assert stats["removed"] == 1
    assert sorted(os.listdir(cache)) == sorted([leased.name, young.name, complete])


def test_render_holds_its_work_dir_and_releases_it_when_it_fails(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "arranger_data_dir", str(tmp_path))
    seen = {}

    def boom(*a, **k):
        work = str(tmp_path / "jobs" / "77")
        seen["held"] = disk._is_held(work)
        seen["swept"] = disk.sweep_scratch(str(tmp_path), now=time.time() + 10 * HOUR)
        raise render.RenderError("disk full")

    monkeypatch.setattr(render, "ensure_blobs", boom)
    with pytest.raises(render.RenderError):
        render._render_contract(None, None, SimpleNamespace(id=77), None, {}, "u", "p")
    assert seen["held"] and seen["swept"]["removed"] == 0
    assert not os.path.exists(tmp_path / "jobs" / "77")


# -- the low-disk guard ----------------------------------------------------

def test_low_disk_evicts_before_a_download(tmp_path, monkeypatch):
    cache = str(tmp_path / "blobs")
    old = [_blob(cache, bytes([i]) * 10, OLD + i) for i in range(4)]
    free = {"bytes": disk.LOW_DISK_FREE_BYTES - 1}

    def fake_free(path):
        used = sum(os.path.getsize(os.path.join(cache, n)) for n in os.listdir(cache))
        # each evicted 10-byte blob "frees" 1.5 GiB, so two evictions reach the target
        return free["bytes"] + (40 - used) // 10 * (3 * disk.GiB // 2)

    monkeypatch.setattr(disk, "free_bytes", fake_free)
    data = b"new stem"
    storage = FakeStorage([data])
    sha = hashlib.sha256(data).hexdigest()

    with disk.job_scope():
        disk.lease_blobs([old[0]])  # the job also uses the oldest one
        render.ensure_blobs(storage, "u", "p", [old[0], sha], cache)
        left = set(os.listdir(cache))

    assert storage.downloads == [sha]
    assert old[0] in left, "a leased blob survives the low-disk guard"
    assert old[1] not in left and old[2] not in left
    assert old[3] in left, "eviction stops once the target is free"


def test_plenty_of_space_means_no_eviction_on_download(tmp_path, monkeypatch):
    cache = str(tmp_path / "blobs")
    keep = _blob(cache, b"keep", OLD)
    monkeypatch.setattr(disk, "free_bytes", lambda p: 100 * disk.GiB)
    data = b"fresh"
    render.ensure_blobs(FakeStorage([data]), "u", "p", [hashlib.sha256(data).hexdigest()], cache)
    assert keep in os.listdir(cache)


def test_low_disk_with_only_leased_blobs_evicts_nothing(tmp_path, monkeypatch):
    cache = str(tmp_path / "blobs")
    sha = _blob(cache, b"busy", OLD)
    monkeypatch.setattr(disk, "free_bytes", lambda p: 0)
    with disk.job_scope():
        disk.lease_blobs([sha])
        stats = disk.ensure_free_space(cache)
    assert stats["evicted"] == 0 and os.listdir(cache) == [sha]


# -- empty and missing dirs ------------------------------------------------

def test_missing_dirs_are_a_no_op(tmp_path):
    missing = str(tmp_path / "nope")
    assert disk.evict_blobs(os.path.join(missing, "blobs"), cap_bytes=0)["evicted"] == 0
    assert disk.sweep_scratch(missing) == {"removed": 0, "freed": 0}
    stats = disk.run_cleanup(missing, "startup")
    assert stats["removed"] == 0 and stats["evicted"] == 0


def test_an_empty_data_dir_is_a_no_op(tmp_path):
    for sub in ("blobs", "jobs", "duels"):
        (tmp_path / sub).mkdir()
    stats = disk.run_cleanup(str(tmp_path), "startup")
    assert stats["removed"] == 0 and stats["evicted"] == 0 and stats["cache_bytes"] == 0
    assert stats["free_after"] > 0


# -- the job ---------------------------------------------------------------

def test_run_cleanup_sweeps_then_caps_and_logs_what_it_freed(tmp_path, monkeypatch, caplog):
    monkeypatch.setattr(disk, "BLOB_CACHE_CAP_BYTES", 100)
    cache = str(tmp_path / "blobs")
    _blob(cache, b"x" * 100, OLD)
    keep = _blob(cache, b"y" * 100, OLD + 10)
    _scratch(str(tmp_path / "jobs" / "5_beds"), OLD, 500)

    with caplog.at_level(logging.INFO, logger="app.worker.disk"):
        stats = disk.run_cleanup(str(tmp_path), "startup")

    assert os.listdir(cache) == [keep]
    assert stats["removed"] == 1 and stats["scratch_freed"] == 500
    assert stats["evicted"] == 1 and stats["blob_freed"] == 100 and stats["cache_bytes"] == 100
    line = [r.getMessage() for r in caplog.records if "arranger.disk_cleanup" in r.getMessage()]
    assert line and "reason=startup" in line[0] and "scratch_freed=500" in line[0]
    assert "blobs_freed=100" in line[0] and "free_after=" in line[0]


def test_the_worker_cleans_at_startup_before_its_first_claim(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "arranger_data_dir", str(tmp_path))
    monkeypatch.setattr(settings, "arranger_worker_poll_seconds", 60.0)
    beds = _scratch(str(tmp_path / "jobs" / "9_beds"), OLD)
    worker = Worker("test-machine", storage=None)
    for name in ("reap_stale", "schedule_previews", "reap_stale_duels"):
        monkeypatch.setattr(worker, name, lambda: None)
    order = []

    def claim():
        order.append(("claim", os.path.exists(beds)))
        worker.stop()
        return None

    monkeypatch.setattr(worker, "claim", claim)
    monkeypatch.setattr(worker, "claim_duel", lambda: None)
    t = threading.Thread(target=worker.run, daemon=True)
    t.start()
    t.join(5)
    assert not t.is_alive()
    assert order == [("claim", False)]
    assert worker.last_cleanup["removed"] == 1


def test_the_worker_cleans_again_every_interval(tmp_path, monkeypatch):
    monkeypatch.setattr(disk, "CLEANUP_INTERVAL_SECONDS", 0.05)
    calls = []
    worker = Worker("test-machine", storage=None)
    monkeypatch.setattr(worker, "cleanup_disk", lambda reason: calls.append(reason))
    t = threading.Thread(target=worker._cleanup_loop, daemon=True)
    t.start()
    deadline = time.monotonic() + 3
    while len(calls) < 2 and time.monotonic() < deadline:
        time.sleep(0.01)
    worker.stop()
    t.join(2)
    assert calls[:2] == ["interval", "interval"]


def test_a_cleanup_error_never_stops_the_worker(monkeypatch):
    worker = Worker("test-machine", storage=None)

    def boom(*a):
        raise OSError("volume gone")

    monkeypatch.setattr(disk, "run_cleanup", boom)
    worker.cleanup_disk("startup")  # does not raise
    assert worker.last_cleanup is None
