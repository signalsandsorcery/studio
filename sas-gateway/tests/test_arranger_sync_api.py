"""Local Arranger cloud sync API (S-064): desktop arrangements as a lineage
of immutable drafts, compare-and-swap ops, the project head poll, ops-since,
the stored/imported doc, and the desktop master upload.

The contract engine is the FakeContractEngine (tests/fake_contract.py): the
real package's applyOps/lowerLiteral are still landing (S-053). What is under
test here is the gateway's half: tenancy, CAS, lineage, validation, storage.
"""
import copy
import uuid

import pytest

from app.auth import get_current_user_claims
from app.main import app
from app.models.arranger import Arrangement, Draft, RenderJob, UserArrangerStorage
from app.models.user import User
from app.services.arranger.contract_bridge import get_contract_engine
from app.services.arranger.storage import blob_key, get_storage
from tests.arranger_fixtures import FakeStorage, fake_sha, make_manifest
from tests.fake_contract import FakeContractEngine, seeded_doc

V = FakeContractEngine.VERSION
USER_A = {"sub": "test_clerk_user_123", "email": "test@example.com"}
USER_B = {"sub": "intruder_clerk_user", "email": "b@example.com"}


@pytest.fixture
def fake_storage():
    return FakeStorage()


@pytest.fixture
def engine():
    return FakeContractEngine()


@pytest.fixture
def api(client, fake_storage, engine, monkeypatch):
    app.dependency_overrides[get_current_user_claims] = lambda: USER_A
    app.dependency_overrides[get_storage] = lambda: fake_storage
    app.dependency_overrides[get_contract_engine] = lambda: engine
    import app.routes.arranger as arranger_routes
    import app.routes.arranger_sync as sync_routes
    monkeypatch.setattr(arranger_routes, "get_storage", lambda: fake_storage)
    monkeypatch.setattr(sync_routes, "get_storage", lambda: fake_storage)
    return client


def _as(user):
    app.dependency_overrides[get_current_user_claims] = lambda: user


def push(api, fake_storage, db, manifest=None, document_id="doc-123") -> dict:
    manifest = manifest or make_manifest()
    plan = api.post("/v1/arranger/bundles",
                    json={"document_id": document_id, "title": "T", "manifest": manifest}).json()
    user = db.query(User).filter(User.clerk_user_id == USER_A["sub"]).first()
    for f in manifest["files"]:
        fake_storage.objects[blob_key(str(user.id), plan["project_id"], f["sha256"])] = f["size_bytes"]
    sealed = api.post(f"/v1/arranger/bundles/{plan['bundle_id']}/finalize").json()
    assert sealed["state"] == "sealed"
    return plan


def create(api, project_id, doc, **extra):
    return api.post(f"/v1/arranger/projects/{project_id}/arrangements",
                    json={"doc": doc, "contract_version": V, **extra})


def post_ops(api, draft_id, ops, **extra):
    return api.post(f"/v1/arranger/drafts/{draft_id}/ops",
                    json={"ops": ops, "contract_version": V, **extra})


def desktop(api, fake_storage, db, doc_id="arr-1"):
    plan = push(api, fake_storage, db)
    resp = create(api, plan["project_id"], seeded_doc(doc_id, ["sc_a", "sc_b"]))
    assert resp.status_code == 201, resp.text
    return plan, resp.json()


def rename(name):
    return {"op": "rename_arrangement", "arrangementId": "arr-1", "name": name}


# ---------------------------------------------------------------------------
# Contract version + first sync
# ---------------------------------------------------------------------------

def test_contract_version_endpoint(api):
    body = api.get("/v1/arranger/contract").json()
    assert body == {"contract_version": V, "schema": "sas-arrangement/1"}


def test_first_sync_creates_a_desktop_lineage(api, fake_storage, db):
    plan, body = desktop(api, fake_storage, db)
    assert body["doc_id"] == "arr-1"
    assert body["head_draft_id"] == body["draft_id"]
    assert body["contract_version"] == V
    assert body["bundle_id"] == plan["bundle_id"]
    assert body["preview_status"] == "pending"

    arrangement = db.get(Arrangement, uuid.UUID(body["arrangement_id"]))
    assert arrangement.origin == "desktop" and arrangement.doc_id == "arr-1"
    assert str(arrangement.head_draft_id) == body["draft_id"]
    draft = db.get(Draft, uuid.UUID(body["draft_id"]))
    assert draft.origin == "desktop" and draft.status == "ready"
    assert draft.parent_draft_id is None and draft.ops is None
    assert draft.doc["id"] == "arr-1" and draft.doc_hash == body["doc_hash"]
    assert draft.contract_version == V and not draft.is_proposal
    # The lowered contract is a renderable arrangement/0 over the bundle's stems.
    contract = draft.contract
    assert contract["contract_version"] == "arrangement/0"
    assert [b["block_id"] for b in contract["blocks"]] == ["arr-1:i1", "arr-1:i2"]
    assert set(contract["stem_refs"]) == {"t_kick_a", "t_bass_a", "t_pads_a", "t_kick_b", "t_lead_b"}
    assert contract["stem_refs"]["t_kick_a"]["content_hash"] == fake_sha("sc_a/kick_a")
    assert contract["stem_refs"]["t_kick_a"]["time_signature"] == "4/4"
    assert contract["project_bpm"] == 120.0 and contract["sample_rate"] == 48000
    # No server render is queued at birth: previews are throttled (worker).
    assert db.query(RenderJob).filter(RenderJob.draft_id == draft.id).count() == 0


