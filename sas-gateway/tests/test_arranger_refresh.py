"""Carry-forward refresh (Steve 2026-08-08): a re-push must NOT roll a random
new mix. The auto-draft on a re-seal refreshes the latest existing draft onto
the new bundle (same seed, parent provenance, worker LLM redesign skipped),
and POST /drafts/{id}/refresh does the same on demand."""
import os
import shutil
import uuid

import pytest

from app.auth import get_current_user_claims
from app.main import app
from app.models.arranger import Bundle, Draft
from app.models.user import User
from app.services.arranger.storage import blob_key, get_storage
from tests.arranger_fixtures import FakeStorage, make_manifest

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
        json={"document_id": "doc-123", "title": "T", "manifest": manifest},
    ).json()
    user = db.query(User).filter(User.clerk_user_id == "test_clerk_user_123").first()
    for f in manifest["files"]:
        fake_storage.objects[
            blob_key(str(user.id), plan["project_id"], f["sha256"])
        ] = f["size_bytes"]
    arranger_client.post(f"/v1/arranger/bundles/{plan['bundle_id']}/finalize")
    return plan


def _manifest_with_asset() -> dict:
    """The re-push: same layers + one tagged mix-asset stem."""
    manifest = make_manifest()
    asset_sha = "f" * 64
    manifest["files"].append(
        {
            "sha256": asset_sha,
            "size_bytes": 500_000,
            "logical_path": "stems/sc_a/t_hit.wav",
            "kind": "stem",
        }
    )
    manifest["scenes"][0]["stems"].append(
        {
            "content_hash": asset_sha,
            "track_id": "t_hit",
            "name": "Hit 1",
            "role": "fx",
            "family": None,
            "volume": 0.8,
            "pan": 0.0,
            "lufs_i": -20.0,
            "asset_kind": "hit",
            "asset": {"sample_name": "impact-a.wav"},
        }
    )
    return manifest


def test_repush_auto_draft_refreshes_instead_of_random(arranger_client, fake_storage, db):
    plan1 = _seal(arranger_client, fake_storage, db, make_manifest())
    bundle1 = uuid.UUID(plan1["bundle_id"])
    parent = db.query(Draft).filter(Draft.bundle_id == bundle1).one()

    plan2 = _seal(arranger_client, fake_storage, db, _manifest_with_asset())
    bundle2 = uuid.UUID(plan2["bundle_id"])
    assert bundle2 != bundle1

    auto = db.query(Draft).filter(Draft.bundle_id == bundle2).one()
    # Carry-forward, not random: parent provenance + the PARENT's seed (a
    # random default would have used the new bundle-hash-derived seed).
    assert auto.parent_draft_id == parent.id
    assert auto.seed == parent.seed
    bundle = db.get(Bundle, bundle2)
    assert auto.seed != int(bundle.bundle_hash[:8], 16) % 1_000_000_007
    # Same arrangement thread as the parent.
    assert auto.arrangement_id == parent.arrangement_id


@pytest.mark.skipif(not HAS_BRAIN, reason="node or generator.mjs unavailable")
def test_refreshed_contract_carries_provenance_and_assets(
    arranger_client, fake_storage, db, monkeypatch
):
    from app.config import settings

    monkeypatch.setattr(
        settings, "arranger_generator_js_path", os.path.abspath(BUNDLE_JS)
    )
    plan1 = _seal(arranger_client, fake_storage, db, make_manifest())
    parent = db.query(Draft).filter(
        Draft.bundle_id == uuid.UUID(plan1["bundle_id"])
    ).one()
    plan2 = _seal(arranger_client, fake_storage, db, _manifest_with_asset())
    auto = db.query(Draft).filter(
        Draft.bundle_id == uuid.UUID(plan2["bundle_id"])
    ).one()
    refresh_meta = (auto.contract.get("plan") or {}).get("refresh") or {}
    assert refresh_meta.get("parent_draft_id") == str(parent.id)
    # The new asset ref rides the contract, excluded from lanes.
    asset_refs = [
        ref for ref, entry in (auto.contract.get("stem_refs") or {}).items()
        if entry.get("asset_kind")
    ]
    assert asset_refs, "asset stem should be in stem_refs with asset_kind"


def test_manual_refresh_endpoint(arranger_client, fake_storage, db):
    plan1 = _seal(arranger_client, fake_storage, db, make_manifest())
    parent = db.query(Draft).filter(
        Draft.bundle_id == uuid.UUID(plan1["bundle_id"])
    ).one()
    plan2 = _seal(arranger_client, fake_storage, db, _manifest_with_asset())

    resp = arranger_client.post(f"/v1/arranger/drafts/{parent.id}/refresh")
    assert resp.status_code == 202
    body = resp.json()
    assert body["parent_draft_id"] == str(parent.id)
    child = db.get(Draft, uuid.UUID(body["draft_id"]))
    assert child.bundle_id == uuid.UUID(plan2["bundle_id"])
    assert child.seed == parent.seed
    assert child.parent_draft_id == parent.id


def test_refresh_on_latest_bundle_is_409(arranger_client, fake_storage, db):
    plan = _seal(arranger_client, fake_storage, db, make_manifest())
    draft = db.query(Draft).filter(
        Draft.bundle_id == uuid.UUID(plan["bundle_id"])
    ).one()
    resp = arranger_client.post(f"/v1/arranger/drafts/{draft.id}/refresh")
    assert resp.status_code == 409
    assert resp.json()["detail"]["error"] == "already_latest"


def test_first_push_auto_draft_stays_random_default(arranger_client, fake_storage, db):
    plan = _seal(arranger_client, fake_storage, db, make_manifest())
    bundle = db.get(Bundle, uuid.UUID(plan["bundle_id"]))
    draft = db.query(Draft).filter(Draft.bundle_id == bundle.id).one()
    assert draft.parent_draft_id is None
    assert draft.seed == int(bundle.bundle_hash[:8], 16) % 1_000_000_007
