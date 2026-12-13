"""The song's pickup bars (S-385, contract 0.14.0) on the gateway.

- The edge guard knows `set_pickup_bars` and a doc's `pickupBars`, exactly as
  the engine's normPickupBars (absent, null or 0 = none; else 1 … 64), never
  stricter.
- The engine lowers the pickup into a block of its own (`lowered.pickup`,
  outside `lowered.blocks`; the contract's first block, block_id "pickup")
  made of the lane fields the render compiler already plays: no compiler
  change. lowered_problems checks that block like every other, and the
  literal `pickup` golden pins the compiled plan (test_arranger_contract_parity).
"""
import copy
import json

import pytest

from app.services.arranger import contract_bridge as cb
from app.services.arranger import sync_validation as sv
from tests.test_arranger_clips import COMPILER_LANE_KEYS, FIXTURES, _engine_or_skip, _ids, _refused_ids
from tests.test_arranger_contract_parity import LITERAL, _summary

CATALOG = {
    "scenes": [{"id": "sc_a", "name": "A", "loopBars": 4, "meter": "4/4"}],
    "tracks": [{"id": "t_kick", "homeSceneId": "sc_a", "stemRef": "t_kick"}],
}
SETUP = [
    {"op": "create_arrangement", "arrangementId": "arr", "projectId": "p", "name": "n"},
    {"op": "insert_instance", "instanceId": "i1", "orderKey": "a0",
     "newVariant": {"variantId": "v1", "sceneId": "sc_a"}},
    {"op": "set_layer_play", "variantId": "v1", "trackId": "t_kick", "play": "on"},
]


def _pickup(**fields):
    return {"op": "set_pickup_bars", **fields}


def _apply(engine, ops):
    try:
        return engine.apply(None, SETUP + ops, CATALOG)
    except cb.ContractEngineError:
        return None


def _engine_accepts(engine, op):
    out = _apply(engine, [op])
    return out is not None and not out["dropped"]


def _literal(name, file):
    return json.loads((FIXTURES / "literal" / name / file).read_text())


# ---------------------------------------------------------------------------
# The op
# ---------------------------------------------------------------------------

OPS_ACCEPTED = [
    _pickup(pickupBars=1),
    _pickup(pickupBars=3),
    _pickup(pickupBars=64),
    _pickup(pickupBars=None),  # clears
    _pickup(pickupBars=0),  # clears, as in the engine
    _pickup(),  # absent: the engine reads op.pickupBars ?? null, a clear
    _pickup(pickupBars=2, futureField=1),  # unknown keys pass
]

OPS_REFUSED = [
    (_pickup(pickupBars=65), "pickupBars: must be a whole number of bars"),
    (_pickup(pickupBars=-1), "pickupBars: must be a whole number of bars"),
    (_pickup(pickupBars=1.5), "pickupBars: must be a whole number of bars"),
    (_pickup(pickupBars="2"), "pickupBars: must be a whole number of bars"),
    (_pickup(pickupBars=True), "pickupBars: must be a whole number of bars"),
    (_pickup(pickupBars=[2]), "pickupBars: must be a whole number of bars"),
]


def test_set_pickup_bars_is_a_known_op_and_not_a_lifecycle_one():
    assert "set_pickup_bars" in sv.KNOWN_OPS
    assert "set_pickup_bars" not in sv.LIFECYCLE_OPS
    assert sv.MAX_PICKUP_BARS == 64


@pytest.mark.parametrize("op", OPS_ACCEPTED, ids=_ids(OPS_ACCEPTED))
def test_the_guard_accepts_these_pickup_ops(op):
    assert sv._op_problems(op, 0) == []


@pytest.mark.parametrize("op,needle", OPS_REFUSED, ids=_refused_ids(OPS_REFUSED))
def test_the_guard_refuses_these_pickup_ops(op, needle):
    problems = sv._op_problems(op, 0)
    assert any(needle in p for p in problems), problems


