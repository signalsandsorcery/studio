"""D-089 "Auto Sync Arrangements": a bundle uploads opportunistically over
sessions — possibly DAYS — with a fresh begin each session. Three rules make
that work (all inside the existing begin/upload/finalize contract):

(A) Blobs persist independently of bundles. Begin ADOPTS a referenced blob
    that is already in storage under the caller's own project prefix (size
    verified — Tigris exposes no SHA-256 on HEAD, so this is the same trust
    as finalize's HEAD check): it is ledgered, counted as used, and listed in
    `skipped`. Uploaded work is never re-sent, across sessions or manifests.
(B) Reservations are re-made at each begin: the user's OTHER uploading bundles
    whose upload URLs have expired lose their reservation (they stay
    resumable — a re-begin re-reserves), and a resumed bundle's reservation
    shrinks to what is still missing. Edited sessions never stack.
(C) Finalize guarantees its own quota: a bundle whose reservation was
    released reserves the shortfall first (429 when over) before sealing."""
import uuid
from datetime import datetime, timedelta

from app.config import settings
from app.models.arranger import Blob, Bundle, UserArrangerStorage
from app.models.subscription_tier import SubscriptionTier
from app.models.user import User
from app.services.arranger.storage import blob_key
from tests.arranger_fixtures import make_manifest
from tests.test_arranger_bundles import TOTAL_BYTES, arranger_client, begin, fake_storage  # noqa: F401

MB = 1_000_000


def _user(db):
    return db.query(User).filter(User.clerk_user_id == "test_clerk_user_123").first()


def _storage_row(db):
    db.expire_all()
    return db.get(UserArrangerStorage, _user(db).id)


def _put(fake_storage, db, project_id, sha, size=MB):
    fake_storage.objects[blob_key(str(_user(db).id), str(project_id), sha)] = size


def _edited(label):
    """The fixture manifest with its first stem replaced (an edit between sessions)."""
    m = make_manifest()
    sha = uuid.uuid5(uuid.NAMESPACE_URL, label).hex * 2
    m["files"][0]["sha256"] = sha
    m["scenes"][0]["stems"][0]["content_hash"] = sha
    return m


def _age(db, bundle_id, seconds):
    db.expire_all()
    bundle = db.get(Bundle, uuid.UUID(bundle_id))
    bundle.created_at = datetime.utcnow() - timedelta(seconds=seconds)
    db.commit()


STALE = settings.arranger_presign_expiry_seconds + 60


# -- (A) adoption ----------------------------------------------------------------

def test_a_re_begin_skips_files_uploaded_in_an_earlier_session(arranger_client, fake_storage, db):
    plan = begin(arranger_client).json()
    done = [u["sha256"] for u in plan["upload"][:2]]
    for sha in done:
        _put(fake_storage, db, plan["project_id"], sha)

    again = begin(arranger_client).json()
    assert again["bundle_id"] == plan["bundle_id"]
    assert sorted(again["skipped"]) == sorted(done)
    assert sorted(u["sha256"] for u in again["upload"]) == sorted(u["sha256"] for u in plan["upload"][2:])
    row = _storage_row(db)
    assert row.bytes_used == 2 * MB and row.bytes_reserved == 3 * MB  # adopted, and the reservation shrank
    assert db.query(Blob).filter(Blob.sha256.in_(done)).count() == 2

    for u in again["upload"]:
        _put(fake_storage, db, plan["project_id"], u["sha256"])
    sealed = arranger_client.post(f"/v1/arranger/bundles/{plan['bundle_id']}/finalize")
    assert sealed.status_code == 200 and sealed.json()["state"] == "sealed"
    row = _storage_row(db)
    assert row.bytes_used == TOTAL_BYTES and row.bytes_reserved == 0


def test_adoption_never_counts_a_blob_twice(arranger_client, fake_storage, db):
    plan = begin(arranger_client).json()
    _put(fake_storage, db, plan["project_id"], plan["upload"][0]["sha256"])
    for _ in range(3):
        begin(arranger_client)
    row = _storage_row(db)
    assert row.bytes_used == MB and row.bytes_reserved == 4 * MB
    assert db.query(Blob).count() == 1


def test_a_changed_manifest_reuses_files_uploaded_under_the_old_bundle(arranger_client, fake_storage, db):
    plan = begin(arranger_client).json()
    kept = [f["sha256"] for f in make_manifest()["files"][1:3]]  # still referenced after the edit
    for sha in kept:
        _put(fake_storage, db, plan["project_id"], sha)
    edited = begin(arranger_client, manifest=_edited("session-2")).json()
    assert edited["bundle_id"] != plan["bundle_id"]
    assert sorted(edited["skipped"]) == sorted(kept)
    assert len(edited["upload"]) == 3


def test_no_adoption_outside_the_callers_own_project_prefix(arranger_client, fake_storage, db):
    manifest = make_manifest()
    sha = manifest["files"][0]["sha256"]
    other_user, other_project = uuid.uuid4(), uuid.uuid4()
    fake_storage.objects[blob_key(str(other_user), str(other_project), sha)] = MB  # someone else's copy
    plan = begin(arranger_client).json()
    fake_storage.objects[blob_key(str(_user(db).id), str(other_project), sha)] = MB  # my OTHER project's copy
    again = begin(arranger_client).json()
    assert sha in {u["sha256"] for u in plan["upload"]} and sha in {u["sha256"] for u in again["upload"]}
    assert again["skipped"] == [] and db.query(Blob).count() == 0


