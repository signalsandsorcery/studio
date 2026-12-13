"""Phase 4 — locks + feedback + LLM remix/restyle: disposition→tile mapping,
the redesign flow (mock LLM), route branching, and back-compat dispatch."""
import uuid
from unittest.mock import MagicMock, patch

import pytest

from app.services.arranger import matrix_llm
from tests.test_arranger_matrix_llm import _no_quota_check, _settings

MATRIX_CONTRACT = {
    "contract_version": "arrangement/0",
    "blocks": [
        {"block_id": "blk_01", "kind": "section", "form_role": "intro"},
        {"block_id": "blk_02", "kind": "blend"},
        {"block_id": "blk_03", "kind": "section", "form_role": "drop"},
        {"block_id": "blk_04", "kind": "section", "form_role": "outro"},
    ],
    "plan": {"matrix": {"sections": [], "grid": {}}},
}


def test_locked_and_reroll_section_mapping():
    locked, reroll = matrix_llm._locked_and_reroll_sections(
        MATRIX_CONTRACT,
        {"blk_01": "lock", "blk_03": "reroll", "blk_04": "keep"},
    )
    assert locked == [1]
    assert reroll == [2]  # blk_03 is the SECOND section tile

    # A locked blend pins both neighbors; a bad blend rerolls both.
    locked, reroll = matrix_llm._locked_and_reroll_sections(
        MATRIX_CONTRACT, {"blk_02": "lock"}
    )
    assert locked == [1, 2]
    locked, reroll = matrix_llm._locked_and_reroll_sections(
        MATRIX_CONTRACT, {"blk_02": "reroll"}
    )
    assert reroll == [1, 2]


def test_redesign_contract_happy_path_pins_locks():
    db = MagicMock()
    db.get.return_value = None
    lowered = {
        "contract_version": "arrangement/0",
        "blocks": [{"block_id": "blk_01", "kind": "section"}],
        "plan": {"matrix": {"sections": [], "grid": {}}},
    }
    with _settings(), _no_quota_check() as bill, patch.object(
        matrix_llm, "run_brain_raw",
        side_effect=[{"prompt": "redesign"}, lowered],
    ) as brain, patch.object(
        matrix_llm, "_call_gemini",
        return_value=('{"sections": [], "grid": {}}', 500),
    ):
        contract = matrix_llm.redesign_contract(
            {"m": 1}, "hash", 7, {"sections": [], "grid": {}},
            kind="remix", style="heavy", feedback=["user marked X BAD"],
            locked_sections=[1], reroll_sections=[2],
            instruction=None, parent_draft_id="p1", db=db, user_id="u",
        )
    assert contract["plan"]["edit"]["kind"] == "remix"
    assert contract["plan"]["edit"]["locked_sections"] == [1]
    prompt_call = brain.call_args_list[0].args[0]
    assert prompt_call["mode"] == "redesign-prompt"
    assert prompt_call["locked_sections"] == [1]
    assert prompt_call["feedback"] == ["user marked X BAD"]
    lower_call = brain.call_args_list[1].args[0]
    assert lower_call["locks"] == {"baseline": {"sections": [], "grid": {}}, "sections": [1]}
    bill.assert_called_once_with(db, "u", 500)


def test_lowering_rejection_quotes_the_validator_in_the_retry_prompt():
    """enforceLocks' stderr must reach the model on retry — 'rejected' alone
    made Gemini repeat the same violation; its exact words make attempt 2 a
    targeted correction."""
    db = MagicMock()
    db.get.return_value = None
    lowered = {
        "contract_version": "arrangement/0",
        "blocks": [{"block_id": "blk_01", "kind": "section"}],
        "plan": {"matrix": {"sections": [], "grid": {}}},
    }
    violation = "locked section 5 does not exist: the arrangement has 4 sections"
    calls = {"n": 0}

    def fake_brain(payload, errors=None):
        if payload["mode"] == "redesign-prompt":
            return {"prompt": "redesign"}
        calls["n"] += 1
        if calls["n"] == 1:
            if errors is not None:
                errors.append(violation)
            return None
        return lowered

    prompts = []

    def fake_gemini(prompt, **_kw):
        prompts.append(prompt)
        return '{"sections": [], "grid": {}}', 10

    with _settings(), _no_quota_check(), patch.object(
        matrix_llm, "run_brain_raw", side_effect=fake_brain
    ), patch.object(matrix_llm, "_call_gemini", side_effect=fake_gemini):
        contract = matrix_llm.redesign_contract(
            {"m": 1}, "hash", 7, {"sections": [], "grid": {}},
            kind="remix", style=None, feedback=None,
            locked_sections=[5], reroll_sections=None,
            instruction=None, parent_draft_id="p1", db=db, user_id="u",
        )
    assert contract is lowered
    assert len(prompts) == 2
    assert "the validator said: " + violation in prompts[1]


