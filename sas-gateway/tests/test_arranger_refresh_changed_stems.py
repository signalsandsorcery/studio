"""Re-push with UPDATED STEMS, then refresh (Steve 2026-08-09).

The report: "I upload significantly updated stems to the project e-house.
The project view seems to be smart enough to know there are new stems,
because it tells me so. BUT when I click re-render, expecting a new mix, I
get the same mix presented, and even worse it gives me the same error
message about new stems being up."

The existing refresh suite covers a re-push that ADDS mix assets. This one
covers the shape in the report: the same scenes, the same track ids, new
audio behind them — and the two things the user actually watches:

  * the mix must change (the child contract points at the NEW blobs), and
  * the "older sync" notice must clear (the child is on the latest bundle).

`from_latest_bundle` drives that notice. A refresh child that inherited the
parent's bundle_id would leave it showing forever — the "even worse" half of
the report — so it is asserted on every path here.
"""
import os
import shutil
import uuid

import pytest

from app.auth import get_current_user_claims
from app.main import app
from app.models.arranger import Bundle, Draft
from app.models.user import User
from app.services.arranger.storage import blob_key, get_storage
from tests.arranger_fixtures import FakeStorage, fake_sha, make_manifest

BUNDLE_JS = os.path.join(os.path.dirname(__file__), "..", "vendor", "generator.mjs")
HAS_BRAIN = shutil.which("node") is not None and os.path.isfile(BUNDLE_JS)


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


def _seal(arranger_client, fake_storage, db, manifest) -> dict:
    plan = arranger_client.post(
        "/v1/arranger/bundles",
        json={"document_id": "doc-123", "title": "E-HOUSE", "manifest": manifest},
    ).json()
    user = db.query(User).filter(User.clerk_user_id == "test_clerk_user_123").first()
    for f in manifest["files"]:
        fake_storage.objects[
            blob_key(str(user.id), plan["project_id"], f["sha256"])
        ] = f["size_bytes"]
    arranger_client.post(f"/v1/arranger/bundles/{plan['bundle_id']}/finalize")
    return plan


def _rerendered_manifest(changed=("bass_a", "pads_a"), rev="v2") -> dict:
    """A desktop re-render: identical scenes/track ids/order, new audio.

    Both the blob hash (content_hash + files[].sha256) and the DB-derived
    recipe_hash move, exactly as they do when a track's sound is edited and
    the layer is re-rendered.
    """
    manifest = make_manifest()
    remap = {}
    for scene in manifest["scenes"]:
        for stem in scene["stems"]:
            if stem["name"] not in changed:
                continue
            old = stem["content_hash"]
            new = fake_sha(f"{scene['scene_id']}/{stem['name']}/{rev}")
            remap[old] = new
            stem["content_hash"] = new
            stem["recipe_hash"] = f"recipe:{scene['scene_id']}:{stem['name']}:{rev}"
    for f in manifest["files"]:
        if f["sha256"] in remap:
            f["sha256"] = remap[f["sha256"]]
    return manifest


def _draft_row(db, bundle_id: str) -> Draft:
    return db.query(Draft).filter(Draft.bundle_id == uuid.UUID(bundle_id)).one()


def _summary(arranger_client, project_id: str, draft_id) -> dict:
    detail = arranger_client.get(f"/v1/arranger/projects/{project_id}").json()
    for arrangement in detail["arrangements"]:
        for d in arrangement["drafts"]:
            if d["draft_id"] == str(draft_id):
                return d
    raise AssertionError(f"draft {draft_id} not listed on the project")


def test_changed_stems_produce_a_new_bundle(arranger_client, fake_storage, db):
    """Baseline: a pure re-render (no layers added/removed) still seals a new
    bundle. If it did not, refresh would have nothing to carry onto."""
    plan1 = _seal(arranger_client, fake_storage, db, make_manifest())
    plan2 = _seal(arranger_client, fake_storage, db, _rerendered_manifest())
    assert plan2["bundle_id"] != plan1["bundle_id"]
    b1 = db.get(Bundle, uuid.UUID(plan1["bundle_id"]))
    b2 = db.get(Bundle, uuid.UUID(plan2["bundle_id"]))
    assert b1.bundle_hash != b2.bundle_hash


def test_old_draft_reports_older_sync_then_child_clears_it(
    arranger_client, fake_storage, db
):
    """The notice appears on the old mix and is GONE on the refreshed one."""
    plan1 = _seal(arranger_client, fake_storage, db, make_manifest())
    parent = _draft_row(db, plan1["bundle_id"])
    plan2 = _seal(arranger_client, fake_storage, db, _rerendered_manifest())

    assert _summary(arranger_client, plan1["project_id"], parent.id)[
        "from_latest_bundle"
    ] is False

    body = arranger_client.post(f"/v1/arranger/drafts/{parent.id}/refresh").json()
    child_id = body["draft_id"]

    # The single-draft endpoint and the project listing must AGREE — the
    # banner reads one, the dropdown badge the other.
    assert arranger_client.get(f"/v1/arranger/drafts/{child_id}").json()[
        "from_latest_bundle"
    ] is True
    assert _summary(arranger_client, plan1["project_id"], child_id)[
        "from_latest_bundle"
    ] is True
    # …and the parent still says what it always said. Nothing is rewritten.
    assert _summary(arranger_client, plan1["project_id"], parent.id)[
        "from_latest_bundle"
    ] is False