@pytest.mark.parametrize("op", OPS_ACCEPTED, ids=_ids(OPS_ACCEPTED))
def test_the_engine_accepts_every_pickup_op_the_guard_accepts(op):
    assert _engine_accepts(_engine_or_skip(), op)


@pytest.mark.parametrize("op,_needle", OPS_REFUSED, ids=_refused_ids(OPS_REFUSED))
def test_the_engine_refuses_every_pickup_op_the_guard_refuses(op, _needle):
    assert not _engine_accepts(_engine_or_skip(), op)


def test_the_engine_stores_a_setting_and_drops_a_clear():
    engine = _engine_or_skip()
    assert _apply(engine, [_pickup(pickupBars=2)])["doc"]["pickupBars"] == 2
    for clear in (None, 0):
        out = _apply(engine, [_pickup(pickupBars=2), _pickup(pickupBars=clear)])
        assert "pickupBars" not in out["doc"]
    assert "pickupBars" not in _apply(engine, [_pickup(pickupBars=2), _pickup()])["doc"]


def test_stems_before_ops_a_pickup_names_no_track():
    """Only layers already sounding at the first section's downbeat carry
    back into the pickup, and those already name their tracks."""
    assert sv.missing_stem_tracks_in_ops([_pickup(pickupBars=4)], {"tracks": []}) == []


def test_the_literal_pickup_op_log_carries_the_op_and_passes():
    ops = [op for op in _literal("pickup", "ops.json") if op.get("op") not in sv.LIFECYCLE_OPS]
    sv.validate_ops(ops)
    assert any(op["op"] == "set_pickup_bars" for op in ops)


def test_create_arrangement_stays_refused_on_the_ops_endpoint_pickup_or_not():
    """A lineage is created by its first sync (a doc), so create_arrangement's
    pickupBars only ever reaches the gateway inside that doc."""
    op = {"op": "create_arrangement", "arrangementId": "a", "projectId": "p", "name": "n", "pickupBars": 2}
    assert any("not accepted here" in p for p in sv._op_problems(op, 0))


# ---------------------------------------------------------------------------
# A doc's pickupBars
# ---------------------------------------------------------------------------

def _doc(engine):
    return _apply(engine, [_pickup(pickupBars=2)])["doc"]


DOC_ACCEPTED = [None, 0, 1, 64]
DOC_REFUSED = [65, -1, 2.5, "2", True, {"bars": 2}]


@pytest.mark.parametrize("value", DOC_ACCEPTED)
def test_the_doc_guard_and_the_engine_accept_these_pickup_bars(value):
    engine = _engine_or_skip()
    doc = _doc(engine)
    doc["pickupBars"] = value
    sv.validate_doc_input(doc)
    assert engine.validate_doc(doc) == []


@pytest.mark.parametrize("value", DOC_REFUSED, ids=[json.dumps(v) for v in DOC_REFUSED])
def test_the_doc_guard_and_the_engine_refuse_these_pickup_bars(value):
    engine = _engine_or_skip()
    doc = _doc(engine)
    doc["pickupBars"] = value
    with pytest.raises(sv.SyncInputError) as exc:
        sv.validate_doc_input(doc)
    assert any("doc.pickupBars" in p for p in exc.value.problems)
    assert any("pickupBars" in p for p in engine.validate_doc(doc))


def test_a_doc_without_pickup_bars_still_passes():
    engine = _engine_or_skip()
    doc = _doc(engine)
    del doc["pickupBars"]
    sv.validate_doc_input(doc)


def test_the_engines_own_pickup_doc_passes_the_doc_guard():
    engine = _engine_or_skip()
    out = engine.apply(None, _literal("pickup", "ops.json"), json.loads((FIXTURES / "literal" / "catalog.json").read_text()))
    assert out["dropped"] == []
    assert out["doc"]["pickupBars"] == 3
    sv.validate_doc_input(out["doc"])


# ---------------------------------------------------------------------------
# Lowering: the pickup block, the lowered check, the compiler golden
# ---------------------------------------------------------------------------

