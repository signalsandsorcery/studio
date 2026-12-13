"""Verbal-edit endpoint: queues a child draft carrying plan.pending_edit over
a COPY of the parent contract; refuses un-ready and un-editable parents. The
worker resolves the instruction (matrix_llm.apply_edit — tested separately)."""
import uuid

import pytest

from app.auth import get_current_user_claims
from app.main import app
from app.models.arranger import Draft, RenderJob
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


def _ready_draft(arranger_client, fake_storage, db, with_matrix=True) -> str:
    plan = arranger_client.post(
        "/v1/arranger/bundles",
        json={"document_id": "doc-edit", "title": "T", "manifest": make_manifest()},
    ).json()
    user = db.query(User).filter(User.clerk_user_id == "test_clerk_user_123").first()
    for f in make_manifest()["files"]:
        fake_storage.objects[
            blob_key(str(user.id), plan["project_id"], f["sha256"])
        ] = f["size_bytes"]
    arranger_client.post(f"/v1/arranger/bundles/{plan['bundle_id']}/finalize")
    created = arranger_client.post(
        f"/v1/arranger/projects/{plan['project_id']}/drafts", json={"seed": 1}
    ).json()
    draft = db.get(Draft, uuid.UUID(created["draft_id"]))
    draft.status = "ready"
    if with_matrix:
        contract = dict(draft.contract)
        contract["plan"] = dict(contract.get("plan") or {})
        contract["plan"]["matrix"] = {
            "sections": [{"label": "groove", "scene": "sc_1", "bars": 8}],
            "grid": {"L01": "11111111"},
        }
        draft.contract = contract
    db.commit()
    return created["draft_id"]


def test_edit_queues_child_with_pending_instruction(arranger_client, fake_storage, db):
    draft_id = _ready_draft(arranger_client, fake_storage, db)
    resp = arranger_client.post(
        f"/v1/arranger/drafts/{draft_id}/edit",
        json={"instruction": "remove the kick from groove"},
    )
    assert resp.status_code == 202, resp.text
    body = resp.json()
    assert body["parent_draft_id"] == draft_id
    child = db.get(Draft, uuid.UUID(body["draft_id"]))
    assert str(child.parent_draft_id) == draft_id
    assert child.contract["plan"]["pending_edit"] == {
        "instruction": "remove the kick from groove"
    }
    # The parent's matrix rides along for the worker to edit.
    assert child.contract["plan"]["matrix"]["grid"]["L01"] == "11111111"
    assert db.query(RenderJob).filter(RenderJob.draft_id == child.id).count() == 1


def test_edit_accepts_a_full_pass_of_per_target_feedback(arranger_client, fake_storage, db):
    """The SPA composes ONE instruction out of every section/transition the
    user commented on, so the cap has to fit a whole arrangement's worth. A
    15-target pass (~1000 chars) used to 422 against the old 500."""
    draft_id = _ready_draft(arranger_client, fake_storage, db)
    instruction = " \N{MIDDLE DOT} ".join(
        f"A{i} [\N{THUMBS DOWN SIGN} bad]: too abrupt, ride it in" for i in range(15)
    )
    assert 500 < len(instruction) <= 2000
    resp = arranger_client.post(
        f"/v1/arranger/drafts/{draft_id}/edit", json={"instruction": instruction}
    )
    assert resp.status_code == 202, resp.text
    child = db.get(Draft, uuid.UUID(resp.json()["draft_id"]))
    # Stored whole — the contract is JSONB, nothing truncates on the way in.
    assert child.contract["plan"]["pending_edit"]["instruction"] == instruction


def test_edit_still_bounds_the_instruction(arranger_client, fake_storage, db):
    draft_id = _ready_draft(arranger_client, fake_storage, db)
    resp = arranger_client.post(
        f"/v1/arranger/drafts/{draft_id}/edit", json={"instruction": "x" * 2001}
    )
    assert resp.status_code == 422


def test_edit_refuses_unready_parent(arranger_client, fake_storage, db):
    draft_id = _ready_draft(arranger_client, fake_storage, db)
    draft = db.get(Draft, uuid.UUID(draft_id))
    draft.status = "rendering"
    db.commit()
    resp = arranger_client.post(
        f"/v1/arranger/drafts/{draft_id}/edit", json={"instruction": "louder bass"}
    )
    assert resp.status_code == 409
    assert resp.json()["detail"]["error"] == "draft_not_ready"


def test_edit_refuses_matrixless_parent(arranger_client, fake_storage, db):
    draft_id = _ready_draft(arranger_client, fake_storage, db, with_matrix=False)
    resp = arranger_client.post(
        f"/v1/arranger/drafts/{draft_id}/edit", json={"instruction": "louder bass"}
    )
    assert resp.status_code == 409
    assert resp.json()["detail"]["error"] == "not_editable"


