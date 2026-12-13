"""
Render-job poller: claim (FOR UPDATE SKIP LOCKED) → render → done, with a
heartbeat thread while rendering and a reaper that requeues stale claims.

Section Duels ride a DEDICATED thread over the `duels` table (same
claim/reap shape, no heartbeat — clips take seconds) so a four-minute draft
render never delays the next clip pair.
"""
import logging
import os
import random
import signal
import threading
import time
from datetime import datetime, timedelta

from app.config import settings
from app.db import SessionLocal
from app.models.arranger import Draft, Duel, RenderJob
from app.services.arranger import analytics as arranger_analytics
from app.services.arranger import desktop_sync
from app.services.arranger.storage import TigrisStorage
from app.worker import disk, sidecar
from app.worker.duel_render import render_duel
from app.worker.render import RenderError, render_draft

logger = logging.getLogger(__name__)

# How often the loop looks for quiet desktop heads to preview (S-064).
PREVIEW_SCHEDULE_SECONDS = 10.0


def record_render_failure(db, job: RenderJob, draft, msg: str, retryable: bool) -> None:
    """Requeue or fail a job after a render error (no commit). A desktop
    draft's preview failing never fails the DRAFT — it is 'ready' by
    definition (the desktop holds the real mix); only preview_status moves."""
    terminal = job.attempts >= job.max_attempts or not retryable
    if terminal:
        job.state = "failed"
        job.finished_at = datetime.utcnow()
    else:
        job.state = "queued"
        job.claimed_by = None
    job.error = msg
    if draft is None:
        return
    if draft.origin == "desktop":
        draft.preview_status = "failed" if terminal else "queued"
    elif terminal:
        draft.status = "failed"
        draft.error = msg
    else:
        draft.status = "queued"


