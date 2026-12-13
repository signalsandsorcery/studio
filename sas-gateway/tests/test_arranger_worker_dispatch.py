"""The worker's child-draft dispatch (app/worker/render.py render_draft):
the one place where a parent's feedback rows become the LLM's lock context,
where the resolved contract replaces the pending marker, and — since the
carry-forward — where the parent's still-applicable verdicts become rows on
the child. It had no test; every outer stage (blobs, DSP, encode, upload) is
stubbed so the dispatch itself is what runs.
"""
import copy
import uuid

import pytest

from app.auth import get_current_user_claims
from app.config import settings
from app.main import app
from app.models.arranger import Draft, FeedbackEvent, RenderJob
from app.models.user import User
from app.services.arranger.feedback_carry import feedback_event_rows
from app.services.arranger.storage import blob_key, get_storage
from app.worker import render as render_mod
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


def _ready_matrix_parent(arranger_client, fake_storage, db) -> Draft:
    plan = arranger_client.post(
        "/v1/arranger/bundles",
        json={"document_id": "doc-worker", "title": "W", "manifest": make_manifest()},
    ).json()
    user = db.query(User).filter(User.clerk_user_id == "test_clerk_user_123").first()
    for f in make_manifest()["files"]:
        fake_storage.objects[blob_key(str(user.id), plan["project_id"], f["sha256"])] = f["size_bytes"]
    arranger_client.post(f"/v1/arranger/bundles/{plan['bundle_id']}/finalize")
    created = arranger_client.post(
        f"/v1/arranger/projects/{plan['project_id']}/drafts", json={"seed": 1}
    ).json()
    draft = db.get(Draft, uuid.UUID(created["draft_id"]))
    contract = copy.deepcopy(draft.contract)
    contract.setdefault("plan", {})["matrix"] = {
        "sections": [{"label": "groove", "scene": "sc_a", "bars": 8}],
        "grid": {"L01": "11111111"},
    }
    draft.contract = contract
    draft.status = "ready"
    db.commit()
    return draft


def _stub_pipeline(monkeypatch, tmp_path):
    """Everything after the contract is final: blobs, DSP, peaks, encode."""
    monkeypatch.setattr(settings, "arranger_data_dir", str(tmp_path))
    monkeypatch.setattr(settings, "arranger_ai_seams", False, raising=False)
    monkeypatch.setattr("app.services.arranger.seam_bed.warm_inference", lambda: None)
    monkeypatch.setattr(render_mod, "renderer_version", lambda _path: "test-renderer")
    monkeypatch.setattr(render_mod, "ensure_blobs", lambda *a, **k: {})
    monkeypatch.setattr(render_mod, "probe_blob_formats", lambda _paths: {})
    monkeypatch.setattr(
        render_mod, "compile_render_plan",
        lambda contract, blob_paths, work_dir: {
            "master_wav": f"{work_dir}/master.wav", "total_frames": 48000, "sample_rate": 48000,
        },
    )
    monkeypatch.setattr(render_mod, "execute_plan", lambda plan, work_dir, **_kw: None)
    monkeypatch.setattr(render_mod, "sha256_file", lambda _p: "ff" * 32)
    monkeypatch.setattr(render_mod, "_measure_lufs", lambda _p: -14.0)
    monkeypatch.setattr(render_mod, "_run", lambda cmd, label: "")


def test_edit_child_resolves_pending_edit_and_carries_feedback(
    arranger_client, fake_storage, db, monkeypatch, tmp_path
):
    parent = _ready_matrix_parent(arranger_client, fake_storage, db)
    blocks = parent.contract["blocks"]
    first, last = blocks[0]["block_id"], blocks[-1]["block_id"]
    arranger_client.post(
        f"/v1/arranger/drafts/{parent.id}/feedback",
        json={"events": [{"block_id": first, "verdict": "lock"}, {"block_id": last, "verdict": "bad"}]},
    )
    body = arranger_client.post(
        f"/v1/arranger/drafts/{parent.id}/edit", json={"instruction": "bring the pads in later"}
    ).json()
    child = db.get(Draft, uuid.UUID(body["draft_id"]))
    job = db.query(RenderJob).filter(RenderJob.draft_id == child.id).one()
    assert child.contract["plan"]["pending_edit"] == {"instruction": "bring the pads in later"}

    seen = {}

    def fake_apply_edit(manifest, bundle_hash, seed, matrix, instruction, parent_id, db_, user_id,
                        locked_sections=None, style=None, brief=None):
        seen.update(instruction=instruction, parent_id=parent_id, locked=locked_sections)
        upgraded = copy.deepcopy(parent.contract)
        # The edit touched the FIRST block's recipe (a lane enters later)…
        upgraded["blocks"][0]["lanes"][-1]["enter_bar"] = upgraded["blocks"][0]["lanes"][-1]["enter_bar"] + 1
        upgraded["plan"]["edit"] = {"instruction": instruction}
        return upgraded

    monkeypatch.setattr("app.services.arranger.matrix_llm.apply_edit", fake_apply_edit)
    _stub_pipeline(monkeypatch, tmp_path)

    render_mod.render_draft(db, fake_storage, job, child)
    db.refresh(child)

    # Dispatch: the marker is gone, lineage stamped, the LLM saw the instruction.
    assert child.status == "ready"
    assert "pending_edit" not in child.contract["plan"]
    assert child.contract["remix"]["parent_draft_id"] == str(parent.id)
    assert seen["instruction"] == "bring the pads in later"
    assert seen["parent_id"] == str(parent.id)
    assert seen["locked"] == [1]   # the parent's LOCK on block 1 reached the brain as a tile index

    # Carry: the LOCK is sticky (roster identical — recipe changes don't
    # matter to a lock); the BAD on the untouched last block still stands.
    rows = feedback_event_rows(db, child.id)
    by_block = {(r["block_id"], r["verdict"]) for r in rows}
    assert (first, "lock") in by_block
    assert (last, "bad") in by_block
    assert all(r["payload"]["carried_from"] == str(parent.id) for r in rows)
    assert arranger_client.get(f"/v1/arranger/drafts/{child.id}/feedback").json()["carry"] == {
        "parent_draft_id": str(parent.id), "carried": 2, "pending": False, "dropped": [],
    }
    # The parent's log is untouched, and the child's rows commit only once.
    assert db.query(FeedbackEvent).filter(FeedbackEvent.draft_id == parent.id).count() == 2
    assert db.query(FeedbackEvent).filter(FeedbackEvent.draft_id == child.id).count() == 2