def test_the_pickup_lowers_to_its_own_block_outside_blocks_and_first_in_the_contract():
    lowered = _literal("pickup", "lowered.json")
    contract = _literal("pickup", "contract.json")
    pickup = lowered["pickup"]
    assert pickup["bars"] == 3 and pickup["block"]["block_id"] == "pickup"
    assert all(b["block_id"] != "pickup" for b in lowered["blocks"])
    assert contract["blocks"][0] == pickup["block"]
    assert [b["block_id"] for b in contract["blocks"][1:]] == [b["block_id"] for b in lowered["blocks"]]


def test_the_pickup_block_uses_only_lane_fields_the_compiler_already_plays():
    block = _literal("pickup", "lowered.json")["pickup"]["block"]
    keys = {k for lane in block["lanes"] for k in lane}
    assert keys <= COMPILER_LANE_KEYS, sorted(keys - COMPILER_LANE_KEYS)
    assert block["lanes"], "the fixture's pickup carries layers"


def test_the_engines_pickup_lowering_passes_the_lowered_check():
    assert sv.lowered_problems(_literal("pickup", "lowered.json")) == []


def test_a_live_lowering_with_a_pickup_passes_the_lowered_check():
    engine = _engine_or_skip()
    out = _apply(engine, [_pickup(pickupBars=2)])
    lowered = out["lowered"]
    assert lowered["pickup"]["bars"] == 2 and lowered["pickup"]["beats"] == 8
    assert lowered["pickup"]["block"]["lanes"][0]["stem_ref"] == "t_kick"
    assert sv.lowered_problems(lowered) == []


BAD_PICKUPS = [
    (lambda p: p.update(bars=0), "pickup.bars"),
    (lambda p: p.update(bars=65), "pickup.bars"),
    (lambda p: p.update(beats=0), "pickup.beats"),
    (lambda p: p.update(beats=float("nan")), "pickup.beats"),
    (lambda p: p.update(block=None), "pickup.block: must be a section block"),
    (lambda p: p["block"].update(length_bars=2), "pickup.block.length_bars: must equal pickup.bars"),
    (lambda p: p["block"]["lanes"][0].update(source_offset_beats=-1), "pickup.block.lanes[0].source_offset_beats"),
    (lambda p: p["block"]["lanes"][0].update(stem_ref="nope"), "pickup.block.lanes[0].stem_ref"),
    (lambda p: p["block"]["lanes"][0].update(fade_in_curve="wobble"), "pickup.block.lanes[0].fade_in_curve"),
]


@pytest.mark.parametrize("spoil,needle", BAD_PICKUPS, ids=[n for _s, n in BAD_PICKUPS])
def test_the_lowered_check_refuses_a_bad_pickup(spoil, needle):
    lowered = copy.deepcopy(_literal("pickup", "lowered.json"))
    spoil(lowered["pickup"])
    problems = sv.lowered_problems(lowered)
    assert any(needle in p for p in problems), problems


def test_a_pickup_that_is_not_an_object_is_refused():
    lowered = copy.deepcopy(_literal("pickup", "lowered.json"))
    lowered["pickup"] = 3
    assert "pickup: must be an object" in sv.lowered_problems(lowered)


def test_the_pickup_scenario_has_a_compiler_golden():
    """A rename upstream must not silently drop it from the parity sweep."""
    assert "pickup" in LITERAL


def test_the_pickup_golden_compiles_the_pickup_block_first_from_frame_zero():
    golden = _literal("pickup", "compiler.json")
    total, blocks = _summary(_literal("pickup", "contract.json"))
    assert (total, blocks) == (golden["total_frames"], golden["blocks"])
    first = golden["blocks"][0]
    assert first["block_id"] == "pickup" and first["start_frame"] == 0
    assert first["inputs"], "the pickup sounds"
    assert golden["blocks"][1]["start_frame"] == first["length_frames"]


