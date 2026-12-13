"""
LLM matrix arranger service — the worker-side Gemini call with
validate-and-repair. Every failure path must return None (the procedural
contract renders), billing must record actual tokens, and the repair loop
must feed the rejection reason back exactly once.
"""
from unittest.mock import MagicMock, patch

import pytest

from app.services.arranger import matrix_llm

VALID_CONTRACT = {
    "contract_version": "arrangement/0",
    "blocks": [{"block_id": "blk_01", "kind": "section"}],
    "plan": {"template_id": "llm-matrix-v1", "repairs": []},
    "generator": {"llm": {"mode": "matrix"}},
}

PROMPT_DOC = {"prompt": "arrange this", "layers": [], "sceneKeys": {}}


def _settings(enabled=True, key="k"):
    return patch.multiple(
        matrix_llm.settings, arranger_llm_enabled=enabled, gemini_api_key=key
    )


def _no_quota_check():
    """Quota pre-check hits the real DB models — neutralize it for unit tests."""
    return patch.object(matrix_llm, "_bill_user")


def test_disabled_returns_none_without_calls():
    with _settings(enabled=False), patch.object(matrix_llm, "run_brain_raw") as brain:
        assert matrix_llm.try_llm_matrix_contract({}, "h", 1, MagicMock(), "u") is None
        brain.assert_not_called()


def test_happy_path_returns_lowered_contract_and_bills():
    db = MagicMock()
    db.get.return_value = None  # quota pre-check: no user row → check skipped
    with _settings(), _no_quota_check() as bill, patch.object(
        matrix_llm, "run_brain_raw",
        side_effect=[PROMPT_DOC, VALID_CONTRACT],
    ) as brain, patch.object(
        matrix_llm, "_call_gemini", return_value=('{"sections": [], "grid": {}}', 321)
    ) as gem:
        contract = matrix_llm.try_llm_matrix_contract(
            {"m": 1}, "hash", 7, db, "u", style="sparse and moody"
        )
    assert contract == VALID_CONTRACT
    assert gem.call_count == 1
    prompt_call = brain.call_args_list[0].args[0]
    assert prompt_call["style"] == "sparse and moody"
    lower_call = brain.call_args_list[1].args[0]
    assert lower_call["mode"] == "lower-matrix"
    assert lower_call["style"] == "sparse and moody"
    assert lower_call["seed"] == 7
    assert lower_call["llm_info"]["mode"] == "matrix"
    bill.assert_called_once_with(db, "u", 321)


def test_bad_json_then_valid_uses_repair_loop():
    db = MagicMock()
    db.get.return_value = None
    with _settings(), _no_quota_check() as bill, patch.object(
        matrix_llm, "run_brain_raw",
        side_effect=[PROMPT_DOC, VALID_CONTRACT],
    ), patch.object(
        matrix_llm, "_call_gemini",
        side_effect=[("not json {", 100), ('{"sections": [], "grid": {}}', 200)],
    ) as gem:
        contract = matrix_llm.try_llm_matrix_contract({}, "h", 1, db, "u")
    assert contract == VALID_CONTRACT
    assert gem.call_count == 2
    # The retry prompt carries the rejection reason.
    assert "previous response was rejected" in gem.call_args_list[1].args[0]
    bill.assert_called_once_with(db, "u", 300)


def test_gemini_failure_returns_none():
    db = MagicMock()
    db.get.return_value = None
    with _settings(), _no_quota_check(), patch.object(
        matrix_llm, "run_brain_raw", return_value=PROMPT_DOC
    ), patch.object(matrix_llm, "_call_gemini", side_effect=RuntimeError("boom")):
        assert matrix_llm.try_llm_matrix_contract({}, "h", 1, db, "u") is None


def test_unlowerable_matrix_exhausts_attempts_and_returns_none():
    db = MagicMock()
    db.get.return_value = None
    with _settings(), _no_quota_check() as bill, patch.object(
        matrix_llm, "run_brain_raw",
        side_effect=[PROMPT_DOC, None, None],  # prompt, then two failed lowers
    ), patch.object(
        matrix_llm, "_call_gemini", return_value=('{"sections": [], "grid": {}}', 50)
    ) as gem:
        assert matrix_llm.try_llm_matrix_contract({}, "h", 1, db, "u") is None
    assert gem.call_count == 2
    bill.assert_called_once_with(db, "u", 100)


def test_missing_prompt_returns_none():
    with _settings(), patch.object(matrix_llm, "run_brain_raw", return_value=None):
        assert matrix_llm.try_llm_matrix_contract({}, "h", 1, MagicMock(), "u") is None


def test_fence_stripping():
    assert matrix_llm._strip_fences('```json\n{"a": 1}\n```') == '{"a": 1}'
    assert matrix_llm._strip_fences('{"a": 1}') == '{"a": 1}'


EDIT_CONTRACT = {
    "contract_version": "arrangement/0",
    "blocks": [{"block_id": "blk_01", "kind": "section"}],
    "plan": {"matrix": {"sections": [], "grid": {}}, "edit": {"ops": []}},
}


def test_apply_edit_happy_path():
    db = MagicMock()
    db.get.return_value = None
    with _settings(), _no_quota_check() as bill, patch.object(
        matrix_llm, "run_brain_raw",
        side_effect=[{"prompt": "edit this"}, EDIT_CONTRACT],
    ) as brain, patch.object(
        matrix_llm, "_call_gemini",
        return_value=('{"ops": [{"op": "set_gain", "layer": "L01", "db": -3}]}', 150),
    ) as gem:
        contract = matrix_llm.apply_edit(
            {"m": 1}, "hash", 7, {"sections": [], "grid": {}},
            "quieter kick", "parent-1", db, "u",
        )
    assert contract == EDIT_CONTRACT
    apply_call = brain.call_args_list[1].args[0]
    assert apply_call["mode"] == "apply-ops"
    assert apply_call["ops"] == [{"op": "set_gain", "layer": "L01", "db": -3}]
    assert apply_call["instruction"] == "quieter kick"
    assert apply_call["parent_draft_id"] == "parent-1"
    assert gem.call_args.kwargs.get("model") == matrix_llm.settings.arranger_edit_model
    bill.assert_called_once_with(db, "u", 150)


def test_apply_edit_raises_loudly_when_ops_never_apply():
    db = MagicMock()
    db.get.return_value = None
    with _settings(), _no_quota_check(), patch.object(
        matrix_llm, "run_brain_raw",
        side_effect=[{"prompt": "p"}, None, None],
    ), patch.object(
        matrix_llm, "_call_gemini", return_value=('{"ops": [{"op": "x"}]}', 10)
    ):
        with pytest.raises(matrix_llm.ArrangerEditError, match="could not apply"):
            matrix_llm.apply_edit({}, "h", 1, {}, "do a thing", None, db, "u")


def test_apply_edit_raises_on_llm_failure():
    db = MagicMock()
    db.get.return_value = None
    with _settings(), _no_quota_check(), patch.object(
        matrix_llm, "run_brain_raw", return_value={"prompt": "p"}
    ), patch.object(matrix_llm, "_call_gemini", side_effect=RuntimeError("net down")):
        with pytest.raises(matrix_llm.ArrangerEditError, match="unreachable"):
            matrix_llm.apply_edit({}, "h", 1, {}, "do a thing", None, db, "u")
