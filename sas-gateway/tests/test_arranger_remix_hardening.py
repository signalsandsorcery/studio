"""Remix-path hardening (2026-09-04 review). Pins:

- a verbal edit never stamps SEAM verdicts into the child's remix node (only
  a remix/redesign heard them), so feedback_carry cannot count a BAD seam as
  consumed by an edit that changed nothing about the handoff;
- a deterministic edit failure (ArrangerEditError / no matrix) fails the job
  TERMINALLY on the first attempt instead of re-running the LLM 3×;
- apply_edit survives a JSON-array response (retry, not AttributeError);
- _feedback_lines carries GOOD verdicts and reserves slots for the user's
  own instructions;
- _bill_user records usage even when the user is already at the limit;
- remix on a queued/failed parent is 409 draft_not_ready;
- a GOOD does not carry onto a block whose recipe the remix rewrote;
- the 'not editable' 409 names the right remedy when the AI designer never
  touched the draft.
"""
import copy
import uuid
from unittest.mock import MagicMock, patch

import pytest

from app.auth import get_current_user_claims
from app.main import app
from app.models.arranger import Draft, RenderJob
from app.services.arranger import matrix_llm
from app.services.arranger.feedback_carry import REASON_RECIPE_CHANGED, classify
from app.services.arranger.storage import get_storage
from app.worker import render as render_mod
from app.worker.render import RenderError
from tests.arranger_fixtures import FakeStorage, make_manifest
from tests.test_arranger_feedback_carry import _contract, _retitled, _rows, _section
from tests.test_arranger_matrix_llm import _no_quota_check, _settings
from tests.test_arranger_worker_dispatch import _ready_matrix_parent, _stub_pipeline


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


def _child_and_job(db, body):
    child = db.get(Draft, uuid.UUID(body["draft_id"]))
    job = db.query(RenderJob).filter(RenderJob.draft_id == child.id).one()
    return child, job


# --- seam verdicts only ride a remix/redesign ---------------------------------


def test_edit_does_not_stamp_seam_verdicts_but_remix_does(
    arranger_client, fake_storage, db, monkeypatch, tmp_path
):
    parent = _ready_matrix_parent(arranger_client, fake_storage, db)
    arranger_client.post(
        f"/v1/arranger/drafts/{parent.id}/feedback",
        json={"events": [{"block_id": "seam_01", "verdict": "bad"}]},
    )
    _stub_pipeline(monkeypatch, tmp_path)

    def fake_apply_edit(manifest, bundle_hash, seed, matrix, instruction, parent_id, db_, user_id,
                        locked_sections=None, style=None, brief=None):
        return copy.deepcopy(parent.contract)

    def fake_redesign(manifest, bundle_hash, seed, matrix, **kwargs):
        return copy.deepcopy(parent.contract)

    monkeypatch.setattr("app.services.arranger.matrix_llm.apply_edit", fake_apply_edit)
    monkeypatch.setattr("app.services.arranger.matrix_llm.redesign_contract", fake_redesign)

    edit_child, edit_job = _child_and_job(
        db, arranger_client.post(f"/v1/arranger/drafts/{parent.id}/edit", json={"instruction": "hats down"}).json()
    )
    render_mod.render_draft(db, fake_storage, edit_job, edit_child)
    db.refresh(edit_child)
    assert "seam_01" not in (edit_child.contract["remix"].get("dispositions") or {})

    remix_child, remix_job = _child_and_job(
        db, arranger_client.post(f"/v1/arranger/drafts/{parent.id}/remix").json()
    )
    render_mod.render_draft(db, fake_storage, remix_job, remix_child)
    db.refresh(remix_child)
    assert remix_child.contract["remix"]["dispositions"]["seam_01"] == "reroll"


# --- deterministic failures are terminal ---------------------------------------


def test_render_error_retryable_flag_defaults_true():
    assert RenderError("x").retryable is True
    assert RenderError("x", retryable=False).retryable is False


