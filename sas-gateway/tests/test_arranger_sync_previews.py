"""Throttled server previews of desktop drafts (S-064).

Desktop drafts are born 'ready' (the desktop's own mix is the truth; the
cloud copy only previews it). The worker renders a preview of an
arrangement's LATEST checkpoint once it has been quiet for a while, skips
every superseded one, skips a draft whose desktop master already landed,
and never lets a preview touch draft.status, run the LLM upgrade or plan AI
seam beds.
"""
import uuid
from datetime import datetime, timedelta

import pytest

from app.models.arranger import Arrangement, Bundle, Draft, Project, RenderJob
from app.models.user import User
from app.services.arranger import desktop_sync
from app.worker import poller, render
from tests.arranger_fixtures import FakeStorage, make_manifest

NOW = datetime(2026, 9, 29, 12, 0, 0)


@pytest.fixture
def world(db):
    user = User(clerk_user_id="u1", email="u@example.com", plan="free", status="active")
    db.add(user)
    db.flush()
    project = Project(user_id=user.id, document_id="doc")
    db.add(project)
    db.flush()
    bundle = Bundle(project_id=project.id, bundle_hash="ab" * 32, manifest=make_manifest(),
                    state="sealed", manifest_version="bundle/0", sealed_at=NOW)
    db.add(bundle)
    db.flush()
    return {"user": user, "project": project, "bundle": bundle}


def _lineage(db, world, ages_seconds, origin="desktop"):
    """A lineage whose drafts were created `ages` seconds before NOW (oldest
    first); the last is the head."""
    arrangement = Arrangement(project_id=world["project"].id, origin=origin,
                              doc_id=f"arr-{uuid.uuid4().hex[:6]}" if origin == "desktop" else None)
    db.add(arrangement)
    db.flush()
    parent = None
    drafts = []
    for age in ages_seconds:
        draft = Draft(arrangement_id=arrangement.id, bundle_id=world["bundle"].id,
                      parent_draft_id=parent, contract={"blocks": [], "stem_refs": {}},
                      contract_hash="h", seed=0, generator_version="g",
                      status="ready" if origin == "desktop" else "queued", origin=origin,
                      preview_status="pending" if origin == "desktop" else None,
                      created_at=NOW - timedelta(seconds=age))
        db.add(draft)
        db.flush()
        drafts.append(draft)
        parent = draft.id
    arrangement.head_draft_id = drafts[-1].id
    db.commit()
    return arrangement, drafts


def test_a_quiet_head_gets_one_preview_job(db, world, monkeypatch):
    monkeypatch.setattr(desktop_sync.settings, "arranger_preview_quiet_seconds", 120)
    _arr, drafts = _lineage(db, world, [900, 600, 300])
    counts = desktop_sync.schedule_previews(db, now=NOW)
    assert counts == {"queued": 1, "skipped": 2}
    head = drafts[-1]
    assert head.preview_status == "queued"
    job = db.query(RenderJob).filter(RenderJob.draft_id == head.id).one()
    assert job.state == "queued" and job.priority == desktop_sync.PREVIEW_PRIORITY
    assert [d.preview_status for d in drafts[:-1]] == ["skipped", "skipped"]
    # Idempotent: a second pass finds nothing to do.
    assert desktop_sync.schedule_previews(db, now=NOW) == {"queued": 0, "skipped": 0}
    assert db.query(RenderJob).count() == 1


def test_a_busy_head_waits_for_quiet(db, world, monkeypatch):
    monkeypatch.setattr(desktop_sync.settings, "arranger_preview_quiet_seconds", 120)
    _arr, drafts = _lineage(db, world, [600, 30])
    assert desktop_sync.schedule_previews(db, now=NOW) == {"queued": 0, "skipped": 1}
    assert drafts[-1].preview_status == "pending"
    assert db.query(RenderJob).count() == 0
    later = NOW + timedelta(seconds=200)
    assert desktop_sync.schedule_previews(db, now=later) == {"queued": 1, "skipped": 0}


def test_a_head_with_a_desktop_master_needs_no_preview(db, world):
    _arr, drafts = _lineage(db, world, [900])
    drafts[0].master_source = "desktop"
    db.commit()
    assert desktop_sync.schedule_previews(db, now=NOW) == {"queued": 0, "skipped": 1}
    assert drafts[0].preview_status == "skipped"
    assert db.query(RenderJob).count() == 0