def test_first_sync_twice_is_a_conflict_not_a_second_lineage(api, fake_storage, db):
    plan, body = desktop(api, fake_storage, db)
    again = create(api, plan["project_id"], seeded_doc("arr-1", ["sc_a"]))
    assert again.status_code == 409
    detail = again.json()["detail"]
    assert detail["error"] == "arrangement_exists"
    assert detail["head_draft_id"] == body["head_draft_id"]


def test_first_sync_refuses_a_contract_version_mismatch(api, fake_storage, db):
    plan = push(api, fake_storage, db)
    resp = api.post(f"/v1/arranger/projects/{plan['project_id']}/arrangements",
                    json={"doc": seeded_doc("arr-1", ["sc_a"]), "contract_version": "0.0.1"})
    assert resp.status_code == 409
    assert resp.json()["detail"] == {
        "error": "update_required", "message": resp.json()["detail"]["message"],
        "server_contract_version": V, "client_contract_version": "0.0.1",
    }
    assert db.query(Arrangement).filter(Arrangement.origin == "desktop").count() == 0


def test_first_sync_needs_a_sealed_bundle(api, db):
    plan = api.post("/v1/arranger/bundles",
                    json={"document_id": "doc-123", "title": "T", "manifest": make_manifest()}).json()
    resp = create(api, plan["project_id"], seeded_doc("arr-1", ["sc_a"]))
    assert resp.status_code == 409
    assert resp.json()["detail"]["error"] == "no_sealed_bundle"


def test_first_sync_rejects_an_invalid_doc(api, fake_storage, db):
    plan = push(api, fake_storage, db)
    doc = seeded_doc("arr-1", ["sc_a"])
    doc["instances"]["arr-1:i1"]["variantId"] = "nope"
    resp = create(api, plan["project_id"], doc)
    assert resp.status_code == 422
    assert resp.json()["detail"]["error"] == "invalid_doc"
    assert resp.json()["detail"]["problems"] == ["instance arr-1:i1: unknown variant"]


def test_first_sync_refuses_audible_layers_without_stems(api, fake_storage, db):
    plan = push(api, fake_storage, db)
    doc = seeded_doc("arr-1", ["sc_a"])
    doc["variants"]["arr-1:v1"]["layers"] = {
        "t_new_synth": {"play": "on"},        # not in the pushed bundle → no stem
        "t_deleted_track": {"play": "off"},   # inert leftover: fine
    }
    resp = create(api, plan["project_id"], doc)
    assert resp.status_code == 422
    assert resp.json()["detail"]["error"] == "stems_missing"
    assert resp.json()["detail"]["track_ids"] == ["t_new_synth"]


def test_first_sync_against_a_named_bundle(api, fake_storage, db):
    plan = push(api, fake_storage, db)
    other = api.post("/v1/arranger/bundles", json={
        "document_id": "doc-other", "title": "O", "manifest": make_manifest()}).json()
    resp = create(api, plan["project_id"], seeded_doc("arr-1", ["sc_a"]),
                  bundle_id=other["bundle_id"])
    assert resp.status_code == 404
    assert resp.json()["detail"]["error"] == "bundle_not_found"


# ---------------------------------------------------------------------------
# Compare-and-swap ops
# ---------------------------------------------------------------------------

def test_ops_on_the_head_create_a_child_and_move_the_head(api, fake_storage, db):
    _plan, first = desktop(api, fake_storage, db)
    ops = [{"op": "move_instance", "instanceId": "arr-1:i2", "orderKey": "Zz"},
           {"op": "set_layer_play", "variantId": "arr-1:v1", "trackId": "t_pads_a", "play": "off"}]
    resp = post_ops(api, first["draft_id"], ops)
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["changed"] is True
    assert body["parent_draft_id"] == first["draft_id"]
    assert body["head_draft_id"] == body["draft_id"] != first["draft_id"]
    assert body["applied"] == ops and body["dropped"] == []
    assert body["doc_hash"] != first["doc_hash"]

    child = db.get(Draft, uuid.UUID(body["draft_id"]))
    assert child.ops == ops and child.origin == "desktop" and child.status == "ready"
    assert child.preview_status == "pending"
    assert child.doc["instances"]["arr-1:i2"]["orderKey"] == "Zz"
    lanes = {b["block_id"]: [l["stem_ref"] for l in b["lanes"]] for b in child.contract["blocks"]}
    assert "t_pads_a" not in lanes["arr-1:i1"]
    arrangement = db.get(Arrangement, child.arrangement_id)
    assert arrangement.head_draft_id == child.id
    # The parent is immutable history.
    parent = db.get(Draft, uuid.UUID(first["draft_id"]))
    assert parent.doc["instances"]["arr-1:i2"]["orderKey"] == "a1"


