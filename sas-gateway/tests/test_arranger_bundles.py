"""Bundle push protocol: begin (plan/dedup/reserve), finalize (verify/seal),
idempotent resume, quota interplay, and project purge."""
import pytest

from app.auth import get_current_user_claims
from app.main import app
from app.models.arranger import Blob, Bundle, Project, UserArrangerStorage
from app.models.subscription_tier import SubscriptionTier
from app.models.user import User
from app.services.arranger.storage import blob_key, get_storage
from tests.arranger_fixtures import FakeStorage, make_manifest

TOTAL_BYTES = 5_000_000  # 5 stems × 1 MB in the fixture manifest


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


def begin(arranger_client, manifest=None):
    return arranger_client.post(
        "/v1/arranger/bundles",
        json={
            "document_id": "doc-123",
            "title": "Test Project",
            "manifest": manifest or make_manifest(),
        },
    )


def upload_all_and_finalize(arranger_client, fake_storage, db, plan):
    user = db.query(User).filter(User.clerk_user_id == "test_clerk_user_123").first()
    manifest = make_manifest()
    sizes = {f["sha256"]: f["size_bytes"] for f in manifest["files"]}
    for f in manifest["files"]:
        key = blob_key(str(user.id), plan["project_id"], f["sha256"])
        fake_storage.objects[key] = sizes[f["sha256"]]
    return arranger_client.post(f"/v1/arranger/bundles/{plan['bundle_id']}/finalize")


def test_begin_push_returns_plan_and_reserves_storage(arranger_client, db):
    resp = begin(arranger_client)
    assert resp.status_code == 200
    plan = resp.json()
    assert plan["state"] == "uploading"
    assert len(plan["upload"]) == 5
    assert plan["skipped"] == []
    assert all(u["url"].startswith("https://fake-tigris.test/") for u in plan["upload"])

    user = db.query(User).filter(User.clerk_user_id == "test_clerk_user_123").first()
    storage_row = db.get(UserArrangerStorage, user.id)
    assert storage_row.bytes_reserved == TOTAL_BYTES
    assert storage_row.bytes_used == 0


def test_begin_push_is_idempotent_resume(arranger_client, db):
    first = begin(arranger_client).json()
    second = begin(arranger_client).json()
    assert first["bundle_id"] == second["bundle_id"]
    assert len(second["upload"]) == 5  # nothing uploaded yet — full plan again

    user = db.query(User).filter(User.clerk_user_id == "test_clerk_user_123").first()
    storage_row = db.get(UserArrangerStorage, user.id)
    assert storage_row.bytes_reserved == TOTAL_BYTES  # reserved once, not twice


def test_finalize_rejects_missing_blobs(arranger_client, db):
    plan = begin(arranger_client).json()
    resp = arranger_client.post(f"/v1/arranger/bundles/{plan['bundle_id']}/finalize")
    assert resp.status_code == 409
    detail = resp.json()["detail"]
    assert detail["error"] == "bundle_incomplete"
    assert len(detail["missing"]) == 5
    assert all(m["reason"] == "not_uploaded" for m in detail["missing"])


def test_finalize_seals_and_commits_quota(arranger_client, fake_storage, db):
    plan = begin(arranger_client).json()
    resp = upload_all_and_finalize(arranger_client, fake_storage, db, plan)
    assert resp.status_code == 200
    assert resp.json()["state"] == "sealed"

    user = db.query(User).filter(User.clerk_user_id == "test_clerk_user_123").first()
    assert db.query(Blob).filter(Blob.user_id == user.id).count() == 5
    storage_row = db.get(UserArrangerStorage, user.id)
    assert storage_row.bytes_used == TOTAL_BYTES
    assert storage_row.bytes_reserved == 0
    bundle = db.get(Bundle, __import__("uuid").UUID(plan["bundle_id"]))
    assert bundle.state == "sealed"
    assert bundle.bytes_reserved == 0


def test_repush_after_seal_skips_everything(arranger_client, fake_storage, db):
    plan = begin(arranger_client).json()
    upload_all_and_finalize(arranger_client, fake_storage, db, plan)
    replay = begin(arranger_client).json()
    assert replay["state"] == "sealed"
    assert replay["upload"] == []
    assert len(replay["skipped"]) == 5


def test_incremental_repush_uploads_only_changed_stem(arranger_client, fake_storage, db):
    plan = begin(arranger_client).json()
    upload_all_and_finalize(arranger_client, fake_storage, db, plan)

    changed = make_manifest()
    new_sha = "f" * 64
    changed["files"][0]["sha256"] = new_sha
    changed["scenes"][0]["stems"][0]["content_hash"] = new_sha

    resp = begin(arranger_client, manifest=changed)
    assert resp.status_code == 200
    plan2 = resp.json()
    assert plan2["state"] == "uploading"
    assert [u["sha256"] for u in plan2["upload"]] == [new_sha]
    assert len(plan2["skipped"]) == 4

    user = db.query(User).filter(User.clerk_user_id == "test_clerk_user_123").first()
    storage_row = db.get(UserArrangerStorage, user.id)
    assert storage_row.bytes_reserved == 1_000_000  # only the changed stem


def test_invalid_manifest_is_422(arranger_client):
    bad = make_manifest()
    bad["files"][0]["sha256"] = "not-hex"
    resp = begin(arranger_client, manifest=bad)
    assert resp.status_code == 422
    assert resp.json()["detail"]["error"] == "invalid_manifest"


def test_oversize_bundle_is_413(arranger_client, db):
    tier = db.query(SubscriptionTier).filter(SubscriptionTier.name == "free").first()
    tier.arranger_max_bundle_bytes = 1000
    db.commit()
    resp = begin(arranger_client)
    assert resp.status_code == 413
    assert resp.json()["detail"]["error"] == "arranger_bundle_too_large"