# ---------------------------------------------------------------------------
# Cloud AI flows on a desktop draft whose contract leads with the pickup block
# (remix, duels, feedback carry): no crash, and the pickup is carried as-is —
# never rerolled, duelled or handed another block's verdict.
# ---------------------------------------------------------------------------

import os  # noqa: E402
import shutil  # noqa: E402
from types import SimpleNamespace  # noqa: E402

from fastapi import HTTPException  # noqa: E402

from app.config import settings  # noqa: E402
from app.routes.arranger import _section_block_or_400  # noqa: E402
from app.services.arranger import duel_service, feedback_carry, generator_bridge, remix_service  # noqa: E402
from app.services.arranger.contract import GENERATOR_VERSION, PICKUP_BLOCK_ID, is_pickup_block  # noqa: E402
from app.services.arranger.desktop_catalog import finish_contract  # noqa: E402

GENERATOR_JS = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "vendor", "generator.mjs"))
HAS_BRAIN = shutil.which("node") is not None and os.path.isfile(GENERATOR_JS)
I1, I2 = "arr-pickup:i1", "arr-pickup:i2"


def _desktop_contract():
    """What a desktop draft stores: the package's contract + finish_contract's plan."""
    return finish_contract(_literal("pickup", "contract.json"), _literal("pickup", "lowered.json"),
                           "arr-pickup", "0.14.0")


def _without_pickup(contract):
    out = copy.deepcopy(contract)
    out["blocks"] = [b for b in out["blocks"] if not is_pickup_block(b)]
    return out


def test_the_desktop_contract_leads_with_the_pickup_block():
    contract = _desktop_contract()
    assert PICKUP_BLOCK_ID == "pickup"
    assert [b["block_id"] for b in contract["blocks"]] == ["pickup", I1, I2]
    assert is_pickup_block(contract["blocks"][0]) and not is_pickup_block(contract["blocks"][1])
    assert contract["plan"]["source"] == "desktop" and "matrix" not in contract["plan"]


# --- Remix (a desktop draft has no matrix: the brain's / the flat remix) ---

@pytest.mark.parametrize("dispositions", [
    {"pickup": "reroll", I1: "reroll", I2: "keep"},
    {"pickup": "reroll"},
    {"pickup": "lock", I1: "reroll"},
    {},
], ids=["bad-pickup-and-i1", "bad-pickup", "locked-pickup", "none"])
def test_the_flat_remix_carries_the_pickup_verbatim(dispositions):
    parent = _desktop_contract()
    child = remix_service.build_remix_contract(parent, "parent-draft", dispositions, GENERATOR_VERSION)
    assert child["blocks"][0] == parent["blocks"][0]
    assert child["remix"]["dispositions"]["pickup"] == ("lock" if dispositions.get("pickup") == "lock" else "keep")
    if dispositions.get(I1) == "reroll":
        assert child["blocks"][1] != parent["blocks"][1], "a BAD real section still rerolls"
        assert child["remix"]["dispositions"][I1] == "reroll"


def test_keep_pickup_only_turns_a_pickup_reroll_into_keep():
    same = {I1: "reroll", "pickup": "lock"}
    assert remix_service.keep_pickup(same) is same
    assert remix_service.keep_pickup({"pickup": "reroll", I1: "reroll"}) == {"pickup": "keep", I1: "reroll"}


def _brain(monkeypatch):
    if not HAS_BRAIN:
        pytest.skip("node or generator.mjs unavailable")
    monkeypatch.setattr(settings, "arranger_generator_js_path", GENERATOR_JS)


def test_the_brains_remix_keeps_the_pickup_while_the_first_section_stands(monkeypatch):
    """brain-0.23.0 forces 'keep' on the pickup itself; the gateway's
    keep_pickup / restore_pickup stay as defence in depth."""
    _brain(monkeypatch)
    parent = _desktop_contract()
    child = generator_bridge.remix_contract(parent, "parent-draft", {"pickup": "reroll", I2: "reroll"},
                                            GENERATOR_VERSION)
    assert child["generator"]["name"] != "sas-arranger-flat"  # the brain answered
    assert child["blocks"][0] == parent["blocks"][0]
    assert child["blocks"][1] == parent["blocks"][1]
    assert child["blocks"][2] != parent["blocks"][2]
    assert child["remix"]["dispositions"]["pickup"] == "keep"