def test_a_stale_push_gets_409_and_the_ops_since(api, fake_storage, db):
    _plan, first = desktop(api, fake_storage, db)
    phone = post_ops(api, first["draft_id"], [rename("Phone mix")]).json()
    resp = post_ops(api, first["draft_id"], [rename("Desktop mix")])
    assert resp.status_code == 409
    detail = resp.json()["detail"]
    assert detail["error"] == "stale_head"
    assert detail["head_draft_id"] == phone["draft_id"]
    assert detail["ops_since"] == [rename("Phone mix")]
    assert detail["diverged"] is False
    # Nothing landed: the head is the phone's.
    arrangement = db.get(Arrangement, uuid.UUID(_plan_arrangement(db, phone)))
    assert str(arrangement.head_draft_id) == phone["draft_id"]
    assert db.query(Draft).filter(Draft.arrangement_id == arrangement.id).count() == 2


def _plan_arrangement(db, body):
    return str(db.get(Draft, uuid.UUID(body["draft_id"])).arrangement_id)


def test_rebased_push_lands(api, fake_storage, db):
    _plan, first = desktop(api, fake_storage, db)
    phone = post_ops(api, first["draft_id"], [rename("Phone mix")]).json()
    post_ops(api, first["draft_id"], [rename("Desktop mix")])  # 409
    retry = post_ops(api, phone["draft_id"], [rename("Desktop mix")])
    assert retry.status_code == 200
    assert retry.json()["parent_draft_id"] == phone["draft_id"]


def test_ops_version_mismatch_is_update_required(api, fake_storage, db):
    _plan, first = desktop(api, fake_storage, db)
    resp = api.post(f"/v1/arranger/drafts/{first['draft_id']}/ops",
                    json={"ops": [rename("x")], "contract_version": "9.9.9"})
    assert resp.status_code == 409
    assert resp.json()["detail"]["error"] == "update_required"
    assert db.query(Draft).count() == 2  # the auto cloud draft + the desktop root


def test_ops_that_all_drop_change_nothing(api, fake_storage, db):
    _plan, first = desktop(api, fake_storage, db)
    resp = post_ops(api, first["draft_id"], [{"op": "move_instance", "instanceId": "ghost", "orderKey": "b"}])
    assert resp.status_code == 200
    body = resp.json()
    assert body["changed"] is False
    assert body["draft_id"] == body["head_draft_id"] == first["draft_id"]
    assert body["dropped"] == [{"index": 0, "op": {"op": "move_instance", "instanceId": "ghost",
                                                  "orderKey": "b"}, "reason": "unknown_instance"}]


def test_ops_on_a_cloud_draft_are_refused(api, fake_storage, db):
    push(api, fake_storage, db)
    cloud = db.query(Draft).filter(Draft.origin == "cloud").first()
    resp = post_ops(api, cloud.id, [rename("x")])
    assert resp.status_code == 409
    assert resp.json()["detail"]["error"] == "no_doc"


def test_stems_before_ops(api, fake_storage, db):
    _plan, first = desktop(api, fake_storage, db)
    resp = post_ops(api, first["draft_id"], [
        {"op": "set_layer_play", "variantId": "arr-1:v1", "trackId": "t_not_pushed", "play": "on"}])
    assert resp.status_code == 422
    assert resp.json()["detail"] == {"error": "stems_missing", "track_ids": ["t_not_pushed"],
                                     "message": resp.json()["detail"]["message"]}
    # Clearing a layer the cloud never saw is inert, never refused.
    ok = post_ops(api, first["draft_id"], [
        {"op": "set_layer_play", "variantId": "arr-1:v1", "trackId": "t_not_pushed", "play": None}])
    assert ok.status_code == 200


def test_new_stems_arrive_with_a_newer_bundle(api, fake_storage, db):
    plan, first = desktop(api, fake_storage, db)
    manifest = make_manifest()
    sha = fake_sha("sc_a/synth_a")
    manifest["files"].append({"sha256": sha, "size_bytes": 1_000_000,
                              "logical_path": "stems/sc_a/synth_a.wav", "kind": "stem"})
    manifest["scenes"][0]["stems"].append({
        "content_hash": sha, "track_id": "t_synth_a", "name": "synth_a", "role": "lead",
        "family": "harmonic", "volume": 0.8, "pan": 0.25, "lufs_i": -18.0,
        "recipe_hash": "recipe:sc_a:synth_a"})
    newer = push(api, fake_storage, db, manifest=manifest)
    op = {"op": "set_layer_play", "variantId": "arr-1:v2", "trackId": "t_synth_a", "play": "on"}
    assert post_ops(api, first["draft_id"], [op]).status_code == 422  # old catalog
    resp = post_ops(api, first["draft_id"], [op], bundle_id=newer["bundle_id"])
    assert resp.status_code == 200, resp.text
    child = db.get(Draft, uuid.UUID(resp.json()["draft_id"]))
    assert str(child.bundle_id) == newer["bundle_id"]
    assert child.contract["stem_refs"]["t_synth_a"]["content_hash"] == sha
    assert child.contract["mix"]["stem_pan"] == {"t_synth_a": 0.25}


