"""S-064 regression: the cloud flows (generate, refresh, remix, edit, restyle,
duel apply) behave exactly as before on CLOUD lineages — plus the one new
bookkeeping fact, the arrangement head, which follows the newest draft just
as "the newest draft" always meant. On a DESKTOP lineage every cloud-AI
result is a PROPOSAL: a branch off the head that never moves it (plan §5.2
rule 5), and a desktop draft is never re-lowered by the cloud (no refresh).
"""
import copy
import uuid

import pytest

from app.models.arranger import Arrangement, Draft
from app.routes import arranger as arranger_routes
from app.services.arranger import generator_bridge
from tests.fake_contract import seeded_doc
from tests.test_arranger_sync_api import (  # noqa: F401 — fixtures
    V, api, create, engine, fake_storage, post_ops, push,
)

CLOUD_DRAFT_KEYS = {
    "draft_id", "arrangement_id", "bundle_id", "from_latest_bundle", "status", "seed",
    "contract_hash", "generator_version", "renderer_version", "created_at", "rendered_at",
    "duration_seconds", "lufs", "error",
}


@pytest.fixture(autouse=True)
def no_brain(monkeypatch):
    """The Python fallbacks, deterministic and node-free."""
    monkeypatch.setattr(generator_bridge, "run_brain_raw", lambda payload, errors=None: None)


def _ready(db, draft_id, matrix=False):
    draft = db.get(Draft, uuid.UUID(str(draft_id)))
    draft.status = "ready"
    if matrix:
        contract = copy.deepcopy(draft.contract)
        contract.setdefault("plan", {})["matrix"] = {"sections": [], "grid": {"L01": "1111"}}
        draft.contract = contract
    db.commit()
    return draft


def _head(db, draft_id):
    draft = db.get(Draft, uuid.UUID(str(draft_id)))
    db.refresh(db.get(Arrangement, draft.arrangement_id))
    return db.get(Arrangement, draft.arrangement_id).head_draft_id


def _cloud_draft(db):
    return db.query(Draft).filter(Draft.origin == "cloud").order_by(Draft.created_at).first()


# ---------------------------------------------------------------------------
# Cloud lineages: unchanged, head = newest
# ---------------------------------------------------------------------------

def test_cloud_generate_and_every_child_flow_move_the_head(api, fake_storage, db, monkeypatch):
    plan = push(api, fake_storage, db)
    auto = _cloud_draft(db)
    assert _head(db, auto.id) == auto.id and auto.origin == "cloud" and not auto.is_proposal

    again = api.post(f"/v1/arranger/projects/{plan['project_id']}/drafts",
                     json={"arrangement_id": str(auto.arrangement_id)}).json()
    assert _head(db, auto.id) == uuid.UUID(again["draft_id"])

    parent = _ready(db, again["draft_id"], matrix=True)
    remix = api.post(f"/v1/arranger/drafts/{parent.id}/remix").json()
    assert _head(db, parent.id) == uuid.UUID(remix["draft_id"])

    parent = _ready(db, remix["draft_id"], matrix=True)
    edit = api.post(f"/v1/arranger/drafts/{parent.id}/edit", json={"instruction": "pads later"}).json()
    assert _head(db, parent.id) == uuid.UUID(edit["draft_id"])

    parent = _ready(db, edit["draft_id"], matrix=True)
    restyle = api.post(f"/v1/arranger/drafts/{parent.id}/restyle", json={"style": "darker"}).json()
    assert _head(db, parent.id) == uuid.UUID(restyle["draft_id"])

    parent = _ready(db, restyle["draft_id"])
    monkeypatch.setattr(arranger_routes, "_standing_winners", lambda _db, d: [
        {"block_id": d.contract["blocks"][0]["block_id"], "duel_id": "x", "round": 1,
         "recipe": {"section": d.contract["blocks"][0]}}])
    duel = api.post(f"/v1/arranger/drafts/{parent.id}/duels/apply")
    assert duel.status_code == 202, duel.text
    assert _head(db, parent.id) == uuid.UUID(duel.json()["draft_id"])

    parent = _ready(db, duel.json()["draft_id"])
    push(api, fake_storage, db, manifest=_bumped_manifest())
    refresh = api.post(f"/v1/arranger/drafts/{parent.id}/refresh")
    assert refresh.status_code == 202, refresh.text
    assert _head(db, parent.id) == uuid.UUID(refresh.json()["draft_id"])

    cloud = db.query(Draft).filter(Draft.arrangement_id == auto.arrangement_id).all()
    assert all(d.origin == "cloud" and not d.is_proposal and d.doc is None
               and d.preview_status is None for d in cloud)


