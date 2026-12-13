"""Theme brief (brain-0.18.0): the artist's per-scene tiers / pins / order.

Route: PUT /projects/{id}/brief validates against the latest sealed
manifest and replaces the brief whole; GET /projects/{id} returns it next to
the manifest's scenes (letters matching the section handles). Plumbing: the
brief rides every brain payload — generate, refresh, matrix-prompt,
lower-matrix, redesign-prompt, apply-ops — and the LLM loops retry ONCE on
plan.soft_violations before accepting the draft with them recorded.
"""
import uuid
from unittest.mock import MagicMock, patch

import pytest

from app.auth import get_current_user_claims
from app.main import app
from app.models.arranger import Draft, Project
from app.models.user import User
from app.services.arranger import generator_bridge, matrix_llm
from app.services.arranger.storage import blob_key, get_storage
from tests.arranger_fixtures import FakeStorage, make_manifest
from tests.test_arranger_matrix_llm import PROMPT_DOC, _no_quota_check, _settings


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


def _sealed_project(arranger_client, fake_storage, db) -> dict:
    plan = arranger_client.post(
        "/v1/arranger/bundles",
        json={"document_id": "doc-brief", "title": "T", "manifest": make_manifest()},
    ).json()
    user = db.query(User).filter(User.clerk_user_id == "test_clerk_user_123").first()
    for f in make_manifest()["files"]:
        fake_storage.objects[blob_key(str(user.id), plan["project_id"], f["sha256"])] = f["size_bytes"]
    arranger_client.post(f"/v1/arranger/bundles/{plan['bundle_id']}/finalize")
    return plan


BRIEF = {
    "themes": [
        {"scene_id": "sc_a", "priority": "support", "placement": "open"},
        {"scene_id": "sc_b", "priority": "lead", "note": "  the hook  "},
    ]
}


# --- routes ------------------------------------------------------------------


def test_project_detail_lists_scenes_with_letters_and_a_null_brief(arranger_client, fake_storage, db):
    plan = _sealed_project(arranger_client, fake_storage, db)
    detail = arranger_client.get(f"/v1/arranger/projects/{plan['project_id']}").json()
    assert detail["brief"] is None
    assert detail["scenes"] == [
        {"scene_id": "sc_a", "name": "SC_A", "key": None, "bars": 8, "letter": "A"},
        {"scene_id": "sc_b", "name": "SC_B", "key": None, "bars": 8, "letter": "B"},
    ]


def test_put_brief_round_trips_normalized(arranger_client, fake_storage, db):
    plan = _sealed_project(arranger_client, fake_storage, db)
    resp = arranger_client.put(f"/v1/arranger/projects/{plan['project_id']}/brief", json=BRIEF)
    assert resp.status_code == 200, resp.text
    brief = resp.json()["brief"]
    assert brief["themes"] == [
        {"scene_id": "sc_a", "priority": "support", "placement": "open"},
        {"scene_id": "sc_b", "priority": "lead", "note": "the hook"},
    ]
    assert brief["updated_at"]
    detail = arranger_client.get(f"/v1/arranger/projects/{plan['project_id']}").json()
    assert detail["brief"]["themes"] == brief["themes"]

    # Empty list clears it.
    cleared = arranger_client.put(
        f"/v1/arranger/projects/{plan['project_id']}/brief", json={"themes": []}
    )
    assert cleared.status_code == 200
    assert cleared.json()["brief"] is None
    assert db.get(Project, uuid.UUID(plan["project_id"])).brief is None


