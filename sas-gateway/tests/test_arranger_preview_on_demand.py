"""S-198 (web parity P3): server previews of desktop drafts ON DEMAND.

ARRANGER_PREVIEW_MODE = "quiet" (the default: today's behaviour, every quiet
head is rendered) | "on_demand" (the scheduler only does its skip
bookkeeping; a preview renders when the owner asks — POST
/drafts/{id}/preview — or when its share link is opened). A share open spends
the owner's render quota within a hard bound: it acts only on a head whose
preview was never attempted ('pending'), so at most ONE render per head draft
(a new head only comes from the owner's own edits), on top of the share
route's per-IP rate limit.
"""
import uuid

import pytest

from app.config import settings
from app.models.arranger import Draft, RenderJob
from app.services.arranger import desktop_sync
from tests.test_arranger_share import ALWAYS, OPTIONAL, _mint, _public, _upload_master, share_key  # noqa: F401
from tests.test_arranger_sync_api import api, desktop, engine, fake_storage, post_ops, push  # noqa: F401
from tests.test_arranger_sync_previews import NOW, _lineage, world  # noqa: F401


@pytest.fixture
def on_demand(monkeypatch):
    monkeypatch.setattr(settings, "arranger_preview_mode", "on_demand")


def _jobs(db, draft_id):
    return db.query(RenderJob).filter(RenderJob.draft_id == uuid.UUID(str(draft_id))).all()


def _deny_quota(monkeypatch):
    monkeypatch.setattr(desktop_sync.quota, "reserve_render",
                        lambda _db, _user: (False, {"error": "arranger_render_limit_exceeded"}))


# -- the switch -------------------------------------------------------------

def test_the_default_mode_is_quiet():
    assert settings.arranger_preview_mode == "quiet"


def test_on_demand_never_auto_queues_but_keeps_its_bookkeeping(db, world, on_demand):
    _arr, drafts = _lineage(db, world, [900, 600, 300])
    assert desktop_sync.schedule_previews(db, now=NOW) == {"queued": 0, "skipped": 2}
    assert drafts[-1].preview_status == "pending"
    assert db.query(RenderJob).count() == 0


# -- the owner's request ----------------------------------------------------

def test_the_owner_requests_a_preview_once(api, fake_storage, db, on_demand):
    _plan, root = desktop(api, fake_storage, db)
    first = api.post(f"/v1/arranger/drafts/{root['draft_id']}/preview")
    assert first.status_code == 202, first.text
    assert first.json()["preview_status"] == "queued"
    again = api.post(f"/v1/arranger/drafts/{root['draft_id']}/preview")
    assert again.status_code == 200 and again.json()["preview_status"] == "queued"
    jobs = _jobs(db, root["draft_id"])
    assert len(jobs) == 1 and jobs[0].priority == desktop_sync.PREVIEW_PRIORITY


def test_the_request_works_in_quiet_mode_too(api, fake_storage, db):
    """An explicit owner request is never 'automatic', whatever the mode."""
    _plan, root = desktop(api, fake_storage, db)
    assert api.post(f"/v1/arranger/drafts/{root['draft_id']}/preview").status_code == 202


def test_only_the_head_of_a_desktop_lineage_previews(api, fake_storage, db, on_demand):
    _plan, root = desktop(api, fake_storage, db)
    child = post_ops(api, root["draft_id"], [{"op": "rename_arrangement", "arrangementId": "arr-1",
                                              "name": "v2"}]).json()
    stale = api.post(f"/v1/arranger/drafts/{root['draft_id']}/preview")
    assert stale.status_code == 409 and stale.json()["detail"]["error"] == "not_head"
    assert stale.json()["detail"]["head_draft_id"] == child["draft_id"]
    cloud = db.query(Draft).filter(Draft.origin == "cloud").first()
    if cloud is not None:
        refused = api.post(f"/v1/arranger/drafts/{cloud.id}/preview")
        assert refused.status_code == 409 and refused.json()["detail"]["error"] == "not_desktop_draft"
    assert _jobs(db, root["draft_id"]) == []


def test_a_desktop_master_needs_no_preview(api, fake_storage, db, on_demand):
    _plan, root = desktop(api, fake_storage, db)
    _upload_master(api, fake_storage, root["draft_id"])
    resp = api.post(f"/v1/arranger/drafts/{root['draft_id']}/preview")
    assert resp.status_code == 200 and resp.json()["playback"] == "desktop_master"
    assert _jobs(db, root["draft_id"]) == []