def test_lifecycle_ops_are_refused_on_the_ops_endpoint(api, fake_storage, db):
    _plan, first = desktop(api, fake_storage, db)
    for op in ({"op": "delete_arrangement", "arrangementId": "arr-1"},
               {"op": "create_arrangement", "arrangementId": "x", "projectId": "p", "name": "n"}):
        resp = post_ops(api, first["draft_id"], [op])
        assert resp.status_code == 422
        assert resp.json()["detail"]["error"] == "invalid_ops"


def test_rename_follows_to_the_arrangement_title(api, fake_storage, db):
    _plan, first = desktop(api, fake_storage, db)
    body = post_ops(api, first["draft_id"], [rename("Radio edit")]).json()
    child = db.get(Draft, uuid.UUID(body["draft_id"]))
    assert db.get(Arrangement, child.arrangement_id).title == "Radio edit"


# ---------------------------------------------------------------------------
# ops-since, head, doc
# ---------------------------------------------------------------------------

def test_ops_since_walks_the_lineage_in_order(api, fake_storage, db):
    _plan, root = desktop(api, fake_storage, db)
    d1 = post_ops(api, root["draft_id"], [rename("one")]).json()
    d2 = post_ops(api, d1["draft_id"], [rename("two"), rename("three")]).json()
    body = api.get(f"/v1/arranger/drafts/{d2['draft_id']}/ops-since/{root['draft_id']}").json()
    assert body["ops"] == [rename("one"), rename("two"), rename("three")]
    assert [b["draft_id"] for b in body["batches"]] == [d1["draft_id"], d2["draft_id"]]
    assert api.get(f"/v1/arranger/drafts/{d2['draft_id']}/ops-since/{d2['draft_id']}").json()["ops"] == []
    bad = api.get(f"/v1/arranger/drafts/{root['draft_id']}/ops-since/{d2['draft_id']}")
    assert bad.status_code == 400
    assert bad.json()["detail"]["error"] == "not_ancestor"


def test_head_poll_lists_every_arrangement_under_one_etag(api, fake_storage, db):
    plan, root = desktop(api, fake_storage, db)
    resp = api.get(f"/v1/arranger/projects/{plan['project_id']}/head")
    assert resp.status_code == 200
    etag = resp.headers["etag"]
    body = resp.json()
    assert body["contract_version"] == V
    by_origin = {a["origin"]: a for a in body["arrangements"]}
    assert by_origin["desktop"]["head_draft_id"] == root["draft_id"]
    assert by_origin["desktop"]["doc_hash"] == root["doc_hash"]
    assert by_origin["desktop"]["doc_id"] == "arr-1"
    assert by_origin["cloud"]["doc_hash"] is None  # the auto-draft's lineage
    # Unchanged → 304, no body.
    same = api.get(f"/v1/arranger/projects/{plan['project_id']}/head",
                   headers={"If-None-Match": etag})
    assert same.status_code == 304 and same.content == b""
    post_ops(api, root["draft_id"], [rename("moved")])
    moved = api.get(f"/v1/arranger/projects/{plan['project_id']}/head",
                    headers={"If-None-Match": etag})
    assert moved.status_code == 200 and moved.headers["etag"] != etag


def test_doc_of_a_desktop_draft_is_the_stored_doc(api, fake_storage, db):
    _plan, root = desktop(api, fake_storage, db)
    body = api.get(f"/v1/arranger/drafts/{root['draft_id']}/doc").json()
    assert body["source"] == "stored"
    assert body["doc"]["id"] == "arr-1" and body["doc_hash"] == root["doc_hash"]


def test_doc_of_a_cloud_draft_is_an_import_never_stored(api, fake_storage, db):
    push(api, fake_storage, db)
    cloud = db.query(Draft).filter(Draft.origin == "cloud").first()
    refused = api.get(f"/v1/arranger/drafts/{cloud.id}/doc")
    assert refused.status_code == 409
    assert refused.json()["detail"]["error"] == "not_convertible"
    contract = copy.deepcopy(cloud.contract)
    contract.setdefault("plan", {})["matrix"] = {"sections": [], "grid": {}}
    cloud.contract = contract
    db.commit()
    body = api.get(f"/v1/arranger/drafts/{cloud.id}/doc").json()
    assert body["source"] == "converted" and body["notes"] == ["fake conversion"]
    assert body["doc"]["schema"] == "sas-arrangement/1"
    assert db.get(Draft, cloud.id).doc is None


# ---------------------------------------------------------------------------
# Tenancy
# ---------------------------------------------------------------------------

def test_another_user_sees_nothing(api, fake_storage, db):
    plan, root = desktop(api, fake_storage, db)
    _as(USER_B)
    draft = root["draft_id"]
    assert post_ops(api, draft, [rename("x")]).status_code == 404
    assert api.get(f"/v1/arranger/drafts/{draft}/ops-since/{draft}").status_code == 404
    assert api.get(f"/v1/arranger/drafts/{draft}/doc").status_code == 404
    assert api.get(f"/v1/arranger/projects/{plan['project_id']}/head").status_code == 404
    assert create(api, plan["project_id"], seeded_doc("arr-9", ["sc_a"])).status_code == 404
    assert api.post(f"/v1/arranger/drafts/{draft}/master",
                    json={"size_bytes": 10, "format": "wav"}).status_code == 404


