"""Draft creation + retrieval: quota reserve, contract generation, job queueing,
ownership scoping, and presigned artifact URLs when ready."""
import uuid

import pytest

from app.auth import get_current_user_claims
from app.main import app
from app.models.arranger import Draft, RenderJob
from app.models.subscription_tier import SubscriptionTier
from app.models.user import User
from app.services.arranger.storage import blob_key, get_storage
from tests.arranger_fixtures import FakeStorage, make_manifest


@pytest.fixture
def fake_storage():
    return FakeStorage()


@pytest.fixture
def arranger_client(client, fake_storage):
    app.dependency_overrides[get_current_user_claims] = lambda: {
        "sub": "test_clerk_user_123",
        "email": "test@example.com",
    }
    app.dependency_overrides[get_storage] = lambda: fake_storage
    return client


def sealed_project(arranger_client, fake_storage, db) -> dict:
    plan = arranger_client.post(
        "/v1/arranger/bundles",
        json={"document_id": "doc-123", "title": "T", "manifest": make_manifest()},
    ).json()
    user = db.query(User).filter(User.clerk_user_id == "test_clerk_user_123").first()
    for f in make_manifest()["files"]:
        fake_storage.objects[
            blob_key(str(user.id), plan["project_id"], f["sha256"])
        ] = f["size_bytes"]
    arranger_client.post(f"/v1/arranger/bundles/{plan['bundle_id']}/finalize")
    return plan


def test_create_draft_requires_sealed_bundle(arranger_client, db):
    plan = arranger_client.post(
        "/v1/arranger/bundles",
        json={"document_id": "doc-123", "title": "T", "manifest": make_manifest()},
    ).json()  # uploading, never finalized
    resp = arranger_client.post(
        f"/v1/arranger/projects/{plan['project_id']}/drafts", json={}
    )
    assert resp.status_code == 409
    assert resp.json()["detail"]["error"] == "no_sealed_bundle"


def test_create_draft_queues_contract_and_job(arranger_client, fake_storage, db):
    plan = sealed_project(arranger_client, fake_storage, db)
    resp = arranger_client.post(
        f"/v1/arranger/projects/{plan['project_id']}/drafts", json={"seed": 42}
    )
    assert resp.status_code == 202
    body = resp.json()
    assert body["status"] == "queued"

    draft = db.get(Draft, uuid.UUID(body["draft_id"]))
    assert draft.status == "queued"
    assert draft.seed == 42
    assert draft.contract["contract_version"] == "arrangement/0"
    assert draft.contract["generator"]["seed"] == 42
    assert len(draft.contract_hash) == 64
    job = db.query(RenderJob).filter(RenderJob.draft_id == draft.id).first()
    assert job is not None and job.state == "queued"


def test_get_draft_reports_queued_without_urls(arranger_client, fake_storage, db):
    plan = sealed_project(arranger_client, fake_storage, db)
    body = arranger_client.post(
        f"/v1/arranger/projects/{plan['project_id']}/drafts", json={}
    ).json()
    resp = arranger_client.get(f"/v1/arranger/drafts/{body['draft_id']}")
    assert resp.status_code == 200
    doc = resp.json()
    assert doc["status"] == "queued"
    assert "audio_url" not in doc
    assert "contract" not in doc


def test_get_draft_ready_includes_presigned_urls(
    arranger_client, fake_storage, db, monkeypatch
):
    plan = sealed_project(arranger_client, fake_storage, db)
    body = arranger_client.post(
        f"/v1/arranger/projects/{plan['project_id']}/drafts", json={}
    ).json()
    draft = db.get(Draft, uuid.UUID(body["draft_id"]))
    draft.status = "ready"
    draft.audio_key = "u/x/p/y/drafts/z/draft.m4a"
    draft.peaks_key = "u/x/p/y/drafts/z/peaks.json"
    db.commit()

    import app.routes.arranger as arranger_routes
    monkeypatch.setattr(arranger_routes, "get_storage", lambda: fake_storage)

    doc = arranger_client.get(f"/v1/arranger/drafts/{body['draft_id']}").json()
    assert doc["status"] == "ready"
    assert doc["audio_url"].startswith("https://fake-tigris.test/")
    assert doc["peaks_url"].startswith("https://fake-tigris.test/")
    assert doc["contract"]["contract_version"] == "arrangement/0"


