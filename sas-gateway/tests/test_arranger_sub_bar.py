"""Beat-resolution arranger regions (S-373, contract 0.12.0) on the gateway.

- The edge guard knows `set_layer_sub_bar` and a lane's `subBar` (play per beat
  in bars that change inside them, clip starts and phase changes off the
  downbeat), exactly as the engine's normSubBar, never stricter.
- The engine's lowering keeps each lane's COVERING whole bars and adds
  enter_inset_beats / exit_inset_beats; lowered_problems holds each inside one
  bar.
- The render compiler plays the inset span, mirroring planGeometry (the
  literal/beats goldens pin it read for read, test_arranger_contract_parity);
  every inset-free lowering compiles byte-identically to 0.11.1.
- duel_render's tail window and seam_bed's conditioning windows keep insets
  where the lane's own edge falls inside them.
"""
import copy
import json
import re
import shutil
from pathlib import Path

import pytest

from app.services.arranger import contract_bridge as cb
from app.services.arranger import seam_bed
from app.services.arranger import sync_validation as sv
from app.worker import compiler
from app.worker.compiler import compile_render_plan
from app.worker.duel_render import truncate_tail
from tests.arranger_fixtures import fake_sha

ROOT = Path(__file__).resolve().parents[2]
FIXTURES = ROOT / "sas-arranger" / "packages" / "contract" / "fixtures"
BUNDLE = Path(__file__).resolve().parents[1] / "vendor" / "contract.mjs"
NODE = shutil.which("node")
FPQ = 24000  # 120 bpm @ 48 kHz
WORK = "/tmp/sub-bar-work"
BEAT_SCENARIOS = ("beats", "beats-6-8")


# ---------------------------------------------------------------------------
# The edge guard
# ---------------------------------------------------------------------------

def _op(sub_bar):
    return {"op": "set_layer_sub_bar", "variantId": "v1", "trackId": "t_kick", "subBar": sub_bar}


def _problems(sub_bar):
    return sv._op_problems(_op(sub_bar), 0)


ACCEPTED = [
    None,
    {},
    {"play": None, "splits": None, "phaseSegments": None},
    {"play": {"1": "0011"}},
    {"play": {"2": "000111", "4": "111100"}},  # 6/8: one char per eighth
    {"play": {"4096": "01"}},  # past the variant's end: the engine drops it
    {"play": {"1": "0" * 63 + "1"}},  # 64 steps
    {"splits": [{"bar": 6, "atBeats": 0.2}]},
    {"splits": [{"bar": 1, "atBeats": 65536}]},
    {"splits": [{"bar": 2, "atBeats": 1}, {"bar": 1, "atBeats": 1}]},  # order is free
    {"phaseSegments": [{"fromBar": 5, "atBeats": 2, "offsetBeats": 30}]},
    {"phaseSegments": [{"fromBar": 2, "atBeats": 0.5, "offsetBeats": 0}]},
    {"phaseSegments": [{"fromBar": 1, "atBeats": 1, "offsetBeats": 65536}]},
    {"play": {"1": "01"}, "futureField": {"x": 1}},  # unknown keys pass
]