def test_cloud_lineages_are_not_the_scheduler_s_business(db, world):
    _arr, drafts = _lineage(db, world, [900], origin="cloud")
    assert desktop_sync.schedule_previews(db, now=NOW) == {"queued": 0, "skipped": 0}
    assert drafts[0].preview_status is None and drafts[0].status == "queued"


def test_previews_can_be_switched_off(db, world, monkeypatch):
    monkeypatch.setattr(desktop_sync.settings, "arranger_preview_enabled", False)
    _lineage(db, world, [900])
    assert desktop_sync.schedule_previews(db, now=NOW) == {"queued": 0, "skipped": 0}


def test_render_quota_exhaustion_skips_the_preview(db, world, monkeypatch):
    monkeypatch.setattr(desktop_sync.quota, "reserve_render",
                        lambda _db, _user: (False, {"error": "arranger_render_limit_exceeded"}))
    _arr, drafts = _lineage(db, world, [900])
    assert desktop_sync.schedule_previews(db, now=NOW) == {"queued": 0, "skipped": 1}
    assert drafts[0].preview_status == "skipped"


# ---------------------------------------------------------------------------
# The worker's desktop branch
# ---------------------------------------------------------------------------

@pytest.fixture
def stub_pipeline(monkeypatch, tmp_path):
    """render_draft minus the audio: every external step stubbed, and every
    AI step booby-trapped."""
    monkeypatch.setattr(render, "ensure_blobs", lambda *a, **k: {})
    monkeypatch.setattr(render, "probe_blob_formats", lambda paths: {})
    master = tmp_path / "master.wav"
    master.write_bytes(b"RIFF")
    monkeypatch.setattr(render, "compile_render_plan", lambda c, b, w: {
        "steps": [], "master_wav": str(master), "total_frames": 480000, "sample_rate": 48000})
    monkeypatch.setattr(render, "execute_plan", lambda plan, work, **_kw: None)
    monkeypatch.setattr(render, "_measure_lufs", lambda path: -16.0)
    monkeypatch.setattr(render, "_run", lambda cmd, label: "")
    monkeypatch.setattr(render, "renderer_version", lambda path: "tool-test")
    monkeypatch.setattr(render.settings, "arranger_data_dir", str(tmp_path))
    monkeypatch.setattr(render.settings, "arranger_llm_enabled", True)

    def trap(*_a, **_k):
        raise AssertionError("a desktop preview must never reach the AI path")

    import app.services.arranger.matrix_llm as matrix_llm
    import app.services.arranger.seam_bed as seam_bed
    monkeypatch.setattr(matrix_llm, "try_llm_matrix_contract", trap)
    monkeypatch.setattr(seam_bed, "fulfill_beds", trap)
    monkeypatch.setattr(seam_bed, "warm_inference", lambda: None)
    return FakeStorage()


def test_a_preview_render_leaves_the_draft_ready(db, world, stub_pipeline, monkeypatch):
    monkeypatch.setattr(render.settings, "arranger_ai_seams", True)
    monkeypatch.setattr(render.settings, "sas_inference_url", "https://inference.test")
    _arr, drafts = _lineage(db, world, [900])
    draft = drafts[0]
    draft.preview_status = "queued"
    job = RenderJob(draft_id=draft.id, state="running")
    db.add(job)
    db.commit()
    render.render_draft(db, stub_pipeline, job, draft)
    assert draft.status == "ready" and draft.preview_status == "ready"
    assert draft.audio_key.endswith("/draft.m4a") and draft.peaks_key.endswith("/peaks.json")
    assert draft.master_source == "server" and draft.master_key.endswith("/master.wav")
    assert draft.lufs == -16.0 and draft.duration_seconds == 10.0


def test_a_preview_never_replaces_a_desktop_master(db, world, stub_pipeline):
    _arr, drafts = _lineage(db, world, [900])
    draft = drafts[0]
    draft.master_source = "desktop"
    draft.master_key = "users/x/desktop-master.wav"
    draft.master_wav_hash = "cd" * 32
    draft.lufs = -14.0
    job = RenderJob(draft_id=draft.id, state="running")
    db.add(job)
    db.commit()
    render.render_draft(db, stub_pipeline, job, draft)
    assert draft.master_key == "users/x/desktop-master.wav" and draft.master_wav_hash == "cd" * 32
    assert draft.master_source == "desktop" and draft.lufs == -14.0
    assert draft.audio_key and draft.preview_status == "ready"