def test_quota_refusal_is_a_429_and_the_owner_may_retry(api, fake_storage, db, on_demand, monkeypatch):
    _plan, root = desktop(api, fake_storage, db)
    real = desktop_sync.quota.reserve_render
    _deny_quota(monkeypatch)
    refused = api.post(f"/v1/arranger/drafts/{root['draft_id']}/preview")
    assert refused.status_code == 429
    assert refused.json()["detail"]["error"] == "arranger_render_limit_exceeded"
    assert db.get(Draft, uuid.UUID(root["draft_id"])).preview_status == "skipped"
    monkeypatch.setattr(desktop_sync.quota, "reserve_render", real)
    assert api.post(f"/v1/arranger/drafts/{root['draft_id']}/preview").status_code == 202
    assert len(_jobs(db, root["draft_id"])) == 1


def test_a_failed_preview_can_be_requested_again(api, fake_storage, db, on_demand):
    _plan, root = desktop(api, fake_storage, db)
    api.post(f"/v1/arranger/drafts/{root['draft_id']}/preview")
    [job] = _jobs(db, root["draft_id"])
    job.state, job.attempts, job.error = "failed", 3, "boom"
    db.get(Draft, uuid.UUID(root["draft_id"])).preview_status = "failed"
    db.commit()
    assert api.post(f"/v1/arranger/drafts/{root['draft_id']}/preview").status_code == 202
    db.expire_all()
    [job] = _jobs(db, root["draft_id"])
    assert job.state == "queued" and job.attempts == 0 and job.error is None


def test_previews_switched_off_refuse_the_request(api, fake_storage, db, on_demand, monkeypatch):
    monkeypatch.setattr(settings, "arranger_preview_enabled", False)
    _plan, root = desktop(api, fake_storage, db)
    resp = api.post(f"/v1/arranger/drafts/{root['draft_id']}/preview")
    assert resp.status_code == 409 and resp.json()["detail"]["error"] == "previews_disabled"


# -- the share link ---------------------------------------------------------

def test_opening_a_share_queues_the_heads_preview_once(api, fake_storage, db, on_demand):
    _plan, root = desktop(api, fake_storage, db)
    token = _mint(api, db, root)["token"]
    body = _public(api, f"/v1/arranger/share/{token}").json()
    assert body["playback"] is None and body["preview_status"] == "queued"
    assert set(body) <= ALWAYS | OPTIONAL | {"preview_status"}
    for _ in range(3):
        _public(api, f"/v1/arranger/share/{token}")
    assert len(_jobs(db, root["draft_id"])) == 1


def test_a_share_open_never_retries_a_skipped_preview(api, fake_storage, db, on_demand, monkeypatch):
    _plan, root = desktop(api, fake_storage, db)
    token = _mint(api, db, root)["token"]
    _deny_quota(monkeypatch)
    body = _public(api, f"/v1/arranger/share/{token}").json()
    assert body["preview_status"] == "skipped"
    monkeypatch.undo()  # quota back, but anonymous viewers don't get a second try
    monkeypatch.setattr(settings, "arranger_preview_mode", "on_demand")
    _public(api, f"/v1/arranger/share/{token}")
    assert _jobs(db, root["draft_id"]) == []


def test_a_share_with_a_desktop_master_renders_nothing(api, fake_storage, db, on_demand):
    _plan, root = desktop(api, fake_storage, db)
    _upload_master(api, fake_storage, root["draft_id"])
    token = _mint(api, db, root)["token"]
    body = _public(api, f"/v1/arranger/share/{token}").json()
    assert body["playback"] == "desktop_master" and "preview_status" not in body
    assert _jobs(db, root["draft_id"]) == []


def test_quiet_mode_shares_are_untouched(api, fake_storage, db):
    """Inert by default: opening a share renders nothing and the response
    has exactly today's keys."""
    _plan, root = desktop(api, fake_storage, db)
    token = _mint(api, db, root)["token"]
    body = _public(api, f"/v1/arranger/share/{token}").json()
    assert body["playback"] is None and "preview_status" not in body
    assert _jobs(db, root["draft_id"]) == []