REFUSED = [
    ("x", "subBar must be an object"),
    ([], "subBar must be an object"),
    ({"play": "0011"}, "must map bars to beats"),
    ({"play": {"0": "01"}}, "keys must be whole bars"),
    ({"play": {"01": "01"}}, "keys must be whole bars"),
    ({"play": {"4097": "01"}}, "keys must be whole bars"),
    ({"play": {"1.5": "01"}}, "keys must be whole bars"),
    ({"play": {"1": "1"}}, "2-64 characters"),
    ({"play": {"1": "0" * 64 + "1"}}, "2-64 characters"),
    ({"play": {"1": "012"}}, "2-64 characters"),
    ({"play": {"1": 11}}, "2-64 characters"),
    ({"play": {"1": "1111"}}, "must change inside its bar"),
    ({"play": {"1": "00"}}, "must change inside its bar"),
    ({"splits": {"bar": 1}}, "must be a list"),
    ({"splits": [{"bar": 0, "atBeats": 1}]}, "must be a whole bar"),
    ({"splits": [{"bar": 1.0, "atBeats": 1}]}, "must be a whole bar"),
    ({"splits": [{"bar": 4097, "atBeats": 1}]}, "must be a whole bar"),
    ({"splits": [{"bar": 1, "atBeats": 0}]}, "atBeats: must be a number in (0"),
    ({"splits": [{"bar": 1, "atBeats": -1}]}, "atBeats: must be a number in (0"),
    ({"splits": [{"bar": 1, "atBeats": 65537}]}, "atBeats: must be a number in (0"),
    ({"splits": [{"bar": 1, "atBeats": True}]}, "atBeats: must be a number in (0"),
    ({"splits": [{"bar": 1, "atBeats": 2}, {"bar": 1, "atBeats": 2}]}, "two at bar 1"),
    ({"splits": [7]}, "must be an object"),
    ({"phaseSegments": [{"fromBar": 1, "atBeats": 1}]}, "offsetBeats: must be a number"),
    ({"phaseSegments": [{"fromBar": 1, "atBeats": 1, "offsetBeats": -1}]}, "offsetBeats: must be a number"),
    ({"phaseSegments": [{"fromBar": 1, "atBeats": 1, "offsetBeats": 65537}]}, "offsetBeats: must be a number"),
    ({"phaseSegments": [{"atBeats": 1, "offsetBeats": 0}]}, "fromBar: must be a whole bar"),
    ({"phaseSegments": [{"fromBar": 3, "atBeats": 1, "offsetBeats": 0},
                        {"fromBar": 3, "atBeats": 1, "offsetBeats": 4}]}, "two at bar 3"),
]


@pytest.mark.parametrize("sub_bar", ACCEPTED, ids=[json.dumps(v)[:40] for v in ACCEPTED])
def test_the_guard_accepts_what_the_engine_accepts(sub_bar):
    assert _problems(sub_bar) == []


@pytest.mark.parametrize("sub_bar,needle", REFUSED, ids=[json.dumps(v)[:40] for v, _ in REFUSED])
def test_the_guard_refuses_bad_sub_bar(sub_bar, needle):
    problems = _problems(sub_bar)
    assert any(needle in p for p in problems), problems


def test_set_layer_sub_bar_is_a_known_op_and_a_missing_value_clears():
    assert "set_layer_sub_bar" in sv.KNOWN_OPS
    op = {"op": "set_layer_sub_bar", "variantId": "v1", "trackId": "t_kick"}
    assert sv._op_problems(op, 0) == []  # absent subBar = null = clear (the engine's normSubBar)


LANE = {"play": {"mask": "0111"}, "subBar": {"play": {"2": "0011"}}}
BAD_LANE = {"play": {"mask": "0111"}, "subBar": {"play": {"2": "1111"}}}


@pytest.mark.parametrize("make", [
    lambda lane: {"op": "put_layer", "variantId": "v1", "trackId": "t_kick", "lane": lane},
    lambda lane: {"op": "put_variant", "variant": {"id": "v1", "sceneId": "sc_a", "lengthBars": 4,
                                                   "layers": {"t_kick": lane}}},
    lambda lane: {"op": "insert_instance", "instanceId": "i1", "orderKey": "a0",
                  "newVariant": {"variantId": "v1", "sceneId": "sc_a", "layers": {"t_kick": lane}}},
], ids=["put_layer", "put_variant", "insert_instance"])
def test_a_lanes_sub_bar_is_checked_wherever_lanes_appear(make):
    assert sv._op_problems(make(LANE), 0) == []
    problems = sv._op_problems(make(BAD_LANE), 0)
    assert any("subBar.play.2" in p and "must change inside its bar" in p for p in problems), problems


def test_a_docs_variant_lanes_carry_sub_bar_through_the_guard():
    doc = json.loads(json.dumps(_beats_doc()))
    sv.validate_doc_input(doc)  # the engine's own 0.12.0 doc
    variant = next(v for v in doc["variants"].values() if any("subBar" in lane for lane in v["layers"].values()))
    track = next(t for t, lane in variant["layers"].items() if "subBar" in lane)
    variant["layers"][track]["subBar"] = {"splits": [{"bar": 1, "atBeats": 0}]}
    with pytest.raises(sv.SyncInputError) as exc:
        sv.validate_doc_input(doc)
    assert any("subBar.splits[0].atBeats" in p for p in exc.value.problems)


