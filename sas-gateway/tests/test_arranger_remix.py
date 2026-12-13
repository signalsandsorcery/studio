"""Phase 4 feedback + remix: disposition folding, verbatim lock carry-forward,
seeded variation rerolls, and the routes."""
import uuid

import pytest

from app.auth import get_current_user_claims
from app.main import app
from app.models.arranger import Draft
from app.models.user import User
from app.services.arranger.contract import GENERATOR_VERSION, sha256_of, validate_manifest
from app.services.arranger.flat_generator import build_flat_contract
from app.services.arranger.remix_service import (
    SEAM_SUBTARGET_RE,
    build_remix_contract,
    effective_dispositions,
    seam_subtarget_ids_for,
)
from app.services.arranger.storage import blob_key, get_storage
from tests.arranger_fixtures import FakeStorage, make_manifest

BUNDLE_HASH = "ab" * 32


def parent_contract():
    manifest = make_manifest()
    validate_manifest(manifest)
    return build_flat_contract(manifest, BUNDLE_HASH, 7, GENERATOR_VERSION)


# ---------------------------------------------------------------------------
# effective_dispositions
# ---------------------------------------------------------------------------


def test_dispositions_fold_lock_good_bad_and_unlock():
    events = [
        {"block_id": "a", "verdict": "bad"},
        {"block_id": "a", "verdict": "lock"},     # lock wins over bad while held
        {"block_id": "b", "verdict": "good"},
        {"block_id": "c", "verdict": "bad"},
        {"block_id": "d", "verdict": "lock"},
        {"block_id": "d", "verdict": "unlock"},   # unlock cancels ONLY the lock
    ]
    out = effective_dispositions(events, ["a", "b", "c", "d", "e"])
    assert out == {
        "a": "lock",
        "b": "keep",
        "c": "reroll",
        "d": "keep",   # unlocked, no surviving bad
        "e": "keep",   # unrated
    }


def test_unlock_preserves_an_earlier_bad():
    events = [
        {"block_id": "a", "verdict": "bad"},
        {"block_id": "a", "verdict": "lock"},
        {"block_id": "a", "verdict": "unlock"},
    ]
    assert effective_dispositions(events, ["a"]) == {"a": "reroll"}


# ---------------------------------------------------------------------------
# build_remix_contract
# ---------------------------------------------------------------------------


def test_locked_and_kept_blocks_copy_verbatim():
    parent = parent_contract()
    child = build_remix_contract(
        parent, "parent-1", {"blk_01": "keep", "blk_02": "keep", "blk_03": "lock"},
        GENERATOR_VERSION,
    )
    for i in range(3):
        assert child["blocks"][i] == parent["blocks"][i]
    assert child["remix"] == {
        "parent_draft_id": "parent-1",
        "epoch": 1,
        "dispositions": {"blk_01": "keep", "blk_02": "keep", "blk_03": "lock"},
    }
    # Verbatim copies are new objects, not shared references.
    assert child["blocks"][0] is not parent["blocks"][0]


def test_seam_verdicts_ride_into_the_remix_node():
    """Seam ids have no block, but seam_bed reads them from contract.remix
    to salt a BAD seam's bed seed — they must survive the child build."""
    parent = parent_contract()
    child = build_remix_contract(
        parent, "p", {"blk_01": "keep", "seam_01": "reroll", "seam_02": "keep"},
        GENERATOR_VERSION,
    )
    assert child["remix"]["dispositions"]["seam_01"] == "reroll"
    assert child["remix"]["dispositions"]["seam_02"] == "keep"


def test_zone_verdicts_ride_into_the_remix_node_without_rerolling_blocks():
    """seam_NN:tail / :head verdicts are provenance: carried in the remix
    node (they steer the LLM prompt) but they must never match a block id —
    a thumbed-down section EDGE cannot reroll the section body."""
    parent = parent_contract()
    child = build_remix_contract(
        parent, "p", {"seam_01:tail": "reroll"}, GENERATOR_VERSION
    )
    assert child["remix"]["dispositions"]["seam_01:tail"] == "reroll"
    for i, block in enumerate(child["blocks"]):
        assert block == parent["blocks"][i]  # every block kept verbatim


def test_seam_subtarget_ids_and_grammar():
    """Sub-target ids are synthetic like seam ids — derived from section
    count — and the grammar matches exactly the two zone suffixes."""
    parent = parent_contract()  # two sections → one seam
    assert seam_subtarget_ids_for(parent) == ["seam_01:tail", "seam_01:head"]
    assert SEAM_SUBTARGET_RE.match("seam_01:tail")
    assert SEAM_SUBTARGET_RE.match("seam_12:head")
    assert not SEAM_SUBTARGET_RE.match("seam_01")          # plain seam ≠ sub-target
    assert not SEAM_SUBTARGET_RE.match("seam_01:middle")   # unknown zone
    assert not SEAM_SUBTARGET_RE.match("blk_01:tail")      # sections have no zones


def test_rerolled_section_gets_a_different_variation_and_lanes():
    parent = parent_contract()
    child = build_remix_contract(parent, "p", {"blk_01": "reroll"}, GENERATOR_VERSION)
    parent_block = parent["blocks"][0]
    child_block = child["blocks"][0]
    assert child_block["variation"] != parent_block.get("variation", "ladder")
    # Same lane refs, different entry plan.
    assert {l["stem_ref"] for l in child_block["lanes"]} == {
        l["stem_ref"] for l in parent_block["lanes"]
    }
    assert [l["enter_bar"] for l in child_block["lanes"]] != [
        l["enter_bar"] for l in parent_block["lanes"]
    ]
    # Untouched blocks stay verbatim.
    assert child["blocks"][1] == parent["blocks"][1]
    assert child["blocks"][2] == parent["blocks"][2]