def test_refresh_child_sits_on_the_latest_bundle(arranger_client, fake_storage, db):
    plan1 = _seal(arranger_client, fake_storage, db, make_manifest())
    parent = _draft_row(db, plan1["bundle_id"])
    plan2 = _seal(arranger_client, fake_storage, db, _rerendered_manifest())

    body = arranger_client.post(f"/v1/arranger/drafts/{parent.id}/refresh").json()
    child = db.get(Draft, uuid.UUID(body["draft_id"]))
    assert child.bundle_id == uuid.UUID(plan2["bundle_id"])
    assert child.bundle_id != parent.bundle_id
    assert child.parent_draft_id == parent.id
    assert child.seed == parent.seed  # same arrangement, not a re-roll
    assert child.arrangement_id == parent.arrangement_id
    assert child.id != parent.id  # a NEW row, never a mutation of the parent


def test_auto_draft_after_a_stem_only_repush_is_a_refresh(
    arranger_client, fake_storage, db
):
    """Sealing already spawns the carry-forward draft, so the arranger has a
    current mix waiting. It must be a refresh of the parent, not a re-roll."""
    plan1 = _seal(arranger_client, fake_storage, db, make_manifest())
    parent = _draft_row(db, plan1["bundle_id"])
    plan2 = _seal(arranger_client, fake_storage, db, _rerendered_manifest())

    auto = _draft_row(db, plan2["bundle_id"])
    assert auto.parent_draft_id == parent.id
    assert auto.seed == parent.seed
    bundle2 = db.get(Bundle, uuid.UUID(plan2["bundle_id"]))
    assert auto.seed != int(bundle2.bundle_hash[:8], 16) % 1_000_000_007


def test_refreshing_the_child_again_is_409_not_a_duplicate(
    arranger_client, fake_storage, db
):
    """Once updated, the notice is gone and the button with it — but if it is
    ever pressed again the refusal must be explicit, never a silent no-op
    that looks exactly like 'the same mix came back'."""
    plan1 = _seal(arranger_client, fake_storage, db, make_manifest())
    parent = _draft_row(db, plan1["bundle_id"])
    _seal(arranger_client, fake_storage, db, _rerendered_manifest())

    child_id = arranger_client.post(
        f"/v1/arranger/drafts/{parent.id}/refresh"
    ).json()["draft_id"]

    resp = arranger_client.post(f"/v1/arranger/drafts/{child_id}/refresh")
    assert resp.status_code == 409
    detail = resp.json()["detail"]
    assert detail["error"] == "already_latest"
    # The message is what the UI shows verbatim — it must read as an answer.
    assert "latest sync" in detail["message"]


def test_successive_repushes_each_refresh_forward(arranger_client, fake_storage, db):
    """Edit, push, update; edit again, push again, update again. The second
    round must move too — no 'one refresh per draft' latch."""
    plan1 = _seal(arranger_client, fake_storage, db, make_manifest())
    parent = _draft_row(db, plan1["bundle_id"])

    _seal(arranger_client, fake_storage, db, _rerendered_manifest(rev="v2"))
    first = db.get(
        Draft,
        uuid.UUID(
            arranger_client.post(f"/v1/arranger/drafts/{parent.id}/refresh").json()[
                "draft_id"
            ]
        ),
    )

    plan3 = _seal(arranger_client, fake_storage, db, _rerendered_manifest(rev="v3"))
    second = db.get(
        Draft,
        uuid.UUID(
            arranger_client.post(f"/v1/arranger/drafts/{first.id}/refresh").json()[
                "draft_id"
            ]
        ),
    )

    assert second.bundle_id == uuid.UUID(plan3["bundle_id"])
    assert second.bundle_id != first.bundle_id
    assert second.parent_draft_id == first.id
    assert second.seed == parent.seed  # the arrangement survives both hops


def test_refresh_is_rejected_for_another_users_draft(
    arranger_client, fake_storage, db
):
    """Ownership still gates the path that now gets pressed a lot more."""
    plan1 = _seal(arranger_client, fake_storage, db, make_manifest())
    parent = _draft_row(db, plan1["bundle_id"])
    _seal(arranger_client, fake_storage, db, _rerendered_manifest())

    app.dependency_overrides[get_current_user_claims] = lambda: {
        "sub": "someone_else_456",
        "email": "other@example.com",
    }
    try:
        resp = arranger_client.post(f"/v1/arranger/drafts/{parent.id}/refresh")
        assert resp.status_code == 404
    finally:
        app.dependency_overrides[get_current_user_claims] = lambda: {
            "sub": "test_clerk_user_123",
            "email": "test@example.com",
        }