def test_play_stays_mask_only():
    """The covering bar mask is unchanged: a per-beat value belongs in subBar."""
    problems = sv._op_problems({"op": "set_layer_play", "variantId": "v1", "trackId": "t_kick",
                                "play": {"mask": "0111", "subBar": {"2": "0011"}}}, 0)
    assert any("play must be" in p for p in problems)


def test_stems_before_ops_a_kept_sub_bar_names_its_track_a_clear_is_inert():
    catalog = {"tracks": [{"id": "t_known"}]}
    named = sv.missing_stem_tracks_in_ops([
        {"op": "set_layer_sub_bar", "variantId": "v", "trackId": "t_new", "subBar": {"play": {"1": "01"}}},
        {"op": "set_layer_sub_bar", "variantId": "v", "trackId": "t_cleared", "subBar": None},
        {"op": "set_layer_sub_bar", "variantId": "v", "trackId": "t_empty", "subBar": {}},
        {"op": "set_layer_sub_bar", "variantId": "v", "trackId": "t_parts", "subBar": {"splits": []}},
        {"op": "set_layer_sub_bar", "variantId": "v", "trackId": "t_known", "subBar": {"splits": [{"bar": 1, "atBeats": 1}]}},
    ], catalog)
    assert named == ["t_new"]


def _literal(name, file):
    return json.loads((FIXTURES / "literal" / name / file).read_text())


def _literal_names():
    return sorted(p.parent.name for p in (FIXTURES / "literal").glob("*/ops.json"))


def _beats_doc():
    engine = _engine_or_skip()
    ops = _literal("beats", "ops.json")
    out = engine.apply(None, ops, json.loads((FIXTURES / "literal" / "catalog.json").read_text()))
    assert out["dropped"] == []
    return out["doc"]


@pytest.mark.parametrize("name", _literal_names())
def test_every_literal_op_log_passes_the_guard(name):
    """Old op logs validate exactly as before, and the engine's own 0.12.0 ops
    (beats, beats-6-8) pass: the guard is never stricter than apply.ts."""
    ops = [op for op in _literal(name, "ops.json") if op.get("op") not in sv.LIFECYCLE_OPS]
    sv.validate_ops(ops)
    if name in BEAT_SCENARIOS:
        assert any(op["op"] == "set_layer_sub_bar" for op in ops)


@pytest.mark.parametrize("name", _literal_names())
def test_every_literal_lowering_passes_lowered_problems(name):
    lowered = _literal(name, "lowered.json")
    assert sv.lowered_problems(lowered) == []
    if name in BEAT_SCENARIOS:  # later scenarios (S-381 clip-fades) may carry insets too
        assert _has_insets(lowered)


def _lowered(lanes, meter="4/4", length=4):
    return {"blocks": [{"block_id": "b", "kind": "section", "length_bars": length,
                        "time_signature": meter, "lanes": lanes}],
            "stems": {"t_kick": {}}}


@pytest.mark.parametrize("meter,value,ok", [
    ("4/4", 0.5, True), ("4/4", 3.75, True), ("4/4", 4, False), ("4/4", 0, False), ("4/4", -1, False),
    ("4/4", "2", False), ("4/4", True, False), ("6/8", 2.5, True), ("6/8", 3, False), ("7/8", 3.25, True),
])
def test_lowered_insets_sit_inside_one_bar(meter, value, ok):
    for field in ("enter_inset_beats", "exit_inset_beats"):
        lane = {"stem_ref": "t_kick", "enter_bar": 1, "exit_bar": 3, field: value}
        problems = sv.lowered_problems(_lowered([lane], meter))
        assert (problems == []) is ok, (field, problems)


def test_lowered_bars_stay_whole():
    lane = {"stem_ref": "t_kick", "enter_bar": 1.5, "exit_bar": 3, "enter_inset_beats": 1}
    assert any("enter_bar: must be an integer" in p for p in sv.lowered_problems(_lowered([lane])))
    lane = {"stem_ref": "t_kick", "enter_bar": 3, "exit_bar": 3, "exit_inset_beats": 1}
    assert any("exit_bar: must be an integer > enter_bar" in p for p in sv.lowered_problems(_lowered([lane])))