def _bumped_manifest():
    from tests.arranger_fixtures import make_manifest
    manifest = make_manifest()
    manifest["project"]["bpm"] = 121.0  # a different bundle hash, same stems
    return manifest


def test_cloud_draft_view_keeps_its_exact_shape(api, fake_storage, db):
    push(api, fake_storage, db)
    auto = _cloud_draft(db)
    assert set(api.get(f"/v1/arranger/drafts/{auto.id}").json()) == CLOUD_DRAFT_KEYS


def test_auto_draft_on_seal_is_unchanged_for_cloud_only_projects(api, fake_storage, db):
    push(api, fake_storage, db)
    assert db.query(Draft).count() == 1
    push(api, fake_storage, db, manifest=_bumped_manifest())
    assert db.query(Draft).count() == 2  # the refresh carry-forward


# ---------------------------------------------------------------------------
# Desktop lineages: cloud AI results are proposals
# ---------------------------------------------------------------------------

def _desktop_head(api, fake_storage, db):
    plan = push(api, fake_storage, db)
    body = create(api, plan["project_id"], seeded_doc("arr-1", ["sc_a", "sc_b"])).json()
    return plan, body


def test_remix_of_a_desktop_head_is_a_proposal(api, fake_storage, db):
    _plan, root = _desktop_head(api, fake_storage, db)
    resp = api.post(f"/v1/arranger/drafts/{root['draft_id']}/remix")
    assert resp.status_code == 202, resp.text
    child = db.get(Draft, uuid.UUID(resp.json()["draft_id"]))
    assert child.is_proposal and child.proposal_source == "remix" and child.origin == "cloud"
    assert str(child.parent_draft_id) == root["draft_id"]
    assert _head(db, root["draft_id"]) == uuid.UUID(root["draft_id"])
    # The desktop keeps pushing on its head; the proposal doesn't block it.
    assert post_ops(api, root["draft_id"], [
        {"op": "rename_arrangement", "arrangementId": "arr-1", "name": "x"}]).status_code == 200


def test_generate_into_a_desktop_lineage_is_a_proposal(api, fake_storage, db):
    plan, root = _desktop_head(api, fake_storage, db)
    arrangement_id = str(db.get(Draft, uuid.UUID(root["draft_id"])).arrangement_id)
    resp = api.post(f"/v1/arranger/projects/{plan['project_id']}/drafts",
                    json={"arrangement_id": arrangement_id}).json()
    child = db.get(Draft, uuid.UUID(resp["draft_id"]))
    assert child.is_proposal and child.proposal_source == "generate"
    assert _head(db, root["draft_id"]) == uuid.UUID(root["draft_id"])


def test_duel_apply_on_a_desktop_draft_is_a_proposal(api, fake_storage, db, monkeypatch):
    _plan, root = _desktop_head(api, fake_storage, db)
    monkeypatch.setattr(arranger_routes, "_standing_winners", lambda _db, d: [
        {"block_id": d.contract["blocks"][0]["block_id"], "duel_id": "x", "round": 1,
         "recipe": {"section": d.contract["blocks"][0]}}])
    resp = api.post(f"/v1/arranger/drafts/{root['draft_id']}/duels/apply")
    assert resp.status_code == 202, resp.text
    child = db.get(Draft, uuid.UUID(resp.json()["draft_id"]))
    assert child.is_proposal and child.proposal_source == "duel"
    assert _head(db, root["draft_id"]) == uuid.UUID(root["draft_id"])


def test_edit_and_restyle_still_need_a_matrix(api, fake_storage, db):
    _plan, root = _desktop_head(api, fake_storage, db)
    for path, body in (("edit", {"instruction": "pads later"}), ("restyle", {"style": "dark"})):
        resp = api.post(f"/v1/arranger/drafts/{root['draft_id']}/{path}", json=body)
        assert resp.status_code == 409
        assert resp.json()["detail"]["error"] == "not_editable"