@pytest.mark.parametrize(
    "themes, error",
    [
        ([{"scene_id": "sc_zzz", "priority": "lead"}], "unknown_scene"),
        ([{"scene_id": "sc_a"}, {"scene_id": "sc_a"}], "duplicate_scene"),
        (
            [{"scene_id": "sc_a", "placement": "open"}, {"scene_id": "sc_b", "placement": "open"}],
            "duplicate_placement",
        ),
    ],
)
def test_put_brief_rejects_bad_briefs(arranger_client, fake_storage, db, themes, error):
    plan = _sealed_project(arranger_client, fake_storage, db)
    resp = arranger_client.put(
        f"/v1/arranger/projects/{plan['project_id']}/brief", json={"themes": themes}
    )
    assert resp.status_code == 422
    assert resp.json()["detail"]["error"] == error


def test_put_brief_rejects_bad_tier_and_long_note(arranger_client, fake_storage, db):
    plan = _sealed_project(arranger_client, fake_storage, db)
    bad_tier = arranger_client.put(
        f"/v1/arranger/projects/{plan['project_id']}/brief",
        json={"themes": [{"scene_id": "sc_a", "priority": "hero"}]},
    )
    assert bad_tier.status_code == 422
    long_note = arranger_client.put(
        f"/v1/arranger/projects/{plan['project_id']}/brief",
        json={"themes": [{"scene_id": "sc_a", "note": "x" * 121}]},
    )
    assert long_note.status_code == 422


def test_put_brief_needs_a_sealed_push(arranger_client, db):
    plan = arranger_client.post(
        "/v1/arranger/bundles",
        json={"document_id": "doc-unsealed", "title": "T", "manifest": make_manifest()},
    ).json()
    resp = arranger_client.put(f"/v1/arranger/projects/{plan['project_id']}/brief", json=BRIEF)
    assert resp.status_code == 409
    assert resp.json()["detail"]["error"] == "no_sealed_bundle"


def test_brief_is_user_scoped(arranger_client, fake_storage, db):
    plan = _sealed_project(arranger_client, fake_storage, db)
    app.dependency_overrides[get_current_user_claims] = lambda: {
        "sub": "someone_else",
        "email": "other@example.com",
    }
    try:
        resp = arranger_client.put(f"/v1/arranger/projects/{plan['project_id']}/brief", json=BRIEF)
        assert resp.status_code == 404
    finally:
        app.dependency_overrides[get_current_user_claims] = lambda: {
            "sub": "test_clerk_user_123",
            "email": "test@example.com",
        }


# --- plumbing: the brief reaches the brain ------------------------------------


def test_create_draft_passes_the_brief_to_generate(arranger_client, fake_storage, db):
    plan = _sealed_project(arranger_client, fake_storage, db)
    arranger_client.put(f"/v1/arranger/projects/{plan['project_id']}/brief", json=BRIEF)
    seen = {}

    def fake_run_brain(payload):
        seen.update(payload)
        return None  # flat fallback renders; we only care about the payload

    with patch.object(generator_bridge, "_run_brain", side_effect=fake_run_brain):
        resp = arranger_client.post(
            f"/v1/arranger/projects/{plan['project_id']}/drafts", json={"seed": 3}
        )
    assert resp.status_code == 202
    assert seen["mode"] == "generate"
    assert seen["brief"]["themes"][1] == {"scene_id": "sc_b", "priority": "lead", "note": "the hook"}


def test_create_draft_omits_the_brief_key_when_unset(arranger_client, fake_storage, db):
    plan = _sealed_project(arranger_client, fake_storage, db)
    seen = {}
    with patch.object(generator_bridge, "_run_brain", side_effect=lambda p: seen.update(p)):
        arranger_client.post(f"/v1/arranger/projects/{plan['project_id']}/drafts", json={"seed": 3})
    assert "brief" not in seen  # byte-identical brain input for brief-less projects