# ---------------------------------------------------------------------------
# Never stricter than the engine (the vendored contract.mjs)
# ---------------------------------------------------------------------------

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


def _engine_or_skip():
    if NODE is None or not BUNDLE.exists():
        pytest.skip("vendor/contract.mjs not built — run contract_cli/build.sh")
    engine = cb.NodeContractEngine(js_path=str(BUNDLE), node=NODE)
    if engine.version() != _package_version():
        pytest.skip("vendor/contract.mjs is stale — run contract_cli/build.sh")
    return engine


def _package_version():
    text = (ROOT / "sas-arranger" / "packages" / "contract" / "src" / "version.ts").read_text()
    return re.search(r"CONTRACT_VERSION = '([^']+)'", text).group(1)


def _engine_accepts(engine, sub_bar):
    try:
        out = engine.apply(None, SETUP + [_op(sub_bar)], CATALOG)
    except cb.ContractEngineError:
        return False
    return not out["dropped"]


@pytest.mark.parametrize("sub_bar", ACCEPTED, ids=[json.dumps(v)[:40] for v in ACCEPTED])
def test_the_engine_accepts_every_value_the_guard_accepts(sub_bar):
    assert _engine_accepts(_engine_or_skip(), sub_bar)


@pytest.mark.parametrize("sub_bar,_needle", REFUSED, ids=[json.dumps(v)[:40] for v, _ in REFUSED])
def test_the_engine_refuses_every_value_the_guard_refuses(sub_bar, _needle):
    """Except a whole number written as a float (1.0): JSON from the desktop
    never carries one, and the guard's whole-bar rule predates S-373."""
    if json.dumps(sub_bar) == '{"splits": [{"bar": 1.0, "atBeats": 1}]}':
        pytest.skip("1.0 is a whole number to JS; the guard keeps the shared _is_int rule")
    assert not _engine_accepts(_engine_or_skip(), sub_bar)


# ---------------------------------------------------------------------------
# The render compiler
# ---------------------------------------------------------------------------

def _ref(name, bars, cold=False, tail_qn=None):
    ref = {"content_hash": fake_sha(name), "scene_id": "sc_a", "track_id": f"t_{name}",
           "role": None, "family": None, "bars": bars}
    if cold:
        ref["cold"] = {"content_hash": fake_sha(f"{name}/cold"), "frames": bars * 4 * FPQ}
    if tail_qn:
        ref["tail"] = {"content_hash": fake_sha(f"{name}/tail"), "frames": int(tail_qn * FPQ)}
    return ref


def _section(block_id, bars, lanes, **extra):
    return {"block_id": block_id, "kind": "section", "scene_id": "sc_a", "length_bars": bars,
            "time_signature": "4/4", "lanes": lanes, **extra}


def _lane(enter=1, ref="kick", **extra):
    return {"stem_ref": ref, "enter_bar": enter, "fade_in_beats": 0, **extra}


def _plan(blocks, refs):
    contract = {"contract_version": "arrangement/0", "project_bpm": 120.0, "sample_rate": 48000,
                "stem_refs": refs, "blocks": blocks, "mix": {"stem_gain_db": {}}}
    paths = {h: f"/blobs/{h}" for h in compiler.contract_blob_hashes(contract)}
    return compile_render_plan(contract, paths, WORK)


def _inputs(plan, block_id):
    mix = next(s for s in plan["steps"] if s["op"] == "mix" and s["output"] == f"{WORK}/{block_id}.wav")
    return mix["spec"]["inputs"]