def test_the_brain_refills_the_pickup_from_a_rerolled_first_section_and_the_refill_stands(monkeypatch):
    """When the first section is rerolled the brain refills the pickup from
    the NEW section (refillPickup); restore_pickup must not undo that."""
    _brain(monkeypatch)
    parent = _desktop_contract()
    child = generator_bridge.remix_contract(parent, "parent-draft", {"pickup": "reroll", I1: "reroll"},
                                            GENERATOR_VERSION)
    assert child["generator"]["name"] != "sas-arranger-flat"
    assert child["remix"]["dispositions"]["pickup"] == "keep"
    assert child["remix"]["dispositions"][I1] == "reroll"
    pickup, first = child["blocks"][0], child["blocks"][1]
    assert first != parent["blocks"][1]
    assert is_pickup_block(pickup) and pickup["length_bars"] == parent["blocks"][0]["length_bars"]
    assert pickup["scene_id"] == first["scene_id"]
    assert {lane["stem_ref"] for lane in pickup["lanes"]} <= {lane["stem_ref"] for lane in first["lanes"]}
    problems = []
    sv._block_problems(pickup, "pickup", child["stem_refs"], problems)
    assert problems == []
    # The refill is the brain's, untouched by the bridge.
    raw = generator_bridge._run_brain({"mode": "remix", "parent_contract": parent, "parent_draft_id": "parent-draft",
                                       "dispositions": {"pickup": "keep", I1: "reroll"}})
    assert raw["blocks"][0] == pickup


def test_the_bridge_restores_a_pickup_the_brain_changed_anyway(monkeypatch):
    parent = _desktop_contract()

    def mangling_brain(payload):
        assert payload["dispositions"].get("pickup") != "reroll"
        out = copy.deepcopy(payload["parent_contract"])
        out["blocks"][0]["lanes"] = []
        return out

    monkeypatch.setattr(generator_bridge, "_run_brain", mangling_brain)
    child = generator_bridge.remix_contract(parent, "parent-draft", {"pickup": "reroll"}, GENERATOR_VERSION)
    assert child["blocks"][0] == parent["blocks"][0]


def test_the_bridge_leaves_the_brains_pickup_when_the_first_section_was_rerolled(monkeypatch):
    parent = _desktop_contract()

    def refilling_brain(payload):
        out = copy.deepcopy(payload["parent_contract"])
        out["blocks"][0]["lanes"] = out["blocks"][0]["lanes"][:1]
        out["remix"] = {"dispositions": {"pickup": "keep", I1: "reroll", I2: "keep"}}
        return out

    monkeypatch.setattr(generator_bridge, "_run_brain", refilling_brain)
    child = generator_bridge.remix_contract(parent, "parent-draft", {I1: "reroll"}, GENERATOR_VERSION)
    assert child["blocks"][0]["lanes"] == parent["blocks"][0]["lanes"][:1]


def test_the_bridges_fallback_remix_carries_the_pickup_verbatim(monkeypatch):
    monkeypatch.setattr(settings, "arranger_generator_js_path", "/nope/generator.mjs")
    parent = _desktop_contract()
    child = generator_bridge.remix_contract(parent, "parent-draft", {"pickup": "reroll"}, GENERATOR_VERSION)
    assert child["blocks"][0] == parent["blocks"][0]


def test_restore_pickup_leaves_a_contract_without_one_alone():
    parent = _without_pickup(_desktop_contract())
    child = copy.deepcopy(parent)
    assert remix_service.restore_pickup(parent, child, {}) == parent


# --- Duels ---