@pytest.mark.parametrize("attempts, retryable, preview, job_state", [
    (1, True, "queued", "queued"),
    (3, True, "failed", "failed"),
    (1, False, "failed", "failed"),
])
def test_a_failed_preview_never_fails_the_draft(db, world, attempts, retryable, preview, job_state):
    _arr, drafts = _lineage(db, world, [900])
    draft = drafts[0]
    job = RenderJob(draft_id=draft.id, state="running", attempts=attempts, max_attempts=3)
    db.add(job)
    db.commit()
    poller.record_render_failure(db, job, draft, "boom", retryable)
    assert draft.status == "ready" and draft.error is None
    assert draft.preview_status == preview and job.state == job_state and job.error == "boom"


def test_a_failed_cloud_render_still_fails_the_draft(db, world):
    _arr, drafts = _lineage(db, world, [900], origin="cloud")
    draft = drafts[0]
    job = RenderJob(draft_id=draft.id, state="running", attempts=3, max_attempts=3)
    db.add(job)
    db.commit()
    poller.record_render_failure(db, job, draft, "boom", True)
    assert draft.status == "failed" and draft.error == "boom" and job.state == "failed"


# ---------------------------------------------------------------------------
# Throttle timing on a fake clock (S-074)
# ---------------------------------------------------------------------------

def test_the_worker_schedules_at_most_every_ten_seconds(monkeypatch):
    clock = {"now": 1000.0}
    runs = []

    class _Session:
        def close(self):
            pass

    monkeypatch.setattr(poller.time, "monotonic", lambda: clock["now"])
    monkeypatch.setattr(poller, "SessionLocal", _Session)
    monkeypatch.setattr(poller.desktop_sync, "schedule_previews",
                        lambda db: runs.append(clock["now"]) or {"queued": 0, "skipped": 0})
    worker = poller.Worker("m1", storage=None)
    for t in (1000.0, 1002.0, 1009.9, 1010.0, 1011.0, 1025.0):
        clock["now"] = t
        worker.schedule_previews()
    assert runs == [1000.0, 1010.0, 1025.0]
    assert poller.PREVIEW_SCHEDULE_SECONDS == 10.0


def test_a_burst_of_edits_gets_one_preview_after_the_quiet_period(db, world, monkeypatch):
    """Edits at t+0/60/100 s and a late one at t+300 s; the worker ticks every
    10 s. Exactly two previews: the t+100 head at t+220 (its 120 s of quiet),
    the t+300 head at t+420 — every superseded checkpoint skipped."""
    monkeypatch.setattr(desktop_sync.settings, "arranger_preview_quiet_seconds", 120)
    t0 = NOW
    edits = [0, 60, 100, 300]
    arrangement = Arrangement(project_id=world["project"].id, origin="desktop", doc_id="arr-burst")
    db.add(arrangement)
    db.commit()
    parent, made, queued_at = None, {}, {}
    for tick in range(0, 501, 10):
        now = t0 + timedelta(seconds=tick)
        for at in [e for e in edits if e <= tick and e not in made]:
            draft = Draft(arrangement_id=arrangement.id, bundle_id=world["bundle"].id,
                          parent_draft_id=parent, contract={"blocks": [], "stem_refs": {}},
                          contract_hash="h", seed=0, generator_version="g", status="ready",
                          origin="desktop", preview_status="pending",
                          created_at=t0 + timedelta(seconds=at))
            db.add(draft)
            db.flush()
            arrangement.head_draft_id = draft.id
            db.commit()
            made[at], parent = draft, draft.id
        desktop_sync.schedule_previews(db, now=now)
        for at, draft in made.items():
            if draft.preview_status == "queued" and at not in queued_at:
                queued_at[at] = tick
    assert queued_at == {100: 220, 300: 420}
    assert [made[at].preview_status for at in (0, 60)] == ["skipped", "skipped"]
    jobs = db.query(RenderJob).order_by(RenderJob.id).all()
    assert [j.draft_id for j in jobs] == [made[100].id, made[300].id]
    assert all(j.priority == desktop_sync.PREVIEW_PRIORITY for j in jobs)