def _reads(plan, block_id, name="kick"):
    """Lane reads of `name` (treatment work files excluded): (kind, at qn,
    src qn, dur qn | None = the whole file); kind 'stem' | 'cold' | 'tail'."""
    kinds = {f"/blobs/{fake_sha(name)}": "stem", f"/blobs/{fake_sha(name + '/cold')}": "cold",
             f"/blobs/{fake_sha(name + '/tail')}": "tail"}
    trims = {s["output"]: s for s in plan["steps"] if s["op"] == "trim-range"}
    out = []
    for inp in _inputs(plan, block_id):
        path = inp["path"]
        if re.search(r"_t\d+_", path):
            continue
        if path in kinds:
            out.append((kinds[path], inp["offset_frames"] / FPQ, 0.0, None))
        elif path in trims and trims[path]["input"] in kinds:
            t = trims[path]
            out.append((kinds[t["input"]], inp["offset_frames"] / FPQ, t["start_beat"], t["duration_beats"]))
    return out


def test_an_enter_inset_starts_inside_the_bar_in_phase():
    """The beats golden's kick: enter_bar 2 + 2 beats, source_offset_beats is the
    phase at bar 2's downbeat, so its first read starts at loop beat 4 + 2."""
    plan = _plan([_section("b", 8, [_lane(2, source_offset_beats=4, enter_inset_beats=2)])],
                 {"kick": _ref("kick", 8)})
    assert _reads(plan, "b") == [("stem", 6.0, 6.0, 26.0)]


def test_an_exit_inset_without_an_offset_takes_the_block_anchor():
    """No source_offset_beats: the phase is block-anchored, on the offset path
    (the legacy per-pass reads can't stop inside a bar)."""
    plan = _plan([_section("b", 8, [_lane(1, exit_inset_beats=1)])], {"kick": _ref("kick", 4)})
    assert _reads(plan, "b") == [("stem", 0.0, 0.0, None), ("stem", 16.0, 0.0, 15.0)]


def test_an_exit_bar_past_the_block_clips_there_and_drops_its_inset():
    refs = {"kick": _ref("kick", 4)}
    clipped = _plan([_section("b", 8, [_lane(1, exit_bar=12, exit_inset_beats=1)])], refs)
    plain = _plan([_section("b", 8, [_lane(1, exit_bar=12)])], refs)
    assert clipped == plain


def test_a_carved_edge_bar_takes_the_treatments_whole_bar():
    """A treatment on the lane's entry (or last) bar replaces that whole bar
    (D-163): the inset goes with it, and the plan is the inset-free one."""
    refs = {"kick": _ref("kick", 8)}
    stutter = lambda bar: {"stem_ref": "kick", "bar": bar, "type": "stutter", "params": {}}
    inset = _plan([_section("b", 8, [_lane(2, enter_inset_beats=2, exit_inset_beats=1)],
                            treatments=[stutter(2), stutter(8)])], refs)
    plain = _plan([_section("b", 8, [_lane(2)], treatments=[stutter(2), stutter(8)])], refs)
    assert inset == plain


def test_around_a_carved_bar_each_inset_rides_its_own_edge_span():
    refs = {"kick": _ref("kick", 8)}
    plan = _plan([_section("b", 8, [_lane(2, enter_inset_beats=2, exit_inset_beats=1)],
                           treatments=[{"stem_ref": "kick", "bar": 4, "type": "stutter", "params": {}}])], refs)
    # Block anchor (2 − 1)·4 = 4: span 2–3 from 6 (phase 6) to 12; span 5–8 from 16 (phase 16) to 31.
    assert _reads(plan, "b") == [("stem", 6.0, 6.0, 6.0), ("stem", 16.0, 16.0, 15.0)]


def test_an_enter_inset_starts_cold_never_carries_on():
    refs = {"kick": _ref("kick", 4, cold=True, tail_qn=4)}
    carried = _plan([_section("a", 4, [_lane(1)]), _section("b", 4, [_lane(1)])], refs)
    assert _reads(carried, "b") == [("stem", 0.0, 0.0, None)]
    inset = _plan([_section("a", 4, [_lane(1)]), _section("b", 4, [_lane(1, enter_inset_beats=1)])], refs)
    # Not a butt join: a's run ended on its seam, so its tail rings; b enters cold off the downbeat.
    assert ("tail", 0.0, 0.0, None) in _reads(inset, "b")
    assert [r for r in _reads(inset, "b") if r[0] != "tail"][0] == ("cold", 1.0, 1.0, 15.0)