def test_the_pickup_is_not_a_duel_section():
    contract = _desktop_contract()
    with pytest.raises(duel_service.NotASection):
        duel_service.section_recipe(contract, "pickup")
    with pytest.raises(HTTPException) as exc:
        _section_block_or_400(SimpleNamespace(contract=contract), "pickup")
    assert exc.value.status_code == 400 and exc.value.detail["error"] == "not_a_section"
    assert _section_block_or_400(SimpleNamespace(contract=contract), I1)["block_id"] == I1


def test_the_first_section_still_duels_and_the_pickup_is_never_its_neighbour():
    contract = _desktop_contract()
    recipe = duel_service.section_recipe(contract, I1)
    assert recipe["section"] == contract["blocks"][1]
    assert recipe["neighbours"]["prev"] is None  # the brain's duel.ts too
    assert recipe["neighbours"]["next"]["block_id"] == I2
    assert duel_service.section_recipe(contract, I2)["neighbours"]["prev"]["block_id"] == I1
    duel_service.recipe_hash(recipe)


def test_a_first_section_duel_clip_has_no_pickup_lead_in():
    from app.worker.duel_render import clip_contract

    contract = _desktop_contract()
    clip = clip_contract(contract, duel_service.section_recipe(contract, I1))
    assert [b["block_id"] for b in clip["blocks"]] == [I1]
    clip = clip_contract(contract, duel_service.section_recipe(contract, I2))
    assert [b["block_id"] for b in clip["blocks"]] == [I1, I2]


def test_the_duel_fallback_challenger_runs_on_a_desktop_section(monkeypatch):
    monkeypatch.setattr(settings, "arranger_generator_js_path", "/nope/generator.mjs")
    contract = _desktop_contract()
    recipe = generator_bridge.duel_challenger(contract, I1, 0, "entry", "b")
    assert recipe["section"]["block_id"] == I1


def test_the_brains_duel_challenger_runs_on_a_desktop_section(monkeypatch):
    _brain(monkeypatch)
    contract = _desktop_contract()
    recipe = generator_bridge.duel_challenger(contract, I1, 0, "everything", "b")
    assert recipe["section"]["block_id"] == I1
    assert recipe["neighbours"]["prev"] is None


def test_the_brain_refuses_a_duel_on_the_pickup(monkeypatch):
    _brain(monkeypatch)
    raw = generator_bridge.run_brain_raw({"mode": "duel", "parent_contract": _desktop_contract(),
                                          "block_id": "pickup", "round": 0, "vary": "everything", "side": "b"})
    assert raw is None


def test_the_brains_duel_apply_on_the_first_section_refills_the_pickup(monkeypatch):
    _brain(monkeypatch)
    contract = _desktop_contract()
    winner = generator_bridge.duel_challenger(contract, I1, 0, "everything", "b")
    child = generator_bridge.duel_apply(
        contract, "parent-draft", [{"block_id": I1, "recipe": winner, "duel_id": "d", "round": 1}],
        GENERATOR_VERSION)
    assert child["generator"]["name"] != "sas-arranger-flat"
    assert is_pickup_block(child["blocks"][0])
    assert child["blocks"][1]["lanes"] == winner["section"]["lanes"]
    assert {lane["stem_ref"] for lane in child["blocks"][0]["lanes"]} <= {
        lane["stem_ref"] for lane in child["blocks"][1]["lanes"]}


def test_a_duel_splice_keeps_the_pickup_and_refuses_to_splice_it():
    contract = _desktop_contract()
    winner = duel_service.section_recipe(contract, I1)
    winner["section"]["lanes"] = winner["section"]["lanes"][:1]
    child = duel_service.splice_recipe_fallback(
        contract, [{"block_id": I1, "recipe": winner, "duel_id": "d", "round": 1}], "parent-draft", GENERATOR_VERSION)
    assert child["blocks"][0] == contract["blocks"][0]
    assert child["blocks"][1]["lanes"] == winner["section"]["lanes"]
    stolen = copy.deepcopy(winner)
    with pytest.raises(duel_service.NotASection):
        duel_service.splice_recipe_fallback(
            contract, [{"block_id": "pickup", "recipe": stolen, "duel_id": "d", "round": 1}],
            "parent-draft", GENERATOR_VERSION)