# ---------------------------------------------------------------------------
# Desktop master
# ---------------------------------------------------------------------------

def _master(api, draft_id, **over):
    body = {"sha256": "ab" * 32, "size_bytes": 4_000_000, "format": "wav",
            "lufs_i": -14.1, "true_peak": -1.02, "lra": 6.3, "duration_seconds": 42.0}
    body.update(over)
    return body


def test_desktop_master_upload_and_the_web_prefers_it(api, fake_storage, db):
    _plan, root = desktop(api, fake_storage, db)
    draft_id = root["draft_id"]
    presign = api.post(f"/v1/arranger/drafts/{draft_id}/master",
                       json={"size_bytes": 4_000_000, "format": "wav"})
    assert presign.status_code == 200
    key = presign.json()["key"]
    assert key.endswith(f"/drafts/{draft_id}/desktop-master.wav")
    assert presign.json()["upload_url"].startswith("https://fake-tigris.test/")

    early = api.post(f"/v1/arranger/drafts/{draft_id}/master/finalize", json=_master(api, draft_id))
    assert early.status_code == 409
    assert early.json()["detail"]["error"] == "master_not_uploaded"

    fake_storage.objects[key] = 4_000_000
    done = api.post(f"/v1/arranger/drafts/{draft_id}/master/finalize", json=_master(api, draft_id))
    assert done.status_code == 200, done.text
    assert done.json()["master_source"] == "desktop"
    draft = db.get(Draft, uuid.UUID(draft_id))
    assert draft.master_key == key and draft.master_wav_hash == "ab" * 32
    assert draft.master_report == {"sha256": "ab" * 32, "size_bytes": 4_000_000, "format": "wav",
                                   "lufs_i": -14.1, "true_peak": -1.02, "lra": 6.3,
                                   "duration_seconds": 42.0}
    assert draft.lufs == -14.1 and draft.duration_seconds == 42.0
    assert draft.preview_status == "skipped"  # a real mix beats a preview
    user = db.query(User).filter(User.clerk_user_id == USER_A["sub"]).first()
    used_before = 5 * 1_000_000  # the pushed bundle's five stems
    assert db.get(UserArrangerStorage, user.id).bytes_used == used_before + 4_000_000
    # A re-upload of the same draft's master only charges the difference.
    fake_storage.objects[key] = 3_000_000
    api.post(f"/v1/arranger/drafts/{draft_id}/master/finalize",
             json=_master(api, draft_id, size_bytes=3_000_000))
    db.expire_all()
    assert db.get(UserArrangerStorage, user.id).bytes_used == used_before + 3_000_000
    fake_storage.objects[key] = 4_000_000
    api.post(f"/v1/arranger/drafts/{draft_id}/master/finalize", json=_master(api, draft_id))
    db.expire_all()
    draft = db.get(Draft, uuid.UUID(draft_id))

    view = api.get(f"/v1/arranger/drafts/{draft_id}").json()
    assert view["origin"] == "desktop" and view["playback"] == "desktop_master"
    assert view["audio_url"].startswith(f"https://fake-tigris.test/{key}")
    assert view["master_source"] == "desktop" and view["master_report"]["lra"] == 6.3


def test_master_size_mismatch_and_bad_numbers_are_refused(api, fake_storage, db):
    _plan, root = desktop(api, fake_storage, db)
    draft_id = root["draft_id"]
    key = api.post(f"/v1/arranger/drafts/{draft_id}/master",
                   json={"size_bytes": 100, "format": "flac"}).json()["key"]
    fake_storage.objects[key] = 99
    resp = api.post(f"/v1/arranger/drafts/{draft_id}/master/finalize",
                    json=_master(api, draft_id, size_bytes=100, format="flac"))
    assert resp.status_code == 409
    assert resp.json()["detail"]["error"] == "master_size_mismatch"
    for bad in ({"lufs_i": 5.0}, {"true_peak": 30.0}, {"lra": -1.0}, {"format": "exe"},
                {"sha256": "zz"}, {"size_bytes": 0}):
        assert api.post(f"/v1/arranger/drafts/{draft_id}/master/finalize",
                        json=_master(api, draft_id, **bad)).status_code == 422


def test_master_is_only_for_desktop_drafts(api, fake_storage, db):
    push(api, fake_storage, db)
    cloud = db.query(Draft).filter(Draft.origin == "cloud").first()
    resp = api.post(f"/v1/arranger/drafts/{cloud.id}/master", json={"size_bytes": 10, "format": "wav"})
    assert resp.status_code == 409
    assert resp.json()["detail"]["error"] == "not_desktop_draft"