@pytest.mark.skipif(not HAS_BRAIN, reason="node or generator.mjs unavailable")
def test_refreshed_contract_points_at_the_NEW_blobs(
    arranger_client, fake_storage, db, monkeypatch
):
    """The heart of the report. The child's contract must reference the new
    stem content hashes; if a single old hash survives, the refreshed mix
    plays the audio the user just replaced."""
    from app.config import settings

    monkeypatch.setattr(
        settings, "arranger_generator_js_path", os.path.abspath(BUNDLE_JS)
    )
    plan1 = _seal(arranger_client, fake_storage, db, make_manifest())
    parent = _draft_row(db, plan1["bundle_id"])

    changed = ("bass_a", "pads_a")
    new_manifest = _rerendered_manifest(changed)
    _seal(arranger_client, fake_storage, db, new_manifest)

    child = db.get(
        Draft,
        uuid.UUID(
            arranger_client.post(f"/v1/arranger/drafts/{parent.id}/refresh").json()[
                "draft_id"
            ]
        ),
    )

    old_hashes = {
        s["content_hash"]
        for scene in make_manifest()["scenes"]
        for s in scene["stems"]
        if s["name"] in changed
    }
    new_hashes = {
        s["content_hash"]
        for scene in new_manifest["scenes"]
        for s in scene["stems"]
        if s["name"] in changed
    }
    refs = child.contract.get("stem_refs") or {}
    present = {entry.get("content_hash") for entry in refs.values()}

    assert new_hashes <= present, "refreshed mix must reference the new stems"
    assert not (old_hashes & present), "refreshed mix still references replaced stems"
    # Same layers, so the arrangement itself carried over untouched.
    assert child.contract_hash != parent.contract_hash


@pytest.mark.skipif(not HAS_BRAIN, reason="node or generator.mjs unavailable")
def test_refreshed_contract_keeps_the_arrangement(
    arranger_client, fake_storage, db, monkeypatch
):
    """Refresh is not a re-roll: the sections and the grid are the parent's."""
    from app.config import settings

    monkeypatch.setattr(
        settings, "arranger_generator_js_path", os.path.abspath(BUNDLE_JS)
    )
    plan1 = _seal(arranger_client, fake_storage, db, make_manifest())
    parent = _draft_row(db, plan1["bundle_id"])
    _seal(arranger_client, fake_storage, db, _rerendered_manifest())
    child = db.get(
        Draft,
        uuid.UUID(
            arranger_client.post(f"/v1/arranger/drafts/{parent.id}/refresh").json()[
                "draft_id"
            ]
        ),
    )

    parent_plan = (parent.contract.get("plan") or {})
    child_plan = (child.contract.get("plan") or {})
    if parent_plan.get("matrix"):
        assert child_plan["matrix"]["sections"] == parent_plan["matrix"]["sections"]
        assert child_plan["matrix"]["grid"] == parent_plan["matrix"]["grid"]
    # Block count is the audible shape either way (procedural parents too).
    assert len(child.contract["blocks"]) == len(parent.contract["blocks"])
    assert (child_plan.get("refresh") or {}).get("parent_draft_id") == str(parent.id)


@pytest.mark.skipif(not HAS_BRAIN, reason="node or generator.mjs unavailable")
def test_no_layer_vanished_repairs_for_a_pure_rerender(
    arranger_client, fake_storage, db, monkeypatch
):
    """A re-rendered layer is the SAME layer. It must not be reported as
    vanished or as newly-added-and-silent — both would be the refresh
    quietly dropping audio the user still expects to hear."""
    from app.config import settings

    monkeypatch.setattr(
        settings, "arranger_generator_js_path", os.path.abspath(BUNDLE_JS)
    )
    plan1 = _seal(arranger_client, fake_storage, db, make_manifest())
    parent = _draft_row(db, plan1["bundle_id"])
    _seal(arranger_client, fake_storage, db, _rerendered_manifest(
        ("kick_a", "bass_a", "pads_a", "kick_b", "lead_b")
    ))
    child = db.get(
        Draft,
        uuid.UUID(
            arranger_client.post(f"/v1/arranger/drafts/{parent.id}/refresh").json()[
                "draft_id"
            ]
        ),
    )
    repairs = ((child.contract.get("plan") or {}).get("refresh") or {}).get(
        "repairs"
    ) or []
    assert not [r for r in repairs if "no longer exists" in r or "vanished" in r]
    assert not [r for r in repairs if "was not in the parent mix" in r]