def test_storage_quota_exceeded_is_429(arranger_client, db):
    tier = db.query(SubscriptionTier).filter(SubscriptionTier.name == "free").first()
    tier.arranger_storage_bytes_limit = TOTAL_BYTES - 1
    db.commit()
    resp = begin(arranger_client)
    assert resp.status_code == 429
    assert resp.json()["detail"]["error"] == "arranger_storage_limit_exceeded"


def test_delete_project_purges_everything(arranger_client, fake_storage, db):
    plan = begin(arranger_client).json()
    upload_all_and_finalize(arranger_client, fake_storage, db, plan)

    resp = arranger_client.delete(f"/v1/arranger/projects/{plan['project_id']}")
    assert resp.status_code == 200
    body = resp.json()
    assert body["deleted"] is True
    assert body["freed_bytes"] == TOTAL_BYTES
    assert body["objects_deleted"] == 5

    user = db.query(User).filter(User.clerk_user_id == "test_clerk_user_123").first()
    assert db.query(Project).filter(Project.user_id == user.id).count() == 0
    assert db.query(Blob).filter(Blob.user_id == user.id).count() == 0
    assert db.query(Bundle).count() == 0
    storage_row = db.get(UserArrangerStorage, user.id)
    assert storage_row.bytes_used == 0
    assert fake_storage.deleted_prefixes == [f"u/{user.id}/p/{plan['project_id']}/"]


def _user(db):
    return db.query(User).filter(User.clerk_user_id == "test_clerk_user_123").first()


def test_repush_reuploads_blob_missing_from_storage(arranger_client, fake_storage, db):
    """The ledger says the blob exists; storage disagrees → the plan re-uploads
    it (dead row pruned, used bytes released) instead of sealing over a hole."""
    plan = begin(arranger_client).json()
    upload_all_and_finalize(arranger_client, fake_storage, db, plan)

    dead_sha = make_manifest()["files"][0]["sha256"]
    user = _user(db)
    del fake_storage.objects[blob_key(str(user.id), plan["project_id"], dead_sha)]

    replay = begin(arranger_client).json()
    assert replay["state"] == "uploading"  # the sealed bundle was reopened
    assert [u["sha256"] for u in replay["upload"]] == [dead_sha]
    assert len(replay["skipped"]) == 4

    db.expire_all()
    assert db.query(Blob).filter(Blob.sha256 == dead_sha).count() == 0
    storage_row = db.get(UserArrangerStorage, user.id)
    assert storage_row.bytes_used == TOTAL_BYTES - 1_000_000
    assert storage_row.bytes_reserved == 1_000_000

    # Healing completes: PUT the blob again, finalize re-seals, quota is whole.
    fake_storage.objects[blob_key(str(user.id), plan["project_id"], dead_sha)] = 1_000_000
    resp = arranger_client.post(f"/v1/arranger/bundles/{replay['bundle_id']}/finalize")
    assert resp.status_code == 200
    assert resp.json()["state"] == "sealed"
    db.expire_all()
    storage_row = db.get(UserArrangerStorage, user.id)
    assert storage_row.bytes_used == TOTAL_BYTES
    assert storage_row.bytes_reserved == 0


def test_repush_reuploads_blob_with_wrong_storage_size(arranger_client, fake_storage, db):
    """A truncated/corrupted object counts as missing — size must match the ledger."""
    plan = begin(arranger_client).json()
    upload_all_and_finalize(arranger_client, fake_storage, db, plan)

    bad_sha = make_manifest()["files"][1]["sha256"]
    user = _user(db)
    fake_storage.objects[blob_key(str(user.id), plan["project_id"], bad_sha)] = 5

    replay = begin(arranger_client).json()
    assert [u["sha256"] for u in replay["upload"]] == [bad_sha]
    db.expire_all()
    assert db.query(Blob).filter(Blob.sha256 == bad_sha).count() == 0


def test_incremental_repush_ignores_dead_blob_outside_manifest(arranger_client, fake_storage, db):
    """Only skip CANDIDATES are HEAD-verified: an incremental push whose
    manifest no longer references a (dead) blob neither verifies nor prunes it."""
    plan = begin(arranger_client).json()
    upload_all_and_finalize(arranger_client, fake_storage, db, plan)

    manifest = make_manifest()
    dropped_sha = manifest["files"][0]["sha256"]
    user = _user(db)
    del fake_storage.objects[blob_key(str(user.id), plan["project_id"], dropped_sha)]
    # New manifest replaces the dead stem with fresh content entirely.
    new_sha = "f" * 64
    manifest["files"][0]["sha256"] = new_sha
    manifest["scenes"][0]["stems"][0]["content_hash"] = new_sha

    plan2 = begin(arranger_client, manifest=manifest).json()
    assert [u["sha256"] for u in plan2["upload"]] == [new_sha]
    db.expire_all()
    # The unreferenced dead row is untouched (pruning happens only when a push
    # would otherwise SKIP the blob) — project delete still reclaims it.
    assert db.query(Blob).filter(Blob.sha256 == dropped_sha).count() == 1


def test_projects_are_user_scoped(arranger_client, db):
    plan = begin(arranger_client).json()
    # Same project id fetched as a different user → 404, never someone else's data.
    app.dependency_overrides[get_current_user_claims] = lambda: {
        "sub": "another_user", "email": "other@example.com",
    }
    resp = arranger_client.get(f"/v1/arranger/projects/{plan['project_id']}")
    assert resp.status_code == 404