def test_a_size_mismatch_is_re_uploaded_not_adopted(arranger_client, fake_storage, db):
    plan = begin(arranger_client).json()
    sha = plan["upload"][0]["sha256"]
    _put(fake_storage, db, plan["project_id"], sha, size=MB - 1)  # a truncated or foreign object
    again = begin(arranger_client).json()
    assert sha in {u["sha256"] for u in again["upload"]} and sha not in again["skipped"]
    assert db.query(Blob).count() == 0 and _storage_row(db).bytes_used == 0


# -- (B) reservations re-made at each begin --------------------------------------

def test_a_begin_releases_the_stale_reservation_of_an_abandoned_bundle(arranger_client, fake_storage, db):
    old = begin(arranger_client).json()
    _age(db, old["bundle_id"], STALE)
    new = begin(arranger_client, manifest=_edited("session-2")).json()
    db.expire_all()
    assert db.get(Bundle, uuid.UUID(old["bundle_id"])).bytes_reserved == 0
    assert db.get(Bundle, uuid.UUID(old["bundle_id"])).state == "uploading"  # resumable, not expired
    assert _storage_row(db).bytes_reserved == TOTAL_BYTES  # the new bundle's, only
    assert new["state"] == "uploading"


def test_a_fresh_concurrent_bundle_keeps_its_reservation(arranger_client, fake_storage, db):
    old = begin(arranger_client).json()  # another device, mid-upload with live URLs
    begin(arranger_client, manifest=_edited("session-2"))
    db.expire_all()
    assert db.get(Bundle, uuid.UUID(old["bundle_id"])).bytes_reserved == TOTAL_BYTES
    assert _storage_row(db).bytes_reserved == 2 * TOTAL_BYTES


def test_a_released_bundle_re_reserves_when_it_resumes(arranger_client, fake_storage, db):
    old = begin(arranger_client).json()
    _age(db, old["bundle_id"], STALE)
    begin(arranger_client, manifest=_edited("session-2"))
    resumed = begin(arranger_client).json()
    db.expire_all()
    assert resumed["bundle_id"] == old["bundle_id"]
    assert db.get(Bundle, uuid.UUID(old["bundle_id"])).bytes_reserved == TOTAL_BYTES


def test_edited_sessions_over_days_never_stack_reservations(arranger_client, fake_storage, db):
    tier = db.query(SubscriptionTier).filter(SubscriptionTier.name == "free").first()
    tier.arranger_storage_bytes_limit = TOTAL_BYTES + 2 * MB  # room for ONE bundle, not two
    db.commit()
    previous = None
    for day in range(5):
        plan = begin(arranger_client, manifest=_edited(f"day-{day}")).json()
        assert plan.get("state") == "uploading", plan  # never a 429
        _put(fake_storage, db, plan["project_id"], plan["upload"][-1]["sha256"])  # a little progress each day
        if previous:
            db.expire_all()
            assert db.get(Bundle, uuid.UUID(previous)).bytes_reserved == 0
        row = _storage_row(db)
        assert row.bytes_used + row.bytes_reserved <= TOTAL_BYTES + MB
        _age(db, plan["bundle_id"], STALE)
        previous = plan["bundle_id"]


# -- (C) finalize guarantees its own quota ----------------------------------------

def _released_old_bundle(arranger_client, fake_storage, db):
    old = begin(arranger_client).json()
    _age(db, old["bundle_id"], STALE)
    begin(arranger_client, manifest=_edited("session-2"))  # releases old's reservation
    for f in make_manifest()["files"]:
        _put(fake_storage, db, old["project_id"], f["sha256"])
    return old


def test_finalizing_a_released_bundle_reserves_its_shortfall(arranger_client, fake_storage, db):
    old = _released_old_bundle(arranger_client, fake_storage, db)
    resp = arranger_client.post(f"/v1/arranger/bundles/{old['bundle_id']}/finalize")
    assert resp.status_code == 200 and resp.json()["state"] == "sealed"
    row = _storage_row(db)
    assert row.bytes_used == TOTAL_BYTES
    assert row.bytes_reserved == TOTAL_BYTES  # the other bundle's own reservation, untouched


def test_finalizing_a_released_bundle_over_quota_is_429_and_stays_open(arranger_client, fake_storage, db):
    old = _released_old_bundle(arranger_client, fake_storage, db)
    tier = db.query(SubscriptionTier).filter(SubscriptionTier.name == "free").first()
    tier.arranger_storage_bytes_limit = TOTAL_BYTES + MB  # the other bundle holds TOTAL_BYTES
    db.commit()
    resp = arranger_client.post(f"/v1/arranger/bundles/{old['bundle_id']}/finalize")
    assert resp.status_code == 429
    assert resp.json()["detail"]["error"] == "arranger_storage_limit_exceeded"
    db.expire_all()
    assert db.get(Bundle, uuid.UUID(old["bundle_id"])).state == "uploading"
    assert db.query(Blob).count() == 0
    row = _storage_row(db)
    assert row.bytes_used == 0 and row.bytes_reserved == TOTAL_BYTES


def test_begin_and_finalize_run_off_the_event_loop():
    """They HEAD every file in Tigris: as `async def` they would block every
    other request on the worker for the whole begin (D-089 begins often)."""
    import inspect

    from app.routes import arranger as routes

    assert not inspect.iscoroutinefunction(routes.begin_push)
    assert not inspect.iscoroutinefunction(routes.finalize_push)