def test_llm_matrix_flow_forwards_brief_and_priors_to_prompt_and_lowering():
    db = MagicMock()
    db.get.return_value = None
    lowered = {
        "contract_version": "arrangement/0",
        "blocks": [{"block_id": "blk_01", "kind": "section"}],
        "plan": {"matrix": {}},
    }
    brief = {"themes": [{"scene_id": "sc_b", "priority": "lead"}]}
    priors = {"hash": "abc", "cells": {}}
    with _settings(), _no_quota_check(), patch.object(
        matrix_llm, "run_brain_raw", side_effect=[PROMPT_DOC, lowered]
    ) as brain, patch.object(
        matrix_llm, "_call_gemini", return_value=('{"sections": [], "grid": {}}', 100)
    ):
        contract = matrix_llm.try_llm_matrix_contract(
            {"m": 1}, "hash", 7, db, "u", style=None, brief=brief, priors=priors
        )
    assert contract is lowered
    prompt_call = brain.call_args_list[0].args[0]
    assert prompt_call["mode"] == "matrix-prompt"
    assert prompt_call["brief"] == brief
    lower_call = brain.call_args_list[1].args[0]
    assert lower_call["brief"] == brief
    assert lower_call["priors"] == priors


def test_llm_matrix_flow_retries_once_on_brief_violations_then_accepts():
    """A lowerable draft that ignores the brief is asked again with the
    validator's sentences; if the second try still violates, it ships with
    the violations recorded rather than falling back to procedural."""
    db = MagicMock()
    db.get.return_value = None
    violating = {
        "contract_version": "arrangement/0",
        "blocks": [{"block_id": "blk_01", "kind": "section"}],
        "plan": {"soft_violations": ['lead theme S2 "hook" has 8 of 96 bars (needs at least 24)']},
    }
    prompts = []

    def fake_gemini(prompt, model=None):
        prompts.append(prompt)
        return '{"sections": [], "grid": {}}', 100

    with _settings(), _no_quota_check(), patch.object(
        matrix_llm, "run_brain_raw", side_effect=[PROMPT_DOC, violating, violating]
    ), patch.object(matrix_llm, "_call_gemini", side_effect=fake_gemini):
        contract = matrix_llm.try_llm_matrix_contract(
            {"m": 1}, "hash", 7, db, "u", brief={"themes": [{"scene_id": "sc_b", "priority": "lead"}]}
        )
    assert contract is violating
    assert len(prompts) == 2
    assert "ignored the THEME BRIEF" in prompts[1]
    assert 'lead theme S2 "hook" has 8 of 96 bars' in prompts[1]
    assert "THEME BRIEF" not in prompts[0]


def test_redesign_forwards_brief_and_always_sends_the_baseline():
    db = MagicMock()
    db.get.return_value = None
    lowered = {
        "contract_version": "arrangement/0",
        "blocks": [{"block_id": "blk_01", "kind": "section"}],
        "plan": {"matrix": {"sections": [], "grid": {}}},
    }
    brief = {"themes": [{"scene_id": "sc_a", "priority": "accent"}]}
    parent_matrix = {"sections": [{"label": "a", "scene": "S1", "bars": 8}], "grid": {"L01": "1" * 8}}
    with _settings(), _no_quota_check(), patch.object(
        matrix_llm, "run_brain_raw", side_effect=[{"prompt": "redesign"}, lowered]
    ) as brain, patch.object(
        matrix_llm, "_call_gemini", return_value=('{"sections": [], "grid": {}}', 500)
    ):
        matrix_llm.redesign_contract(
            {"m": 1}, "hash", 7, parent_matrix,
            kind="remix", style=None, feedback=None,
            locked_sections=None, reroll_sections=[1],
            instruction=None, parent_draft_id="p1", db=db, user_id="u", brief=brief,
        )
    prompt_call = brain.call_args_list[0].args[0]
    assert prompt_call["brief"] == brief
    lower_call = brain.call_args_list[1].args[0]
    assert lower_call["brief"] == brief
    # No locks, yet the baseline rides along (mix-state carry + unchanged-BAD check).
    assert lower_call["locks"] == {"baseline": parent_matrix, "sections": []}
    assert lower_call["reroll_sections"] == [1]