def test_rerolled_blend_toggles_length():
    parent = parent_contract()
    assert parent["blocks"][1]["kind"] == "blend"
    child = build_remix_contract(parent, "p", {"blk_02": "reroll"}, GENERATOR_VERSION)
    blend = child["blocks"][1]
    assert blend["variation"] == "tight"
    assert blend["length_bars"] == 2
    assert blend["base_length_bars"] == 4


def test_remix_is_deterministic_and_epoch_chains():
    parent = parent_contract()
    a = build_remix_contract(parent, "p", {"blk_01": "reroll"}, GENERATOR_VERSION)
    b = build_remix_contract(parent, "p", {"blk_01": "reroll"}, GENERATOR_VERSION)
    assert sha256_of(a) == sha256_of(b)
    grandchild = build_remix_contract(a, "c", {"blk_01": "reroll"}, GENERATOR_VERSION)
    assert grandchild["remix"]["epoch"] == 2
    # Epoch feeds the variation hash — a second reroll differs from the first.
    assert grandchild["blocks"][0]["variation"] != a["blocks"][0]["variation"] or (
        grandchild["blocks"][0]["lanes"] != a["blocks"][0]["lanes"]
    )


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------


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


def make_draft(arranger_client, fake_storage, db) -> str:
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
    body = arranger_client.post(
        f"/v1/arranger/projects/{plan['project_id']}/drafts", json={"seed": 7}
    ).json()
    return body["draft_id"]


def test_feedback_roundtrip_and_validation(arranger_client, fake_storage, db):
    draft_id = make_draft(arranger_client, fake_storage, db)

    resp = arranger_client.post(
        f"/v1/arranger/drafts/{draft_id}/feedback",
        json={"events": [
            {"block_id": "blk_01", "verdict": "bad", "tap_time_seconds": 3.2},
            {"block_id": "blk_03", "verdict": "lock"},
        ]},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["accepted"] == 2
    assert body["dispositions"]["blk_01"] == "reroll"
    assert body["dispositions"]["blk_03"] == "lock"
    assert body["dispositions"]["blk_02"] == "keep"

    read = arranger_client.get(f"/v1/arranger/drafts/{draft_id}/feedback").json()
    assert read["event_count"] == 2
    assert read["dispositions"]["blk_01"] == "reroll"

    bad = arranger_client.post(
        f"/v1/arranger/drafts/{draft_id}/feedback",
        json={"events": [{"block_id": "blk_99", "verdict": "good"}]},
    )
    assert bad.status_code == 422
    assert bad.json()["detail"]["error"] == "unknown_block"


def test_zone_feedback_roundtrip_and_validation(arranger_client, fake_storage, db):
    """seam_NN:tail / :head are first-class feedback targets with the seams'
    own verdict policy: good/bad recorded and folded, lock 422s, and any id
    outside the grammar or the draft's seam range stays unknown_block."""
    draft_id = make_draft(arranger_client, fake_storage, db)

    resp = arranger_client.post(
        f"/v1/arranger/drafts/{draft_id}/feedback",
        json={"events": [
            {"block_id": "seam_01:tail", "verdict": "bad", "tap_time_seconds": 12.0},
            {"block_id": "seam_01:head", "verdict": "good"},
        ]},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["accepted"] == 2
    assert body["dispositions"]["seam_01:tail"] == "reroll"
    assert body["dispositions"]["seam_01:head"] == "keep"
    assert body["dispositions"]["seam_01"] == "keep"  # whole seam unrated

    read = arranger_client.get(f"/v1/arranger/drafts/{draft_id}/feedback").json()
    assert read["dispositions"]["seam_01:tail"] == "reroll"

    locked = arranger_client.post(
        f"/v1/arranger/drafts/{draft_id}/feedback",
        json={"events": [{"block_id": "seam_01:tail", "verdict": "lock"}]},
    )
    assert locked.status_code == 422
    assert locked.json()["detail"]["error"] == "seam_verdict_invalid"

    for unknown in ("seam_01:middle", "seam_09:tail"):
        resp = arranger_client.post(
            f"/v1/arranger/drafts/{draft_id}/feedback",
            json={"events": [{"block_id": unknown, "verdict": "bad"}]},
        )
        assert resp.status_code == 422, unknown
        assert resp.json()["detail"]["error"] == "unknown_block"


def test_remix_creates_child_with_lock_carry_forward(arranger_client, fake_storage, db):
    draft_id = make_draft(arranger_client, fake_storage, db)
    parent_row = db.get(Draft, uuid.UUID(draft_id))
    parent_row.status = "ready"  # remix requires a rendered parent
    db.commit()
    arranger_client.post(
        f"/v1/arranger/drafts/{draft_id}/feedback",
        json={"events": [
            {"block_id": "blk_01", "verdict": "bad"},
            {"block_id": "blk_03", "verdict": "lock"},
        ]},
    )
    resp = arranger_client.post(f"/v1/arranger/drafts/{draft_id}/remix")
    assert resp.status_code == 202
    body = resp.json()
    assert body["parent_draft_id"] == draft_id
    assert body["rerolled_blocks"] == ["blk_01"]
    assert body["locked_blocks"] == ["blk_03"]

    parent = db.get(Draft, uuid.UUID(draft_id))
    child = db.get(Draft, uuid.UUID(body["draft_id"]))
    assert child.parent_draft_id == parent.id
    assert child.contract["remix"]["epoch"] == 1
    assert child.contract["blocks"][2] == parent.contract["blocks"][2]  # locked verbatim
    assert child.contract["blocks"][0] != parent.contract["blocks"][0]  # rerolled
    assert child.status == "queued"