def test_an_exit_inset_never_reaches_the_block_end():
    refs = {"kick": _ref("kick", 4, cold=True, tail_qn=4)}
    plan = _plan([_section("a", 4, [_lane(1, exit_inset_beats=1)]), _section("b", 4, [_lane(1)])], refs)
    # a stops a beat early (off its seam: no tail); b's run is no carry-on: it plays cold.
    assert _reads(plan, "b") == [("cold", 0.0, 0.0, None)]


def test_a_run_envelope_spans_the_inset_edges():
    gain_points = [{"beat": 0, "db": -6.0}, {"beat": 32, "db": -6.0}]
    plan = _plan([_section("b", 8, [_lane(2, enter_inset_beats=2, exit_inset_beats=1, gain_points=gain_points)])],
                 {"kick": _ref("kick", 8)})
    envs = [inp["envelope"] for inp in _inputs(plan, "b")]
    assert envs[0][0]["frame"] == 6 * FPQ and envs[-1][-1]["frame"] == 31 * FPQ


def test_a_fade_in_starts_at_the_inset():
    plan = _plan([_section("b", 4, [_lane(1, enter_inset_beats=1, fade_in_beats=2)])], {"kick": _ref("kick", 4)})
    env = _inputs(plan, "b")[0]["envelope"]
    assert (env[0]["frame"], env[0]["gain"]) == (1 * FPQ, 0.0)
    assert env[16]["frame"] == 3 * FPQ


def test_a_lane_or_span_the_insets_leave_empty_plays_nothing():
    refs = {"kick": _ref("kick", 4)}
    plan = _plan([_section("b", 4, [_lane(3, exit_bar=4, enter_inset_beats=2, exit_inset_beats=2)])], refs)
    assert plan["silent_blocks"] == ["b"]
    # The span before a carved bar 3 is bar 2 alone, and the insets eat it.
    plan = _plan([_section("b", 4, [_lane(2, exit_bar=4, enter_inset_beats=4.0)],
                           treatments=[{"stem_ref": "kick", "bar": 3, "type": "gap", "params": {}}])], refs)
    assert _reads(plan, "b") == []


def _has_insets(contract):
    return any("enter_inset_beats" in lane or "exit_inset_beats" in lane
               for block in contract["blocks"] for lane in block.get("lanes") or [])


def _fixture_contracts():
    """Every inset-free contract the goldens pin: the literal fixtures without
    insets (every one before 0.12.0), the geometry cycles and sas-gateway's
    own compiler goldens."""
    out = []
    for path in sorted((FIXTURES / "literal").glob("*/contract.json")):
        contract = json.loads(path.read_text())
        if not _has_insets(contract):
            out.append((f"literal/{path.parent.name}", contract))
    for path in sorted(FIXTURES.glob("*/contract.json")):
        out.append((path.parent.name, json.loads(path.read_text())))
    for path in sorted((Path(__file__).parent / "fixtures" / "compiler_golden").glob("*.json")):
        out.append((f"gateway/{path.stem}", json.loads(path.read_text())["contract"]))
    return out


FIXTURE_CONTRACTS = _fixture_contracts()


def _compile(contract):
    paths = {h: f"/blobs/{h}.wav" for h in compiler.contract_blob_hashes(contract)}
    return compile_render_plan(contract, paths, "/work")


def test_the_fixture_sweep_is_not_empty():
    names = [name for name, _ in FIXTURE_CONTRACTS]
    assert sum(n.startswith("literal/") for n in names) >= 17, names


@pytest.mark.parametrize("name,contract", FIXTURE_CONTRACTS, ids=[n for n, _ in FIXTURE_CONTRACTS])
def test_zero_or_null_insets_compile_byte_identically(name, contract):
    """An inset-free lowering compiles exactly as 0.11.1 did (the goldens pin
    that plan, test_arranger_contract_parity / _compiler_golden); a lane that
    spells its insets 0 or null is that same lane."""
    zeroed = copy.deepcopy(contract)
    for block in zeroed["blocks"]:
        if block.get("kind") != "section":
            continue
        for i, lane in enumerate(block.get("lanes") or []):
            lane["enter_inset_beats"] = 0 if i % 2 == 0 else None
            lane["exit_inset_beats"] = None if i % 2 == 0 else 0.0
    assert json.dumps(_compile(zeroed), sort_keys=True) == json.dumps(_compile(contract), sort_keys=True)