def test_the_cloud_never_refreshes_a_desktop_draft(api, fake_storage, db):
    _plan, root = _desktop_head(api, fake_storage, db)
    push(api, fake_storage, db, manifest=_bumped_manifest())
    resp = api.post(f"/v1/arranger/drafts/{root['draft_id']}/refresh")
    assert resp.status_code == 409
    assert resp.json()["detail"]["error"] == "desktop_draft"


def test_a_proposal_can_be_refreshed_into_another_proposal(api, fake_storage, db):
    _plan, root = _desktop_head(api, fake_storage, db)
    remix = api.post(f"/v1/arranger/drafts/{root['draft_id']}/remix").json()
    _ready(db, remix["draft_id"])
    push(api, fake_storage, db, manifest=_bumped_manifest())
    resp = api.post(f"/v1/arranger/drafts/{remix['draft_id']}/refresh")
    assert resp.status_code == 202, resp.text
    child = db.get(Draft, uuid.UUID(resp.json()["draft_id"]))
    assert child.is_proposal and child.proposal_source == "refresh"
    assert _head(db, root["draft_id"]) == uuid.UUID(root["draft_id"])


def test_seal_skips_the_auto_draft_once_the_desktop_arranges(api, fake_storage, db):
    _plan, _root = _desktop_head(api, fake_storage, db)
    before = db.query(Draft).count()
    push(api, fake_storage, db, manifest=_bumped_manifest())  # a background stem sync
    assert db.query(Draft).count() == before


def test_head_poll_lists_proposals(api, fake_storage, db):
    plan, root = _desktop_head(api, fake_storage, db)
    remix = api.post(f"/v1/arranger/drafts/{root['draft_id']}/remix").json()
    body = api.get(f"/v1/arranger/projects/{plan['project_id']}/head").json()
    desktop = next(a for a in body["arrangements"] if a["origin"] == "desktop")
    assert desktop["head_draft_id"] == root["draft_id"]
    assert [p["draft_id"] for p in desktop["proposals"]] == [remix["draft_id"]]
    assert desktop["proposals"][0]["proposal_source"] == "remix"


# ---------------------------------------------------------------------------
# S-092: a desktop background sync's seal never auto-drafts
# ---------------------------------------------------------------------------

def _push_uploading(api, fake_storage, db, manifest=None, document_id="doc-sync"):
    from app.models.user import User
    from app.services.arranger.storage import blob_key
    from tests.arranger_fixtures import make_manifest

    manifest = manifest or make_manifest()
    plan = api.post("/v1/arranger/bundles",
                    json={"document_id": document_id, "title": "T", "manifest": manifest}).json()
    user = db.query(User).filter(User.clerk_user_id == "test_clerk_user_123").first()
    for f in manifest["files"]:
        fake_storage.objects[blob_key(str(user.id), plan["project_id"], f["sha256"])] = f["size_bytes"]
    return plan


def test_a_sync_seal_never_auto_drafts(api, fake_storage, db):
    """The first desktop-sync seal comes BEFORE the lineage exists (first sync
    needs a sealed bundle), so without the flag every synced project would get
    an unasked-for cloud AI draft — a server render + quota."""
    from app.models.arranger import UserArrangerUsage

    plan = _push_uploading(api, fake_storage, db)
    resp = api.post(f"/v1/arranger/bundles/{plan['bundle_id']}/finalize", json={"sync": True})
    assert resp.status_code == 200
    assert resp.json() == {"bundle_id": plan["bundle_id"], "state": "sealed"}
    assert db.query(Draft).count() == 0
    assert db.query(UserArrangerUsage).count() == 0 or all(
        u.renders_used == 0 for u in db.query(UserArrangerUsage).all())


@pytest.mark.parametrize("body", [None, {}, {"sync": False}])
def test_a_plain_seal_still_auto_drafts(api, fake_storage, db, body):
    plan = _push_uploading(api, fake_storage, db)
    kwargs = {} if body is None else {"json": body}
    resp = api.post(f"/v1/arranger/bundles/{plan['bundle_id']}/finalize", **kwargs)
    assert resp.status_code == 200 and resp.json()["state"] == "sealed"
    assert resp.json()["auto_draft_id"]
    assert db.query(Draft).count() == 1