def test_redesign_contract_raises_loudly_on_exhaustion():
    db = MagicMock()
    db.get.return_value = None
    with _settings(), _no_quota_check(), patch.object(
        matrix_llm, "run_brain_raw",
        side_effect=[{"prompt": "p"}, None, None],
    ), patch.object(
        matrix_llm, "_call_gemini", return_value=('{"sections": []}', 10)
    ):
        with pytest.raises(matrix_llm.ArrangerEditError, match="could not complete"):
            matrix_llm.redesign_contract(
                {}, "h", 1, {}, kind="redesign", style=None, feedback=None,
                locked_sections=None, reroll_sections=None, instruction=None,
                parent_draft_id=None, db=db, user_id="u",
            )


def test_apply_edit_set_style_escalates_to_redesign():
    """A set_style op reroutes the whole edit to redesign_contract — the
    op's NEW style wins (not the parent's), locks pass through."""
    db = MagicMock()
    db.get.return_value = None
    sentinel = {"contract_version": "arrangement/0", "blocks": [{}]}
    with _settings(), _no_quota_check(), patch.object(
        matrix_llm, "run_brain_raw", return_value={"prompt": "edit this"}
    ), patch.object(
        matrix_llm,
        "_call_gemini",
        return_value=(
            '{"ops": [{"op": "set_style", "style": "hard beat heavy mix"}]}',
            80,
        ),
    ), patch.object(
        matrix_llm, "redesign_contract", return_value=sentinel
    ) as redesign:
        contract = matrix_llm.apply_edit(
            {"m": 1}, "hash", 7, {"sections": [], "grid": {}},
            "make it a hard beat heavy mix", "parent-1", db, "u",
            locked_sections=[2], style="old moody style",
        )
    assert contract is sentinel
    kwargs = redesign.call_args.kwargs
    assert kwargs["kind"] == "redesign"
    assert kwargs["style"] == "hard beat heavy mix"
    assert kwargs["locked_sections"] == [2]
    assert kwargs["instruction"] == "make it a hard beat heavy mix"


def test_apply_edit_forwards_parent_style_to_lowering():
    db = MagicMock()
    db.get.return_value = None
    lowered = {
        "contract_version": "arrangement/0",
        "blocks": [{"block_id": "blk_01", "kind": "section"}],
        "plan": {},
    }
    with _settings(), _no_quota_check(), patch.object(
        matrix_llm, "run_brain_raw",
        side_effect=[{"prompt": "p"}, lowered],
    ) as brain, patch.object(
        matrix_llm, "_call_gemini",
        return_value=('{"ops": [{"op": "set_gain", "layer": "L01", "db": -3}]}', 10),
    ):
        matrix_llm.apply_edit(
            {}, "h", 1, {}, "quieter", None, db, "u", style="sparse and moody"
        )
    assert brain.call_args_list[1].args[0]["style"] == "sparse and moody"