def test_get_draft_ready_includes_download_urls(
    arranger_client, fake_storage, db, monkeypatch
):
    """Attachment-disposition downloads: WAV master + m4a, named after the
    project-title slug + short draft id. No master_key (a pre-master-upload
    draft) → no WAV url, but the m4a download still offers."""
    plan = sealed_project(arranger_client, fake_storage, db)
    body = arranger_client.post(
        f"/v1/arranger/projects/{plan['project_id']}/drafts", json={}
    ).json()
    draft = db.get(Draft, uuid.UUID(body["draft_id"]))
    draft.status = "ready"
    draft.audio_key = "u/x/p/y/drafts/z/draft.m4a"
    draft.peaks_key = "u/x/p/y/drafts/z/peaks.json"
    draft.master_key = "u/x/p/y/drafts/z/master.wav"
    db.commit()

    import app.routes.arranger as arranger_routes
    monkeypatch.setattr(arranger_routes, "get_storage", lambda: fake_storage)

    doc = arranger_client.get(f"/v1/arranger/drafts/{body['draft_id']}").json()
    short = body["draft_id"][:8]
    assert doc["download_wav_url"].endswith(f"dl=t-{short}.wav")  # title 'T' → slug 't'
    assert "master.wav" in doc["download_wav_url"]
    assert doc["download_m4a_url"].endswith(f"dl=t-{short}.m4a")
    # The streaming url stays disposition-free — it feeds the <audio> element.
    assert "dl=" not in doc["audio_url"]

    draft.master_key = None
    db.commit()
    doc = arranger_client.get(f"/v1/arranger/drafts/{body['draft_id']}").json()
    assert "download_wav_url" not in doc
    assert doc["download_m4a_url"].endswith(".m4a")


def test_download_filename_stem_slugging():
    """Content-Disposition basenames: ASCII slug of the title (or a fallback)
    + the short draft id, header-safe and bounded."""
    from app.routes.arranger import _download_filename_stem

    draft_id = "27ea6c7c-0000-0000-0000-000000000000"
    assert _download_filename_stem("EastVan Album", draft_id) == "eastvan-album-27ea6c7c"
    assert _download_filename_stem(None, draft_id) == "arrangement-27ea6c7c"
    assert _download_filename_stem("!!!", draft_id) == "arrangement-27ea6c7c"
    assert _download_filename_stem("Über Nacht", draft_id) == "ber-nacht-27ea6c7c"
    assert _download_filename_stem("x" * 100, draft_id) == ("x" * 48) + "-27ea6c7c"


def test_get_project_music_summary(arranger_client, fake_storage, db):
    """BPM/key/meter surface on project detail once a bundle is sealed —
    sourced from the manifest (scene order, deduped), absent before the
    first push."""
    manifest = make_manifest()
    manifest["scenes"][0]["key"] = "F minor"
    manifest["scenes"][1]["key"] = "Ab major"
    plan = arranger_client.post(
        "/v1/arranger/bundles",
        json={"document_id": "doc-music", "title": "T", "manifest": manifest},
    ).json()

    doc = arranger_client.get(f"/v1/arranger/projects/{plan['project_id']}").json()
    assert "music" not in doc  # nothing sealed yet

    user = db.query(User).filter(User.clerk_user_id == "test_clerk_user_123").first()
    for f in manifest["files"]:
        fake_storage.objects[
            blob_key(str(user.id), plan["project_id"], f["sha256"])
        ] = f["size_bytes"]
    arranger_client.post(f"/v1/arranger/bundles/{plan['bundle_id']}/finalize")

    doc = arranger_client.get(f"/v1/arranger/projects/{plan['project_id']}").json()
    assert doc["music"] == {
        "bpm": 120.0,
        "sample_rate": 48000,
        "keys": ["F minor", "Ab major"],
        "time_signatures": ["4/4"],
        "scene_count": 2,
    }


def test_get_draft_is_user_scoped(arranger_client, fake_storage, db):
    plan = sealed_project(arranger_client, fake_storage, db)
    body = arranger_client.post(
        f"/v1/arranger/projects/{plan['project_id']}/drafts", json={}
    ).json()
    app.dependency_overrides[get_current_user_claims] = lambda: {
        "sub": "another_user", "email": "other@example.com",
    }
    resp = arranger_client.get(f"/v1/arranger/drafts/{body['draft_id']}")
    assert resp.status_code == 404