def test_master_respects_the_storage_quota(api, fake_storage, db):
    _plan, root = desktop(api, fake_storage, db)
    draft_id = root["draft_id"]
    size = 2 * 1024 ** 3 - 1  # within the per-object cap, beyond the free tier's storage
    key = api.post(f"/v1/arranger/drafts/{draft_id}/master",
                   json={"size_bytes": size, "format": "wav"}).json()["key"]
    fake_storage.objects[key] = size
    resp = api.post(f"/v1/arranger/drafts/{draft_id}/master/finalize",
                    json=_master(api, draft_id, size_bytes=size))
    assert resp.status_code == 429
    assert resp.json()["detail"]["error"] == "arranger_storage_limit_exceeded"
    assert key not in fake_storage.objects  # the over-quota object is removed


# ---------------------------------------------------------------------------
# Untrusted input at the HTTP edge
# ---------------------------------------------------------------------------

def test_abusive_ops_bodies_are_refused(api, fake_storage, db):
    _plan, root = desktop(api, fake_storage, db)
    url = f"/v1/arranger/drafts/{root['draft_id']}/ops"
    too_many = [rename("x")] * 501
    assert api.post(url, json={"ops": too_many, "contract_version": V}).status_code == 422
    assert api.post(url, json={"ops": [], "contract_version": V}).status_code == 422
    nan = '{"ops":[{"op":"set_layer_gain","variantId":"arr-1:v1","trackId":"t_kick_a","gainDb":NaN}],' \
          '"contract_version":"%s"}' % V
    resp = api.post(url, content=nan, headers={"content-type": "application/json"})
    assert resp.status_code == 422
    huge = [{"op": "rename_arrangement", "arrangementId": "arr-1", "name": "x" * 300_000}]
    assert api.post(url, json={"ops": huge, "contract_version": V}).status_code == 422
    nested = {"op": "put_variant", "variant": {}}
    node = nested["variant"]
    for _ in range(40):
        node["x"] = {}
        node = node["x"]
    assert api.post(url, json={"ops": [nested], "contract_version": V}).status_code == 422
    # Nothing landed.
    assert db.query(Draft).filter(Draft.origin == "desktop").count() == 1


def test_contract_engine_outage_is_a_503_not_a_silent_apply(api, fake_storage, db, engine):
    _plan, root = desktop(api, fake_storage, db)
    from app.services.arranger.contract_bridge import ContractUnavailable

    def down(*_a, **_k):
        raise ContractUnavailable("node missing")

    engine.apply = down
    resp = post_ops(api, root["draft_id"], [rename("x")])
    assert resp.status_code == 503
    assert resp.json()["detail"]["error"] == "contract_engine_unavailable"


def test_the_swap_rechecks_the_head_under_the_lock(api, fake_storage, db, engine):
    """A concurrent push landing between the unlocked head check and the
    locked swap (while this request's engine runs) must still 409: the lock
    re-reads the row's CURRENT head, not the session's cached one."""
    from tests.conftest import TestingSessionLocal

    _plan, root = desktop(api, fake_storage, db)
    rival = post_ops(api, root["draft_id"], [rename("rival")]).json()
    arrangement_id = db.get(Draft, uuid.UUID(root["draft_id"])).arrangement_id
    # Rewind the head to the root so this request passes the unlocked check…
    arrangement = db.get(Arrangement, arrangement_id)
    arrangement.head_draft_id = uuid.UUID(root["draft_id"])
    db.commit()
    real_apply = engine.apply

    def racing_apply(*args, **kwargs):
        # …then the rival's push "lands" from another connection mid-request.
        other = TestingSessionLocal()
        try:
            other.get(Arrangement, arrangement_id).head_draft_id = uuid.UUID(rival["draft_id"])
            other.commit()
        finally:
            other.close()
        return real_apply(*args, **kwargs)

    engine.apply = racing_apply
    resp = post_ops(api, root["draft_id"], [rename("late")])
    assert resp.status_code == 409, resp.text
    assert resp.json()["detail"]["head_draft_id"] == rival["draft_id"]
    assert resp.json()["detail"]["ops_since"] == [rename("rival")]
    db.expire_all()
    assert str(db.get(Arrangement, arrangement_id).head_draft_id) == rival["draft_id"]


def test_an_over_quota_reupload_drops_the_overwritten_master(api, fake_storage, db):
    _plan, root = desktop(api, fake_storage, db)
    draft_id = root["draft_id"]
    key = api.post(f"/v1/arranger/drafts/{draft_id}/master",
                   json={"size_bytes": 1000, "format": "wav"}).json()["key"]
    fake_storage.objects[key] = 1000
    assert api.post(f"/v1/arranger/drafts/{draft_id}/master/finalize",
                    json=_master(api, draft_id, size_bytes=1000)).status_code == 200
    huge = 2 * 1024 ** 3 - 1
    fake_storage.objects[key] = huge  # the PUT replaced the object in place
    resp = api.post(f"/v1/arranger/drafts/{draft_id}/master/finalize",
                    json=_master(api, draft_id, size_bytes=huge))
    assert resp.status_code == 429
    db.expire_all()
    draft = db.get(Draft, uuid.UUID(draft_id))
    assert draft.master_source is None and draft.master_key is None and key not in fake_storage.objects
    user = db.query(User).filter(User.clerk_user_id == USER_A["sub"]).first()
    assert db.get(UserArrangerStorage, user.id).bytes_used == 5 * 1_000_000