def test_blend_lock_tiles_clamped_to_real_sections():
    """Leading/trailing blend verdicts must never emit tile 0 or S+1 — an
    out-of-range locked index makes enforceLocks reject every attempt."""
    contract = {
        "blocks": [
            {"block_id": "blk_01", "kind": "blend"},  # leading blend
            {"block_id": "blk_02", "kind": "section"},
            {"block_id": "blk_03", "kind": "section"},
            {"block_id": "blk_04", "kind": "blend"},  # trailing blend
        ]
    }
    locked, reroll = matrix_llm._locked_and_reroll_sections(
        contract, {"blk_01": "lock", "blk_04": "reroll"}
    )
    assert locked == [1]  # leading blend pins only its real neighbor
    assert reroll == [2]  # trailing blend rerolls only its real neighbor


def test_feedback_lines_include_seam_verdicts(monkeypatch):
    contract = {
        "blocks": [
            {"block_id": "blk_01", "kind": "section", "section_handle": "A1", "form_role": "intro"},
            {"block_id": "blk_02", "kind": "section", "section_handle": "B1", "form_role": "drop"},
            {"block_id": "blk_03", "kind": "section", "section_handle": "A2", "form_role": "outro"},
        ]
    }
    events = [
        {"block_id": "seam_01", "verdict": "bad"},
        {"block_id": "seam_02", "verdict": "good"},
        {"block_id": "seam_01", "verdict": "bad"},
        {"block_id": "seam_99", "verdict": "bad"},  # out of range — ignored
    ]
    db = MagicMock()
    db.get.return_value = None
    with patch.object(matrix_llm, "feedback_event_dicts", return_value=events, create=True):
        monkeypatch.setattr(
            "app.services.arranger.remix_service.feedback_event_dicts",
            lambda *_a, **_k: events,
        )
        lines = matrix_llm._feedback_lines(
            db, contract, "0" * 8 + "-0000-0000-0000-" + "0" * 12
        )
    joined = " | ".join(lines)
    assert "user marked the A1→B1 transition BAD" in joined
    assert "user LIKED the B1→A2 transition" in joined
    assert "seam_99" not in joined


def test_sub_seam_verdicts_never_reroll_sections():
    """The invariant behind zone feedback: a thumbed-down section EDGE feeds
    the prompt, it must never fold into locked/reroll tile indices — that
    would redesign the body the user explicitly said they liked."""
    locked, reroll = matrix_llm._locked_and_reroll_sections(
        MATRIX_CONTRACT,
        {"seam_01:tail": "reroll", "seam_01:head": "reroll", "seam_01": "reroll"},
    )
    assert locked == []
    assert reroll == []


def test_feedback_lines_include_zone_verdicts(monkeypatch):
    """seam_NN:tail/:head verdicts speak about ONE section's edge — the line
    names the side, forbids body redesigns, and malformed or out-of-range
    zone ids are skipped without an exception."""
    contract = {
        "blocks": [
            {"block_id": "blk_01", "kind": "section", "section_handle": "A1", "form_role": "intro"},
            {"block_id": "blk_02", "kind": "section", "section_handle": "B1", "form_role": "drop"},
            {"block_id": "blk_03", "kind": "section", "section_handle": "A2", "form_role": "outro"},
        ]
    }
    events = [
        {"block_id": "seam_01:tail", "verdict": "bad"},
        {"block_id": "seam_02:head", "verdict": "good"},
        {"block_id": "seam_01", "verdict": "good"},      # whole-seam wording unchanged
        {"block_id": "seam_01:middle", "verdict": "bad"},  # bad grammar — ignored
        {"block_id": "seam_09:tail", "verdict": "bad"},    # out of range — ignored
    ]
    db = MagicMock()
    db.get.return_value = None
    monkeypatch.setattr(
        "app.services.arranger.remix_service.feedback_event_dicts",
        lambda *_a, **_k: events,
    )
    lines = matrix_llm._feedback_lines(
        db, contract, "0" * 8 + "-0000-0000-0000-" + "0" * 12
    )
    joined = " | ".join(lines)
    assert "user marked the END of A1" in joined
    assert "Do NOT redesign A1's body and do NOT change B1" in joined
    assert "user LIKED the start of A2 out of B1→A2" in joined
    assert "user LIKED the A1→B1 transition" in joined
    assert "middle" not in joined
    assert "seam_09" not in joined
