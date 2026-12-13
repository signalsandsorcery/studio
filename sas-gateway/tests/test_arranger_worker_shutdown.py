"""S-194: the render worker stops gracefully on SIGINT (Fly's default kill
signal) and SIGTERM: the handler sets the stop flag, the idle wait wakes at
once, the loops exit and the process returns 0 — no KeyboardInterrupt
traceback mid-sleep. An in-flight render finishes its iteration; one cut
off by Fly's SIGKILL is re-queued by reap_stale as before."""
import os
import signal
import threading
import time

import pytest

from app.config import settings
from app.worker import poller
from app.worker.poller import Worker


@pytest.fixture
def idle_worker(monkeypatch):
    monkeypatch.setattr(settings, "arranger_worker_poll_seconds", 60.0)
    worker = Worker("test-machine", storage=None)
    for name in ("reap_stale", "schedule_previews", "reap_stale_duels"):
        monkeypatch.setattr(worker, name, lambda: None)
    monkeypatch.setattr(worker, "claim", lambda: None)
    monkeypatch.setattr(worker, "claim_duel", lambda: None)
    return worker


def test_a_stop_wakes_the_idle_loops_at_once(idle_worker):
    runner = threading.Thread(target=idle_worker.run, daemon=True)
    runner.start()
    time.sleep(0.3)  # both loops are now in their 30-90 s idle wait
    started = time.monotonic()
    idle_worker.stop()
    runner.join(timeout=5)
    assert not runner.is_alive(), "run() kept sleeping after stop()"
    assert time.monotonic() - started < 2


@pytest.mark.parametrize("signum", [signal.SIGTERM, signal.SIGINT])
def test_sigterm_and_sigint_stop_the_worker(idle_worker, signum):
    before = {s: signal.getsignal(s) for s in (signal.SIGTERM, signal.SIGINT)}
    try:
        poller.install_signal_handlers(idle_worker)
        os.kill(os.getpid(), signum)
        deadline = time.monotonic() + 2
        while not idle_worker._stop.is_set() and time.monotonic() < deadline:
            time.sleep(0.01)
        assert idle_worker._stop.is_set()
    finally:
        for s, handler in before.items():
            signal.signal(s, handler)