@pytest.mark.parametrize("name", BEAT_SCENARIOS)
def test_the_beat_goldens_carry_insets_and_compile_to_them(name):
    """literal/beats{,-6-8}/compiler.json: written by compile_goldens.py
    --literal from this compiler, asserted read for read against planGeometry
    by the contract's geometry.test.ts."""
    contract = _literal(name, "contract.json")
    assert any("enter_inset_beats" in lane or "exit_inset_beats" in lane
               for block in contract["blocks"] for lane in block["lanes"])
    golden = _literal(name, "compiler.json")
    assert golden["blocks"] and all(block["inputs"] for block in golden["blocks"])


# ---------------------------------------------------------------------------
# duel_render's tail window and seam_bed's conditioning windows
# ---------------------------------------------------------------------------

def test_truncate_tail_keeps_insets_on_edges_inside_the_window():
    section = _section("s", 8, [
        _lane(2, ref="early", enter_inset_beats=2, source_offset_beats=4, fade_in_beats=2),
        _lane(6, ref="late", enter_inset_beats=1),
        _lane(1, ref="end", exit_inset_beats=1),
        _lane(5, ref="mid", exit_bar=7, enter_inset_beats=3, exit_inset_beats=2),
    ])
    out = truncate_tail(section, 4, 4)  # window = bars 5–8
    lanes = {lane["stem_ref"]: lane for lane in out["lanes"]}
    # Already playing at the window start: its entry (and inset, and fade-in) are outside.
    assert lanes["early"]["enter_bar"] == 1 and "enter_inset_beats" not in lanes["early"]
    assert lanes["early"]["fade_in_beats"] == 0.0 and lanes["early"]["source_offset_beats"] == 4 + 3 * 4
    assert lanes["late"]["enter_bar"] == 2 and lanes["late"]["enter_inset_beats"] == 1
    assert lanes["end"]["exit_inset_beats"] == 1 and "exit_bar" not in lanes["end"]
    assert (lanes["mid"]["enter_bar"], lanes["mid"]["exit_bar"]) == (1, 3)
    assert (lanes["mid"]["enter_inset_beats"], lanes["mid"]["exit_inset_beats"]) == (3, 2)


def _window_reads(monkeypatch, section, tail):
    calls = []

    def fake_tool(*args):
        calls.append(args)

    monkeypatch.setattr(seam_bed, "_tool", fake_tool)
    inputs, _frames = seam_bed._section_window_inputs(
        section, tail=tail, window_bars=4, exclude=set(),
        stem_refs={"kick": _ref("kick", 4)}, blob_paths={fake_sha("kick"): "/blobs/kick.wav"},
        stem_gain_db={}, stem_pan={}, bpm=120.0, sr=48000, work_dir="/tmp/w", tag="t",
    )
    reads = []
    for call, inp in zip(calls, inputs):
        args = dict(zip(call[1::2], call[2::2]))
        reads.append((inp["offset_frames"] / FPQ, float(args["--start-beat"]), float(args["--duration-beats"])))
    return reads


def test_seam_bed_windows_play_the_inset_edges(monkeypatch):
    # Head window (bars 1–4): enter 2 + 2 beats, exit after bar 3 less a beat; block anchor 4 → phase 6.
    head = _section("s", 8, [_lane(2, exit_bar=4, enter_inset_beats=2, exit_inset_beats=1)])
    assert _window_reads(monkeypatch, head, tail=False) == [(6.0, 6.0, 5.0)]
    # Tail window (bars 5–8): enter 6 + 1 beat, stops 2 beats before the end; anchor 20 → phase 5.
    tail = _section("s", 8, [_lane(6, enter_inset_beats=1, exit_inset_beats=2)])
    assert _window_reads(monkeypatch, tail, tail=True) == [(5.0, 5.0, 9.0)]
    # An entry before the window: no inset inside it, the legacy per-bar reads.
    early = _section("s", 8, [_lane(2, enter_inset_beats=2)])
    assert _window_reads(monkeypatch, early, tail=True) == [(0.0, 0.0, 16.0)]