def test_a_first_sync_that_loses_the_insert_race_is_a_409(api, fake_storage, db, engine):
    """Found on real Postgres (S-074): a concurrent first sync of the same doc
    trips UNIQUE(project_id, doc_id) at the INSERT (the flush), not at the
    commit — it must still be 409 arrangement_exists, never a 500."""
    from tests.conftest import TestingSessionLocal

    plan = push(api, fake_storage, db)
    project_id = uuid.UUID(plan["project_id"])
    real_lower = engine.lower

    def racing_lower(*args, **kwargs):
        other = TestingSessionLocal()  # the rival's first sync lands mid-request
        try:
            other.add(Arrangement(project_id=project_id, origin="desktop", doc_id="arr-1"))
            other.commit()
        finally:
            other.close()
        return real_lower(*args, **kwargs)

    engine.lower = racing_lower
    resp = create(api, plan["project_id"], seeded_doc("arr-1", ["sc_a"]))
    assert resp.status_code == 409, resp.text
    assert resp.json()["detail"]["error"] == "arrangement_exists"


# ---------------------------------------------------------------------------
# D-051: one arrangement per project — `relink` on first sync
# ---------------------------------------------------------------------------

def _desktop_lineages(db, project_id):
    return (db.query(Arrangement)
            .filter(Arrangement.project_id == uuid.UUID(project_id), Arrangement.origin == "desktop")
            .all())


def test_relink_moves_the_projects_lineage_to_the_new_doc(api, fake_storage, db):
    plan, first = desktop(api, fake_storage, db)
    child = post_ops(api, first["draft_id"], [rename("Before")]).json()
    new_doc = seeded_doc("arr-2", ["sc_b"])
    resp = create(api, plan["project_id"], new_doc, relink=True)
    assert resp.status_code == 201, resp.text
    body = resp.json()
    assert body["relinked"] is True
    assert body["arrangement_id"] == first["arrangement_id"]  # same lineage: share links keep working
    assert body["previous_doc_id"] == "arr-1" and body["previous_head_draft_id"] == child["draft_id"]
    assert body["doc_id"] == "arr-2" and body["head_draft_id"] == body["draft_id"]

    db.expire_all()
    [lineage] = _desktop_lineages(db, plan["project_id"])
    assert lineage.doc_id == "arr-2" and str(lineage.head_draft_id) == body["draft_id"]
    root = db.get(Draft, uuid.UUID(body["draft_id"]))
    assert root.parent_draft_id is None and root.ops is None and root.doc["id"] == "arr-2"
    assert db.query(Draft).filter(Draft.arrangement_id == lineage.id).count() == 3  # history kept
    head = api.get(f"/v1/arranger/projects/{plan['project_id']}/head").json()
    assert [a["head_draft_id"] for a in head["arrangements"] if a["origin"] == "desktop"] == [body["draft_id"]]


def test_a_push_on_the_displaced_head_is_diverged(api, fake_storage, db):
    plan, first = desktop(api, fake_storage, db)
    create(api, plan["project_id"], seeded_doc("arr-2", ["sc_a"]), relink=True)
    resp = post_ops(api, first["draft_id"], [rename("late")])
    assert resp.status_code == 409
    detail = resp.json()["detail"]
    assert detail["error"] == "stale_head" and detail["diverged"] is True and detail["ops_since"] is None


def test_without_relink_a_second_doc_is_a_second_lineage(api, fake_storage, db):
    plan, first = desktop(api, fake_storage, db)
    resp = create(api, plan["project_id"], seeded_doc("arr-2", ["sc_a"]))
    assert resp.status_code == 201 and resp.json()["relinked"] is False
    assert resp.json()["arrangement_id"] != first["arrangement_id"]
    assert len(_desktop_lineages(db, plan["project_id"])) == 2


def test_relink_with_nothing_to_relink_is_a_first_sync(api, fake_storage, db):
    plan = push(api, fake_storage, db)
    resp = create(api, plan["project_id"], seeded_doc("arr-1", ["sc_a"]), relink=True)
    assert resp.status_code == 201
    body = resp.json()
    assert body["relinked"] is False and "previous_doc_id" not in body
    assert len(_desktop_lineages(db, plan["project_id"])) == 1


def test_relink_of_the_same_doc_is_still_arrangement_exists(api, fake_storage, db):
    plan, first = desktop(api, fake_storage, db)
    resp = create(api, plan["project_id"], seeded_doc("arr-1", ["sc_a"]), relink=True)
    assert resp.status_code == 409 and resp.json()["detail"]["error"] == "arrangement_exists"


def test_relink_never_touches_a_cloud_lineage(api, fake_storage, db):
    plan = push(api, fake_storage, db)
    cloud = Arrangement(project_id=uuid.UUID(plan["project_id"]), origin="cloud", title="AI draft")
    db.add(cloud)
    db.commit()
    resp = create(api, plan["project_id"], seeded_doc("arr-1", ["sc_a"]), relink=True)
    assert resp.status_code == 201 and resp.json()["relinked"] is False
    db.refresh(cloud)
    assert cloud.origin == "cloud" and cloud.doc_id is None and cloud.head_draft_id is None