def test_edit_failure_fails_the_job_terminally(arranger_client, fake_storage, db, monkeypatch, tmp_path):
    from tests.conftest import TestingSessionLocal
    from app.worker import poller

    parent = _ready_matrix_parent(arranger_client, fake_storage, db)
    child, job = _child_and_job(
        db, arranger_client.post(f"/v1/arranger/drafts/{parent.id}/edit", json={"instruction": "hats down"}).json()
    )
    monkeypatch.setattr(poller, "SessionLocal", TestingSessionLocal)
    monkeypatch.setattr("app.services.arranger.seam_bed.warm_inference", lambda: None)

    def boom(*args, **kwargs):
        raise matrix_llm.ArrangerEditError("could not apply the edit: wrong layer ids")

    monkeypatch.setattr("app.services.arranger.matrix_llm.apply_edit", boom)
    _stub_pipeline(monkeypatch, tmp_path)
    worker = poller.Worker("m1", fake_storage)
    worker.run_one(job.id, child.id)
    db.expire_all()
    job = db.get(RenderJob, job.id)
    child = db.get(Draft, child.id)
    assert job.state == "failed"          # not "queued" for another go
    assert child.status == "failed"
    assert "wrong layer ids" in (child.error or "")


def test_transient_render_errors_still_requeue(arranger_client, fake_storage, db, monkeypatch, tmp_path):
    from tests.conftest import TestingSessionLocal
    from app.worker import poller

    parent = _ready_matrix_parent(arranger_client, fake_storage, db)
    child, job = _child_and_job(
        db, arranger_client.post(f"/v1/arranger/drafts/{parent.id}/remix").json()
    )
    monkeypatch.setattr(poller, "SessionLocal", TestingSessionLocal)

    def boom(db_, storage, job_, draft_):
        raise RenderError("blob download timed out")

    monkeypatch.setattr(poller, "render_draft", boom)
    worker = poller.Worker("m1", fake_storage)
    worker.run_one(job.id, child.id)
    db.expire_all()
    assert db.get(RenderJob, job.id).state == "queued"
    assert db.get(Draft, child.id).status == "queued"


# --- apply_edit response guards --------------------------------------------------


def test_apply_edit_survives_a_json_array_response_and_retries():
    db = MagicMock()
    db.get.return_value = None
    lowered = {
        "contract_version": "arrangement/0",
        "blocks": [{"block_id": "blk_01", "kind": "section"}],
        "plan": {},
    }
    with _settings(), _no_quota_check(), patch.object(
        matrix_llm, "run_brain_raw", side_effect=[{"prompt": "edit"}, lowered]
    ), patch.object(
        matrix_llm, "_call_gemini",
        side_effect=[("[1, 2, 3]", 10), ('{"ops": [{"op": "set_gain", "layer": "L01", "db": -3}]}', 20)],
    ):
        contract = matrix_llm.apply_edit(
            {"m": 1}, "hash", 7, {"sections": [], "grid": {}}, "hats down", "p1", db, "u"
        )
    assert contract is lowered


def test_redesign_rejects_a_non_object_response_without_crashing():
    db = MagicMock()
    db.get.return_value = None
    lowered = {
        "contract_version": "arrangement/0",
        "blocks": [{"block_id": "blk_01", "kind": "section"}],
        "plan": {},
    }
    with _settings(), _no_quota_check(), patch.object(
        matrix_llm, "run_brain_raw", side_effect=[{"prompt": "redesign"}, lowered]
    ), patch.object(
        matrix_llm, "_call_gemini",
        side_effect=[("[]", 10), ('{"sections": [], "grid": {}}', 20)],
    ):
        contract = matrix_llm.redesign_contract(
            {"m": 1}, "hash", 7, {"sections": [], "grid": {}},
            kind="remix", style=None, feedback=None, locked_sections=None,
            reroll_sections=None, instruction=None, parent_draft_id=None, db=db, user_id="u",
        )
    assert contract is lowered


# --- feedback lines: GOOD + reserved instruction slots -------------------------