# ---------------------------------------------------------------------------
# Stem-URL presigning (Export Mix to Ableton): hashes validated against the
# draft's contract so the route can never presign arbitrary keys.
# ---------------------------------------------------------------------------


def _contract_hashes(db, draft_id):
    draft = db.get(Draft, uuid.UUID(draft_id))
    return sorted(
        ref["content_hash"] for ref in draft.contract["stem_refs"].values()
    )


def test_stem_urls_all_hashes(arranger_client, fake_storage, db):
    draft_id = _ready_draft(arranger_client, fake_storage, db)
    resp = arranger_client.post(
        f"/v1/arranger/drafts/{draft_id}/stem-urls", json={}
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert sorted(body["urls"].keys()) == _contract_hashes(db, draft_id)
    assert all(url for url in body["urls"].values())
    assert body["expires_in_seconds"] > 0


def test_stem_urls_subset_and_unknown(arranger_client, fake_storage, db):
    draft_id = _ready_draft(arranger_client, fake_storage, db)
    hashes = _contract_hashes(db, draft_id)
    resp = arranger_client.post(
        f"/v1/arranger/drafts/{draft_id}/stem-urls",
        json={"content_hashes": hashes[:1]},
    )
    assert resp.status_code == 200
    assert list(resp.json()["urls"].keys()) == hashes[:1]

    resp = arranger_client.post(
        f"/v1/arranger/drafts/{draft_id}/stem-urls",
        json={"content_hashes": ["ff" * 32]},
    )
    assert resp.status_code == 422
    assert resp.json()["detail"]["error"] == "unknown_content_hash"


def test_stem_urls_refuses_unready_draft(arranger_client, fake_storage, db):
    draft_id = _ready_draft(arranger_client, fake_storage, db)
    draft = db.get(Draft, uuid.UUID(draft_id))
    draft.status = "rendering"
    db.commit()
    resp = arranger_client.post(
        f"/v1/arranger/drafts/{draft_id}/stem-urls", json={}
    )
    assert resp.status_code == 409
    assert resp.json()["detail"]["error"] == "draft_not_ready"


def test_create_draft_stores_style_in_plan(arranger_client, fake_storage, db):
    plan = arranger_client.post(
        "/v1/arranger/bundles",
        json={"document_id": "doc-style", "title": "T", "manifest": make_manifest()},
    ).json()
    user = db.query(User).filter(User.clerk_user_id == "test_clerk_user_123").first()
    for f in make_manifest()["files"]:
        fake_storage.objects[
            blob_key(str(user.id), plan["project_id"], f["sha256"])
        ] = f["size_bytes"]
    arranger_client.post(f"/v1/arranger/bundles/{plan['bundle_id']}/finalize")
    created = arranger_client.post(
        f"/v1/arranger/projects/{plan['project_id']}/drafts",
        json={"seed": 1, "style": "hard beat heavy mix"},
    ).json()
    draft = db.get(Draft, uuid.UUID(created["draft_id"]))
    assert draft.contract["plan"]["style"] == "hard beat heavy mix"

    resp = arranger_client.post(
        f"/v1/arranger/projects/{plan['project_id']}/drafts",
        json={"seed": 1, "style": "x" * 301},
    )
    assert resp.status_code == 422


def test_remix_on_matrix_parent_queues_llm_redesign_child(arranger_client, fake_storage, db):
    """Matrix parents remix via the WORKER LLM (pending_edit kind='remix' over a
    verbatim contract copy) — never the procedural remix_contract path."""
    draft_id = _ready_draft(arranger_client, fake_storage, db, with_matrix=True)
    parent = db.get(Draft, uuid.UUID(draft_id))
    response = arranger_client.post(f"/v1/arranger/drafts/{draft_id}/remix")
    assert response.status_code == 202
    child = db.get(Draft, uuid.UUID(response.json()["draft_id"]))
    assert child.contract["plan"]["pending_edit"] == {"kind": "remix"}
    assert child.contract["blocks"] == parent.contract["blocks"]
    assert child.status == "queued"
    assert db.query(RenderJob).filter(RenderJob.draft_id == child.id).count() == 1


def test_remix_on_legacy_parent_still_procedural(arranger_client, fake_storage, db):
    draft_id = _ready_draft(arranger_client, fake_storage, db, with_matrix=False)
    response = arranger_client.post(f"/v1/arranger/drafts/{draft_id}/remix")
    assert response.status_code == 202
    child = db.get(Draft, uuid.UUID(response.json()["draft_id"]))
    assert "pending_edit" not in (child.contract.get("plan") or {})
    assert child.contract.get("remix", {}).get("parent_draft_id") == draft_id


def test_restyle_sets_style_and_redesign_edit(arranger_client, fake_storage, db):
    draft_id = _ready_draft(arranger_client, fake_storage, db, with_matrix=True)
    response = arranger_client.post(
        f"/v1/arranger/drafts/{draft_id}/restyle",
        json={"style": "mostly instrumental with sparse drums"},
    )
    assert response.status_code == 202
    child = db.get(Draft, uuid.UUID(response.json()["draft_id"]))
    plan = child.contract["plan"]
    assert plan["style"] == "mostly instrumental with sparse drums"
    assert plan["pending_edit"]["kind"] == "redesign"
    assert plan["pending_edit"]["style"] == "mostly instrumental with sparse drums"


def test_restyle_refuses_matrixless_and_unready(arranger_client, fake_storage, db):
    legacy = _ready_draft(arranger_client, fake_storage, db, with_matrix=False)
    assert (
        arranger_client.post(
            f"/v1/arranger/drafts/{legacy}/restyle", json={"style": "anything goes"}
        ).status_code
        == 409
    )
    unready = _ready_draft(arranger_client, fake_storage, db, with_matrix=True)
    draft = db.get(Draft, uuid.UUID(unready))
    draft.status = "rendering"
    db.commit()
    assert (
        arranger_client.post(
            f"/v1/arranger/drafts/{unready}/restyle", json={"style": "anything goes"}
        ).status_code
        == 409
    )


def test_worker_feedback_context_reads_real_rows(arranger_client, fake_storage, db):
    """Regression: worker-side feedback folding must convert ORM rows to plain
    dicts — raw FeedbackEvent rows crashed the remix/redesign dispatch with
    "'FeedbackEvent' object is not subscriptable" (2026-08-06)."""
    from app.services.arranger.matrix_llm import _feedback_lines
    from app.services.arranger.remix_service import (
        effective_dispositions,
        feedback_event_dicts,
    )

    draft_id = _ready_draft(arranger_client, fake_storage, db, with_matrix=True)
    draft = db.get(Draft, uuid.UUID(draft_id))
    blocks = draft.contract["blocks"]
    arranger_client.post(
        f"/v1/arranger/drafts/{draft_id}/feedback",
        json={"events": [
            {"block_id": blocks[0]["block_id"], "verdict": "lock"},
            {"block_id": blocks[-1]["block_id"], "verdict": "bad"},
        ]},
    )
    events = feedback_event_dicts(db, draft.id)
    assert events[0] == {"block_id": blocks[0]["block_id"], "verdict": "lock"}
    dispositions = effective_dispositions(
        events, [b["block_id"] for b in blocks]
    )
    assert dispositions[blocks[0]["block_id"]] == "lock"
    assert dispositions[blocks[-1]["block_id"]] == "reroll"
    lines = _feedback_lines(db, draft.contract, draft_id)
    assert any("LOCKED" in line for line in lines)
    assert any("BAD" in line for line in lines)


def test_seam_feedback_accepted_and_surfaced(arranger_client, fake_storage, db):
    draft_id = _ready_draft(arranger_client, fake_storage, db)
    draft = db.get(Draft, uuid.UUID(draft_id))
    sections = [b for b in draft.contract["blocks"] if b["kind"] == "section"]
    assert len(sections) >= 2, "fixture needs at least one seam"
    response = arranger_client.post(
        f"/v1/arranger/drafts/{draft_id}/feedback",
        json={"events": [{"block_id": "seam_01", "verdict": "bad"}]},
    )
    assert response.status_code == 200
    assert response.json()["dispositions"]["seam_01"] == "reroll"
    read_back = arranger_client.get(f"/v1/arranger/drafts/{draft_id}/feedback").json()
    assert read_back["dispositions"]["seam_01"] == "reroll"


def test_seam_rejects_lock_and_unknown_index(arranger_client, fake_storage, db):
    draft_id = _ready_draft(arranger_client, fake_storage, db)
    locked = arranger_client.post(
        f"/v1/arranger/drafts/{draft_id}/feedback",
        json={"events": [{"block_id": "seam_01", "verdict": "lock"}]},
    )
    assert locked.status_code == 422
    assert locked.json()["detail"]["error"] == "seam_verdict_invalid"
    unknown = arranger_client.post(
        f"/v1/arranger/drafts/{draft_id}/feedback",
        json={"events": [{"block_id": "seam_99", "verdict": "bad"}]},
    )
    assert unknown.status_code == 422
    assert unknown.json()["detail"]["error"] == "unknown_block"