def test_relink_reads_the_lineage_under_the_lock(api, fake_storage, db, engine):
    """A push landing while the relink's engine runs: the relink reports (and
    replaces) the CURRENT head, not the one it saw before the lock."""
    from tests.conftest import TestingSessionLocal

    plan, first = desktop(api, fake_storage, db)
    rival = post_ops(api, first["draft_id"], [rename("rival")]).json()
    arrangement_id = uuid.UUID(first["arrangement_id"])
    arrangement = db.get(Arrangement, arrangement_id)
    arrangement.head_draft_id = uuid.UUID(first["draft_id"])
    db.commit()
    real_lower = engine.lower

    def racing_lower(*args, **kwargs):
        other = TestingSessionLocal()
        try:
            other.get(Arrangement, arrangement_id).head_draft_id = uuid.UUID(rival["draft_id"])
            other.commit()
        finally:
            other.close()
        return real_lower(*args, **kwargs)

    engine.lower = racing_lower
    resp = create(api, plan["project_id"], seeded_doc("arr-2", ["sc_a"]), relink=True)
    assert resp.status_code == 201, resp.text
    assert resp.json()["previous_head_draft_id"] == rival["draft_id"]


# ---------------------------------------------------------------------------
# S-203: relink with an expected head (compare-and-swap)
# ---------------------------------------------------------------------------

def test_relink_with_the_current_head_lands(api, fake_storage, db):
    plan, first = desktop(api, fake_storage, db)
    resp = create(api, plan["project_id"], seeded_doc("arr-2", ["sc_b"]), relink=True,
                  expected_head=first["draft_id"])
    assert resp.status_code == 201, resp.text
    assert resp.json()["relinked"] is True and resp.json()["previous_head_draft_id"] == first["draft_id"]


def test_relink_behind_a_newer_head_is_stale_with_the_ops_since(api, fake_storage, db):
    """A phone edit landed between the desktop's adopt and its relink: the
    relink must not displace it — 409 stale_head with exactly what it missed,
    and nothing changes."""
    plan, first = desktop(api, fake_storage, db)
    phone = post_ops(api, first["draft_id"], [rename("Phone mix")]).json()
    resp = create(api, plan["project_id"], seeded_doc("arr-2", ["sc_b"]), relink=True,
                  expected_head=first["draft_id"])
    assert resp.status_code == 409
    detail = resp.json()["detail"]
    assert detail["error"] == "stale_head" and detail["head_draft_id"] == phone["draft_id"]
    assert detail["ops_since"] == [rename("Phone mix")] and detail["diverged"] is False
    db.expire_all()
    [lineage] = _desktop_lineages(db, plan["project_id"])
    assert lineage.doc_id == "arr-1" and str(lineage.head_draft_id) == phone["draft_id"]
    assert db.query(Draft).filter(Draft.arrangement_id == lineage.id).count() == 2


def test_relink_with_a_foreign_expected_head_is_diverged(api, fake_storage, db):
    plan, first = desktop(api, fake_storage, db)
    resp = create(api, plan["project_id"], seeded_doc("arr-2", ["sc_b"]), relink=True,
                  expected_head=str(uuid.uuid4()))
    assert resp.status_code == 409
    detail = resp.json()["detail"]
    assert detail["error"] == "stale_head" and detail["diverged"] is True and detail["ops_since"] is None
    assert detail["head_draft_id"] == first["draft_id"]


def test_relink_checks_the_expected_head_under_the_lock(api, fake_storage, db, engine):
    """A push landing while the relink's engine runs (after any unlocked read)
    still makes an expected-head relink stale: the check reads the locked row."""
    from tests.conftest import TestingSessionLocal

    plan, first = desktop(api, fake_storage, db)
    rival = post_ops(api, first["draft_id"], [rename("rival")]).json()
    arrangement_id = uuid.UUID(first["arrangement_id"])
    arrangement = db.get(Arrangement, arrangement_id)
    arrangement.head_draft_id = uuid.UUID(first["draft_id"])  # rewind: the rival "hasn't landed" yet
    db.commit()
    real_lower = engine.lower

    def racing_lower(*args, **kwargs):
        other = TestingSessionLocal()
        try:
            other.get(Arrangement, arrangement_id).head_draft_id = uuid.UUID(rival["draft_id"])
            other.commit()
        finally:
            other.close()
        return real_lower(*args, **kwargs)

    engine.lower = racing_lower
    resp = create(api, plan["project_id"], seeded_doc("arr-2", ["sc_a"]), relink=True,
                  expected_head=first["draft_id"])
    assert resp.status_code == 409 and resp.json()["detail"]["head_draft_id"] == rival["draft_id"]
    assert resp.json()["detail"]["ops_since"] == [rename("rival")]


def test_an_expected_head_must_be_a_uuid(api, fake_storage, db):
    plan, _first = desktop(api, fake_storage, db)
    resp = create(api, plan["project_id"], seeded_doc("arr-2", ["sc_a"]), relink=True, expected_head="nope")
    assert resp.status_code == 422