# --- Feedback carry ---

def _rows(*pairs):
    return [{"block_id": bid, "verdict": v, "user_id": 1, "payload": None} for bid, v in pairs]


def test_the_pickup_has_its_own_carry_key_and_the_first_section_keeps_its_own():
    with_pickup, without = _desktop_contract(), _without_pickup(_desktop_contract())
    keys = feedback_carry.block_keys(with_pickup)
    assert keys["pickup"] == "pickup"
    assert keys[I1] == feedback_carry.block_keys(without)[I1] == "sec:sc_b#1"
    assert keys[I2] == "sec:sc_a#1"


@pytest.mark.parametrize("add", [True, False], ids=["pickup-added", "pickup-removed"])
def test_a_first_section_verdict_never_moves_onto_or_off_the_pickup(add):
    with_pickup, without = _desktop_contract(), _without_pickup(_desktop_contract())
    parent, child = (without, with_pickup) if add else (with_pickup, without)
    result = feedback_carry.classify(parent, child, _rows((I1, "lock"), (I1, "good")), parent_draft_id="p")
    assert {r["block_id"] for r in result["rows"]} == {I1}
    assert {r["verdict"] for r in result["rows"]} == {"lock", "good"}


def test_a_pickup_verdict_carries_to_the_childs_pickup_and_drops_when_it_goes():
    with_pickup = _desktop_contract()
    kept = feedback_carry.classify(with_pickup, copy.deepcopy(with_pickup), _rows(("pickup", "bad")),
                                   parent_draft_id="p")
    assert [(r["block_id"], r["verdict"]) for r in kept["rows"]] == [("pickup", "bad")]
    gone = feedback_carry.classify(with_pickup, _without_pickup(with_pickup), _rows(("pickup", "lock")),
                                   parent_draft_id="p")
    assert gone["rows"] == [] and gone["report"]["dropped"][0]["target"] == "pickup"


@pytest.mark.parametrize("add", [True, False], ids=["pickup-added", "pickup-removed"])
def test_the_pickup_leads_to_no_seam_so_seam_ids_never_move(add):
    """The pickup is not a section to seam against (the web's feedbackTargets.ts
    skips it too): the seam ids are identical with and without it, and a
    stored seam verdict stays on the same pair of sections."""
    with_pickup, without = _desktop_contract(), _without_pickup(_desktop_contract())
    for ids in (remix_service.seam_ids_for, remix_service.seam_subtarget_ids_for):
        assert ids(with_pickup) == ids(without)
    assert remix_service.seam_ids_for(with_pickup) == ["seam_01"]
    assert feedback_carry.seam_keys(with_pickup) == feedback_carry.seam_keys(without)
    assert feedback_carry._seam_sections(with_pickup, "seam_01") == (I1, I2)
    parent, child = (without, with_pickup) if add else (with_pickup, without)
    rows = _rows(("seam_01", "good"), ("seam_01:head", "bad"))
    result = feedback_carry.classify(parent, child, rows, parent_draft_id="p")
    assert sorted((r["block_id"], r["verdict"]) for r in result["rows"]) == [("seam_01", "good"), ("seam_01:head", "bad")]


def test_the_carry_labels_name_the_pickup_and_seams_between_real_sections():
    labels = feedback_carry._labels(_desktop_contract())
    assert labels["pickup"] == "pickup"
    assert "seam_02" not in labels and labels["seam_01"].count("→") == 1


def test_carry_to_child_never_fails_on_a_pickup_contract():
    """carry_feedback_to_child swallows errors; classify must not need to."""
    contract = _desktop_contract()
    feedback_carry.classify(contract, contract, _rows(("pickup", "lock"), (I1, "bad"), ("seam_01", "bad"),
                                                       ("seam_01:head", "good")), parent_draft_id="p")