def test_feedback_lines_carry_good_and_reserve_instruction_slots(arranger_client, fake_storage, db):
    parent = _ready_matrix_parent(arranger_client, fake_storage, db)
    blocks = [b for b in parent.contract["blocks"] if b["kind"] == "section"]
    good, bad = blocks[0]["block_id"], blocks[1]["block_id"]
    arranger_client.post(
        f"/v1/arranger/drafts/{parent.id}/feedback",
        json={"events": [{"block_id": good, "verdict": "good"}, {"block_id": bad, "verdict": "bad"}]},
    )
    # The parent itself carries an ancestor instruction.
    contract = copy.deepcopy(parent.contract)
    contract["plan"]["edit"] = {"instruction": "more hats everywhere"}
    parent.contract = contract
    db.commit()

    lines = matrix_llm._feedback_lines(db, parent.contract, str(parent.id))
    assert any("GOOD — keep it as it is" in line for line in lines)
    assert any(" BAD" in line for line in lines)
    assert any("more hats everywhere" in line for line in lines)

    # With room for only TWO lines, the instruction still makes the cut.
    tight = matrix_llm._feedback_lines(db, parent.contract, str(parent.id), limit=2)
    assert len(tight) == 2
    assert tight[-1] == 'user previously asked: "more hats everywhere"'


# --- billing at the limit ---------------------------------------------------------


def test_bill_user_records_even_when_over_the_limit():
    db = MagicMock()
    db.get.return_value = MagicMock(id="user-1")  # a user at (or over) the limit
    with patch("app.services.token_usage_service.check_token_limits") as check, patch(
        "app.services.token_usage_service.get_or_create_usage_row", return_value="row"
    ) as rows, patch("app.services.token_usage_service.record_token_usage") as record:
        matrix_llm._bill_user(db, "u", 1234)
    check.assert_not_called()
    assert rows.call_count == 2
    record.assert_called_once_with(db, "row", "row", 1234)


# --- routes -----------------------------------------------------------------------


def test_remix_requires_a_ready_parent(arranger_client, fake_storage, db):
    parent = _ready_matrix_parent(arranger_client, fake_storage, db)
    for status in ("queued", "rendering", "failed"):
        parent.status = status
        db.commit()
        resp = arranger_client.post(f"/v1/arranger/drafts/{parent.id}/remix")
        assert resp.status_code == 409, status
        assert resp.json()["detail"]["error"] == "draft_not_ready"
    parent.status = "ready"
    db.commit()
    assert arranger_client.post(f"/v1/arranger/drafts/{parent.id}/remix").status_code == 202


def test_not_editable_names_the_missing_designer(arranger_client, fake_storage, db):
    parent = _ready_matrix_parent(arranger_client, fake_storage, db)
    contract = copy.deepcopy(parent.contract)
    contract["plan"].pop("matrix", None)
    contract["generator"] = {k: v for k, v in contract.get("generator", {}).items() if k != "llm"}
    parent.contract = contract
    db.commit()
    resp = arranger_client.post(f"/v1/arranger/drafts/{parent.id}/edit", json={"instruction": "hats down"})
    assert resp.status_code == 409
    detail = resp.json()["detail"]
    assert detail["error"] == "not_editable"
    assert "without the AI designer" in detail["message"]
    assert "Remix" in detail["message"]


# --- carry: GOOD follows the recipe --------------------------------------------------


def test_good_does_not_carry_when_the_recipe_changed():
    parent = _contract(make_manifest())
    child = _contract(_retitled(make_manifest()), bundle_hash="cd" * 32)
    a = _section(parent, "sc_a")
    # Same layers, different recipe: a lane enters later in the child.
    child_a = _section(child, "sc_a")
    child_a["lanes"][-1]["enter_bar"] = int(child_a["lanes"][-1]["enter_bar"]) + 1
    result = classify(parent, child, _rows((a["block_id"], "good")), parent_draft_id="p1")
    assert result["rows"] == []
    dropped = result["report"]["dropped"]
    assert len(dropped) == 1
    assert dropped[0]["target"] == a["block_id"]
    assert dropped[0]["reason"] == REASON_RECIPE_CHANGED

    # A LOCKED good still carries (the lock pinned the recipe by contract).
    result = classify(
        parent, child, _rows((a["block_id"], "lock"), (a["block_id"], "good")), parent_draft_id="p1"
    )
    assert sorted(r["verdict"] for r in result["rows"]) == ["good", "lock"]