class Worker:
    def __init__(self, machine_id: str, storage: TigrisStorage) -> None:
        self.machine_id = machine_id
        self.storage = storage
        self._stop = threading.Event()
        self.last_cleanup = None  # S-384: the latest disk.run_cleanup stats

    # -- claim / reap -------------------------------------------------------

    def claim(self):
        """Claim the next queued job. Returns (job_id, draft_id) or None."""
        db = SessionLocal()
        try:
            job = (
                db.query(RenderJob)
                .filter(RenderJob.state == "queued")
                .order_by(RenderJob.priority, RenderJob.id)
                .with_for_update(skip_locked=True)
                .first()
            )
            if not job:
                db.rollback()
                return None
            job.state = "running"
            job.claimed_by = self.machine_id
            job.attempts += 1
            job.started_at = datetime.utcnow()
            job.heartbeat_at = datetime.utcnow()
            db.commit()
            return job.id, job.draft_id
        finally:
            db.close()

    def reap_stale(self) -> None:
        """Requeue running jobs whose heartbeat went silent; kill exhausted ones."""
        cutoff = datetime.utcnow() - timedelta(seconds=settings.arranger_worker_reap_seconds)
        db = SessionLocal()
        try:
            stale = (
                db.query(RenderJob)
                .filter(RenderJob.state == "running", RenderJob.heartbeat_at < cutoff)
                .all()
            )
            for job in stale:
                if job.attempts >= job.max_attempts:
                    job.state = "dead"
                    job.finished_at = datetime.utcnow()
                    job.error = "heartbeat lost; max attempts exhausted"
                    draft = db.get(Draft, job.draft_id)
                    if draft and draft.origin == "desktop":
                        draft.preview_status = "failed"
                    elif draft and draft.status != "ready":
                        draft.status = "failed"
                        draft.error = "render worker lost"
                    logger.error("arranger.job_dead job=%s draft=%s", job.id, job.draft_id)
                else:
                    job.state = "queued"
                    job.claimed_by = None
                    logger.warning("arranger.job_requeued job=%s", job.id)
            if stale:
                db.commit()
        finally:
            db.close()

    # -- heartbeat ----------------------------------------------------------

    def _heartbeat_loop(self, job_id: int, done: threading.Event) -> None:
        while not done.wait(settings.arranger_worker_heartbeat_seconds):
            db = SessionLocal()
            try:
                job = db.get(RenderJob, job_id)
                if job and job.state == "running":
                    job.heartbeat_at = datetime.utcnow()
                    db.commit()
            except Exception:  # pragma: no cover — heartbeat must never kill the render
                logger.warning("heartbeat update failed for job %s", job_id, exc_info=True)
            finally:
                db.close()

    # -- main loop ----------------------------------------------------------

    def run_one(self, job_id: int, draft_id) -> None:
        done = threading.Event()
        hb = threading.Thread(
            target=self._heartbeat_loop, args=(job_id, done), daemon=True
        )
        hb.start()
        db = SessionLocal()
        try:
            job = db.get(RenderJob, job_id)
            draft = db.get(Draft, draft_id)
            if not job or not draft:
                return
            try:
                with disk.job_scope():  # S-384: its blobs are leased until it ends
                    render_draft(db, self.storage, job, draft)
                job.state = "done"
                job.finished_at = datetime.utcnow()
                job.error = None
                db.commit()
                if draft.origin != "desktop":  # a preview is not a draft outcome
                    arranger_analytics.track_draft_outcome(db, draft, job, ok=True)
            except Exception as e:
                db.rollback()
                job = db.get(RenderJob, job_id)
                draft = db.get(Draft, draft_id)
                msg = str(e)[-2000:]
                retryable = getattr(e, "retryable", True)
                record_render_failure(db, job, draft, msg, retryable)
                db.commit()
                if job.state == "failed" and draft and draft.origin != "desktop":
                    # Terminal failures only — a requeued attempt isn't an outcome.
                    arranger_analytics.track_draft_outcome(db, draft, job, ok=False)
                level = logging.ERROR if job.state == "failed" else logging.WARNING
                logger.log(level, "arranger.render_error job=%s state=%s err=%s",
                           job_id, job.state, msg)
                if not isinstance(e, RenderError):
                    logger.exception("unexpected render failure job=%s", job_id)
        finally:
            done.set()
            db.close()

    # -- section duels (dedicated thread) -----------------------------------

    DUEL_MAX_ATTEMPTS = 2

    def claim_duel(self):
        """Claim the next queued duel. Returns its id or None."""
        db = SessionLocal()
        try:
            duel = (
                db.query(Duel)
                .filter(Duel.state == "queued")
                .order_by(Duel.created_at, Duel.id)
                .with_for_update(skip_locked=True)
                .first()
            )
            if not duel:
                db.rollback()
                return None
            duel.state = "rendering"
            duel.claimed_by = self.machine_id
            duel.attempts += 1
            duel.started_at = datetime.utcnow()
            db.commit()
            return duel.id
        finally:
            db.close()

    def reap_stale_duels(self) -> None:
        """Requeue duels stuck in 'rendering' past the reap window; fail
        the ones that already exhausted their attempts."""
        cutoff = datetime.utcnow() - timedelta(seconds=settings.arranger_worker_reap_seconds)
        db = SessionLocal()
        try:
            stale = (
                db.query(Duel)
                .filter(Duel.state == "rendering", Duel.started_at < cutoff)
                .all()
            )
            for duel in stale:
                if duel.attempts >= self.DUEL_MAX_ATTEMPTS:
                    duel.state = "failed"
                    duel.error = "duel worker lost; max attempts exhausted"
                    logger.error("arranger.duel_dead duel=%s", duel.id)
                else:
                    duel.state = "queued"
                    duel.claimed_by = None
                    logger.warning("arranger.duel_requeued duel=%s", duel.id)
            if stale:
                db.commit()
        finally:
            db.close()

    def run_one_duel(self, duel_id) -> None:
        db = SessionLocal()
        try:
            duel = db.get(Duel, duel_id)
            if not duel:
                return
            try:
                with disk.job_scope():  # S-384: its blobs are leased until it ends
                    render_duel(db, self.storage, duel)
            except Exception as e:
                db.rollback()
                duel = db.get(Duel, duel_id)
                if not duel:
                    return
                msg = str(e)[-2000:]
                if duel.attempts >= self.DUEL_MAX_ATTEMPTS:
                    duel.state = "failed"
                else:
                    duel.state = "queued"
                    duel.claimed_by = None
                duel.error = msg
                db.commit()
                level = logging.ERROR if duel.state == "failed" else logging.WARNING
                logger.log(level, "arranger.duel_render_error duel=%s state=%s err=%s",
                           duel_id, duel.state, msg)
                if not isinstance(e, RenderError):
                    logger.exception("unexpected duel render failure duel=%s", duel_id)
        finally:
            db.close()

    def _duel_loop(self) -> None:
        logger.info("arranger duel thread started machine=%s", self.machine_id)
        while not self._stop.is_set():
            try:
                self.reap_stale_duels()
                claimed = self.claim_duel()
                if claimed is not None:
                    self.run_one_duel(claimed)
                    continue  # drain pairs before sleeping
            except Exception:  # pragma: no cover — the loop must survive anything
                logger.exception("duel loop error")
            self._idle()

    # -- disk cleanup (S-384) -----------------------------------------------

    def cleanup_disk(self, reason: str) -> None:
        """One /data cleanup pass; a failure is logged, never raised."""
        try:
            self.last_cleanup = disk.run_cleanup(settings.arranger_data_dir, reason)
        except Exception:  # pragma: no cover — cleanup must never stop the worker
            logger.exception("disk cleanup error")

    def _cleanup_loop(self) -> None:
        while not self._stop.wait(disk.CLEANUP_INTERVAL_SECONDS):
            self.cleanup_disk("interval")

    # -- desktop previews (S-064) ------------------------------------------

    def schedule_previews(self) -> None:
        """Queue previews for quiet desktop heads, at most every few seconds."""
        now = time.monotonic()
        if now - getattr(self, "_previews_at", float("-inf")) < PREVIEW_SCHEDULE_SECONDS:
            return
        self._previews_at = now
        db = SessionLocal()
        try:
            counts = desktop_sync.schedule_previews(db)
            if counts["queued"] or counts["skipped"]:
                logger.info("arranger.previews queued=%d skipped=%d",
                            counts["queued"], counts["skipped"])
        finally:
            db.close()

    def run(self) -> None:
        logger.info("arranger worker started machine=%s", self.machine_id)
        self.cleanup_disk("startup")  # S-384: before the first claim
        threading.Thread(target=self._cleanup_loop, daemon=True).start()
        duel_thread = threading.Thread(target=self._duel_loop, daemon=True)
        duel_thread.start()
        while not self._stop.is_set():
            try:
                self.reap_stale()
                self.schedule_previews()
                claimed = self.claim()
                if claimed:
                    self.run_one(*claimed)
                    continue  # drain the queue before sleeping
                if self.run_sidecar():
                    continue  # S-198: renders first, then compressed stem copies
            except Exception:  # pragma: no cover — the loop must survive anything
                logger.exception("worker loop error")
            self._idle()
        duel_thread.join(timeout=5)
        logger.info("arranger worker stopped machine=%s", self.machine_id)

    def run_sidecar(self) -> bool:
        """S-198: one stem-sidecar job, when ARRANGER_STEM_SIDECARS is on.
        Returns True when it worked one (the loop then looks again)."""
        if not settings.arranger_stem_sidecars:
            return False
        db = SessionLocal()
        try:
            sidecar.reap_stale(db)
            job = sidecar.claim(db, self.machine_id)
            if job is None:
                return False
            with disk.job_scope():  # S-384: its blob is leased until it ends
                sidecar.run_one(db, self.storage, job,
                                os.path.join(settings.arranger_data_dir, "jobs"))
            return True
        finally:
            db.close()

    def _idle(self) -> None:
        """The jittered poll wait — woken at once by stop() (S-194)."""
        self._stop.wait(settings.arranger_worker_poll_seconds * (0.5 + random.random()))

    def stop(self) -> None:
        self._stop.set()


def install_signal_handlers(worker: "Worker") -> None:
    """S-194: SIGINT (Fly's default kill signal) and SIGTERM stop the worker
    gracefully: the loops finish their current iteration and run() returns.
    Without this a SIGINT raised KeyboardInterrupt mid-sleep (a traceback on
    every deploy). A render still running when Fly's kill timeout ends it is
    re-queued by reap_stale, as before."""
    def _handle(signum, _frame):
        logger.info("arranger worker: %s received, stopping after the current step",
                    signal.Signals(signum).name)
        worker.stop()

    for signum in (signal.SIGINT, signal.SIGTERM):
        signal.signal(signum, _handle)