def test_redesign_retries_when_a_bad_section_came_back_unchanged():
    db = MagicMock()
    db.get.return_value = None
    unchanged = {
        "contract_version": "arrangement/0",
        "blocks": [{"block_id": "blk_01", "kind": "section"}],
        "plan": {"soft_violations": ["section A1 (1) was marked BAD but came back unchanged — change it"]},
    }
    fixed = {
        "contract_version": "arrangement/0",
        "blocks": [{"block_id": "blk_01", "kind": "section"}],
        "plan": {},
    }
    prompts = []

    def fake_gemini(prompt, model=None):
        prompts.append(prompt)
        return '{"sections": [], "grid": {}}', 100

    with _settings(), _no_quota_check() as bill, patch.object(
        matrix_llm, "run_brain_raw", side_effect=[{"prompt": "redesign"}, unchanged, fixed]
    ), patch.object(matrix_llm, "_call_gemini", side_effect=fake_gemini):
        contract = matrix_llm.redesign_contract(
            {"m": 1}, "hash", 7, {"sections": [], "grid": {}},
            kind="remix", style=None, feedback=None,
            locked_sections=None, reroll_sections=[1],
            instruction=None, parent_draft_id="p1", db=db, user_id="u",
        )
    assert contract is fixed
    assert len(prompts) == 2
    assert "came back unchanged" in prompts[1]
    bill.assert_called_once_with(db, "u", 200)  # both attempts billed


def test_apply_edit_forwards_brief_to_apply_ops():
    db = MagicMock()
    db.get.return_value = None
    lowered = {
        "contract_version": "arrangement/0",
        "blocks": [{"block_id": "blk_01", "kind": "section"}],
        "plan": {},
    }
    brief = {"themes": [{"scene_id": "sc_a", "priority": "lead"}]}
    with _settings(), _no_quota_check(), patch.object(
        matrix_llm, "run_brain_raw", side_effect=[{"prompt": "edit"}, lowered]
    ) as brain, patch.object(
        matrix_llm, "_call_gemini",
        return_value=('{"ops": [{"op": "set_gain", "layer": "L01", "db": -3}]}', 50),
    ):
        matrix_llm.apply_edit(
            {"m": 1}, "hash", 7, {"sections": [], "grid": {}},
            "hats down", "p1", db, "u", brief=brief,
        )
    apply_call = brain.call_args_list[1].args[0]
    assert apply_call["mode"] == "apply-ops"
    assert apply_call["brief"] == brief


def test_worker_reads_the_brief_from_the_project(arranger_client, fake_storage, db, monkeypatch, tmp_path):
    """The brief that counts is the one the artist has when the remix RUNS —
    read at worker time, like the locks, and handed to the redesign."""
    from tests.test_arranger_worker_dispatch import _ready_matrix_parent, _stub_pipeline
    from app.worker import render as render_mod
    from app.models.arranger import Arrangement, RenderJob
    import copy

    parent = _ready_matrix_parent(arranger_client, fake_storage, db)
    project_id = db.get(Arrangement, parent.arrangement_id).project_id
    arranger_client.put(f"/v1/arranger/projects/{project_id}/brief", json=BRIEF)
    body = arranger_client.post(f"/v1/arranger/drafts/{parent.id}/remix").json()
    child = db.get(Draft, uuid.UUID(body["draft_id"]))
    job = db.query(RenderJob).filter(RenderJob.draft_id == child.id).one()
    seen = {}

    def fake_redesign(manifest, bundle_hash, seed, matrix, **kwargs):
        seen.update(kwargs)
        return copy.deepcopy(parent.contract)

    monkeypatch.setattr("app.services.arranger.matrix_llm.redesign_contract", fake_redesign)
    _stub_pipeline(monkeypatch, tmp_path)
    render_mod.render_draft(db, fake_storage, job, child)
    assert seen["kind"] == "remix"
    assert seen["brief"]["themes"][1]["priority"] == "lead"