def test_render_quota_enforced(arranger_client, fake_storage, db):
    tier = db.query(SubscriptionTier).filter(SubscriptionTier.name == "free").first()
    tier.arranger_renders_per_day = 2
    db.commit()
    plan = sealed_project(arranger_client, fake_storage, db)
    url = f"/v1/arranger/projects/{plan['project_id']}/drafts"
    # The seal auto-created the default draft (one reservation) — one left.
    assert arranger_client.post(url, json={}).status_code == 202
    resp = arranger_client.post(url, json={})
    assert resp.status_code == 429
    assert resp.json()["detail"]["error"] == "arranger_render_limit_exceeded"


def test_drafts_from_older_bundles_are_flagged_never_destroyed(
    arranger_client, fake_storage, db
):
    """A new push must NOT invalidate existing mixes — older-bundle drafts stay
    playable and are merely FLAGGED (from_latest_bundle=False) for the UI."""
    from app.models.user import User as UserModel
    from app.services.arranger.storage import blob_key as bk

    plan = sealed_project(arranger_client, fake_storage, db)
    old_draft = arranger_client.post(
        f"/v1/arranger/projects/{plan['project_id']}/drafts", json={}
    ).json()

    # Local project changed → a second push seals a NEW bundle.
    changed = make_manifest()
    new_sha = "e" * 64
    changed["files"][0]["sha256"] = new_sha
    changed["scenes"][0]["stems"][0]["content_hash"] = new_sha
    plan2 = arranger_client.post(
        "/v1/arranger/bundles",
        json={"document_id": "doc-123", "title": "T", "manifest": changed},
    ).json()
    user = db.query(UserModel).filter(
        UserModel.clerk_user_id == "test_clerk_user_123"
    ).first()
    for f in changed["files"]:
        fake_storage.objects[
            bk(str(user.id), plan2["project_id"], f["sha256"])
        ] = f["size_bytes"]
    arranger_client.post(f"/v1/arranger/bundles/{plan2['bundle_id']}/finalize")
    new_draft = arranger_client.post(
        f"/v1/arranger/projects/{plan2['project_id']}/drafts", json={}
    ).json()

    detail = arranger_client.get(f"/v1/arranger/projects/{plan['project_id']}").json()
    flags = {
        d["draft_id"]: d["from_latest_bundle"]
        for a in detail["arrangements"]
        for d in a["drafts"]
    }
    assert flags[old_draft["draft_id"]] is False  # flagged, not deleted
    assert flags[new_draft["draft_id"]] is True

    # The old mix is still fully retrievable — nothing was destroyed.
    old_detail = arranger_client.get(
        f"/v1/arranger/drafts/{old_draft['draft_id']}"
    )
    assert old_detail.status_code == 200
    assert old_detail.json()["from_latest_bundle"] is False
    assert arranger_client.get(
        f"/v1/arranger/drafts/{new_draft['draft_id']}"
    ).json()["from_latest_bundle"] is True


def test_worker_modules_import_cleanly():
    """Poller/render/compiler must stay importable (worker boots headless)."""
    import app.worker.compiler  # noqa: F401
    import app.worker.poller  # noqa: F401
    import app.worker.render  # noqa: F401


def test_seal_auto_creates_default_draft(arranger_client, fake_storage, db):
    """Finalize auto-queues the default arrangement (deterministic seed from
    the bundle hash) so the arranger screen has something rendering on
    arrival; a re-finalize never duplicates it."""
    from app.models.arranger import Bundle, Draft

    plan = sealed_project(arranger_client, fake_storage, db)
    bundle_id = uuid.UUID(plan["bundle_id"])
    drafts = db.query(Draft).filter(Draft.bundle_id == bundle_id).all()
    assert len(drafts) == 1
    bundle = db.get(Bundle, bundle_id)
    assert drafts[0].seed == int(bundle.bundle_hash[:8], 16) % 1_000_000_007
    # Re-finalize (idempotent seal path) must not create a second default.
    arranger_client.post(f"/v1/arranger/bundles/{bundle_id}/finalize")
    assert db.query(Draft).filter(Draft.bundle_id == bundle_id).count() == 1
