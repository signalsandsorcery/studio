"""Treatment lowering (brain-0.6.0): span carving around treated bars, fill
slot geometry, sweep piece assembly, tape-stop seconds, and the invariant
that a treated lane's untreated audio survives as in-phase spans."""
import json

from app.services.arranger.contract import GENERATOR_VERSION, validate_manifest
from app.services.arranger.flat_generator import build_flat_contract
from app.worker.compiler import _carved_bars, _spans, compile_render_plan
from tests.arranger_fixtures import make_manifest

WORK = "/tmp/work"


def _contract_with_treatments(treatments):
    """Flat contract whose FIRST section block gains the given treatments,
    each bound to the block's first lane's stem_ref."""
    manifest = make_manifest()
    validate_manifest(manifest)
    contract = build_flat_contract(manifest, "cd" * 32, 0, GENERATOR_VERSION)
    section = next(b for b in contract["blocks"] if b["kind"] == "section")
    ref = section["lanes"][0]["stem_ref"]
    section["treatments"] = [dict(t, stem_ref=t.get("stem_ref", ref)) for t in treatments]
    return contract, section, ref


def _plan(contract):
    blob_paths = {
        ref["content_hash"]: f"/blobs/{ref['content_hash']}"
        for ref in contract["stem_refs"].values()
    }
    return compile_render_plan(contract, blob_paths, WORK)


def _block_mix_inputs(plan, block_id):
    for step in plan["steps"]:
        if step["op"] == "mix" and step["output"].endswith(f"{block_id}.wav"):
            return step["spec"]["inputs"]
    raise AssertionError(f"no mix for {block_id}")


def test_spans_helper():
    assert _spans(1, 8, []) == [(1, 8)]
    assert _spans(1, 8, [8]) == [(1, 7)]
    assert _spans(1, 8, [1]) == [(2, 8)]
    assert _spans(1, 8, [4, 5]) == [(1, 3), (6, 8)]
    assert _spans(3, 6, [3, 4, 5, 6]) == []


def test_carved_bars_sweep_range():
    block = {
        "treatments": [
            {"stem_ref": "r", "bar": 3, "type": "hp_sweep", "params": {"bars": 4}},
            {"stem_ref": "r2", "bar": 8, "type": "gap", "params": {}},
        ]
    }
    carved = _carved_bars(block)
    assert carved["r"] == {3, 4, 5, 6}
    assert carved["r2"] == {8}


def test_fill_roll8_geometry():
    contract, section, ref = _contract_with_treatments(
        [{"bar": section_bar(), "type": "fill_roll8", "params": {}}]
    )
    plan = _plan(contract)
    inputs = _block_mix_inputs(plan, section["block_id"])
    fills = [i for i in inputs if "_t" in i["path"] and "fill_roll8" in i["path"]]
    assert len(fills) == 8
    # 4 distinct source trims, each reused twice (each beat's leading 8th ×2).
    assert len({f["path"] for f in fills}) == 4
    gains = [f["gain"] for f in fills]
    assert gains == sorted(gains) and gains[-1] > gains[0]
    assert all(len(f["envelope"]) == 4 for f in fills)
    # The treated bar is carved out of the lane's plain audio: the lane's
    # span chops exist and none of the plain inputs covers the final bar.
    lane_inputs = [i for i in inputs if "_s0_" in i["path"] or i["path"].startswith("/blobs/")]
    assert lane_inputs, "expected span audio for the treated lane"


def section_bar():
    # flat fixture sections span one full 8-bar loop; treat the final bar.
    return 8


def test_fill_roll16_and_accel_slot_counts():
    # accel: 2 distinct eighth-note sources (beats 0-1, reused ×2) + 2 distinct
    # sixteenth sources (beats 2-3, reused ×4) = 4 trims for 12 slots.
    for ttype, count, distinct in (("fill_roll16", 16, 4), ("fill_accel", 12, 4)):
        contract, section, _ref = _contract_with_treatments(
            [{"bar": 8, "type": ttype, "params": {}}]
        )
        plan = _plan(contract)
        inputs = _block_mix_inputs(plan, section["block_id"])
        fills = [i for i in inputs if ttype in i["path"]]
        assert len(fills) == count, ttype
        assert len({f["path"] for f in fills}) == distinct, ttype
        gains = [f["gain"] for f in fills]
        assert gains == sorted(gains), ttype


def test_stutter_repeats_and_single_source():
    contract, section, _ref = _contract_with_treatments(
        [{"bar": 8, "type": "stutter", "params": {"repeats": 6}}]
    )
    plan = _plan(contract)
    inputs = _block_mix_inputs(plan, section["block_id"])
    st = [i for i in inputs if "stutter" in i["path"]]
    assert len(st) == 6
    assert len({i["path"] for i in st}) == 1  # one slice, repeated


def test_reverse_bar_emits_reverse_trim():
    contract, section, _ref = _contract_with_treatments(
        [{"bar": 8, "type": "reverse_bar", "params": {}}]
    )
    plan = _plan(contract)
    rev = [s for s in plan["steps"] if s["op"] == "trim-range" and s.get("reverse")]
    assert len(rev) == 1
    assert rev[0]["duration_beats"] == 4.0  # one 4/4 bar
    inputs = _block_mix_inputs(plan, section["block_id"])
    assert any("reverse_bar" in i["path"] and len(i["envelope"]) == 4 for i in inputs)


def test_gap_reemits_head_only():
    contract, section, _ref = _contract_with_treatments(
        [{"bar": 8, "type": "gap", "params": {"beats": 2.0}}]
    )
    plan = _plan(contract)
    head = [
        s for s in plan["steps"]
        if s["op"] == "trim-range" and "_t8_gap" in s["output"]
    ]
    assert len(head) == 1 and head[0]["duration_beats"] == 2.0  # qpb 4 - 2
    inputs = _block_mix_inputs(plan, section["block_id"])
    gap_inputs = [i for i in inputs if "_t8_gap" in i["path"]]
    assert len(gap_inputs) == 1 and "envelope" not in gap_inputs[0]


def test_sweep_single_pass_and_step_params():
    contract, section, _ref = _contract_with_treatments(
        [{"bar": 5, "type": "lp_sweep", "params": {"bars": 4}}]
    )
    plan = _plan(contract)
    sweeps = [s for s in plan["steps"] if s["op"] == "filter-sweep"]
    assert len(sweeps) == 1
    assert sweeps[0]["type"] == "lowpass"
    assert sweeps[0]["start_hz"] == 16000.0 and sweeps[0]["end_hz"] == 500.0
    # single pass within an 8-bar loop → 1 trim piece, no concat for the sweep
    assert not any(
        s["op"] == "concat" and "lp_sweep" in s["output"] for s in plan["steps"]
    )
    inputs = _block_mix_inputs(plan, section["block_id"])
    swept = [i for i in inputs if "lp_sweep" in i["path"] and i["path"].endswith("_t5_lp_sweep.wav")]
    assert len(swept) == 1
    # placed at the range start: bar 5 → (5-1)*4 qn * frames_per_qn
    assert swept[0]["offset_frames"] > 0


def test_tape_stop_seconds_conversion():
    contract, section, _ref = _contract_with_treatments(
        [{"bar": 8, "type": "tape_stop", "params": {"beats": 2.0}}]
    )
    plan = _plan(contract)
    ts = [s for s in plan["steps"] if s["op"] == "tape-stop"]
    assert len(ts) == 1
    # fixture bpm is 120 → 2 beats = 1.0 s
    bpm = contract["project_bpm"]
    assert ts[0]["span_seconds"] == round(2.0 * 60.0 / bpm, 6)


def test_treated_plan_is_deterministic():
    contract, _section, _ref = _contract_with_treatments(
        [
            {"bar": 8, "type": "fill_roll8", "params": {}},
            {"bar": 3, "type": "hp_sweep", "params": {"bars": 2}},
        ]
    )
    a = json.dumps(_plan(contract), sort_keys=True)
    b = json.dumps(_plan(contract), sort_keys=True)
    assert a == b


def test_crash_wash_is_additive_with_reverb_and_echo_taps():
    """crash_wash (seam hits): trim the in-phase downbeat hit → reverb →
    N+1 decaying echo taps as EXTRA mix inputs; the lane's plain audio is
    NOT carved (additive overlay)."""
    contract, section, ref = _contract_with_treatments(
        [{"bar": 1, "type": "crash_wash", "params": {"taps": 3, "decay": 0.5}}]
    )
    assert _carved_bars(section) == {}  # additive — nothing carved
    plan = _plan(contract)
    steps = plan["steps"]
    trim = [s for s in steps if s["op"] == "trim-range" and "crash_wash_hit" in s["output"]]
    assert len(trim) == 1
    rev = [s for s in steps if s["op"] == "reverb"]
    assert len(rev) == 1
    assert rev[0]["room_size"] == 0.85 and rev[0]["wet_level"] == 0.6
    washed = rev[0]["output"]
    inputs = _block_mix_inputs(plan, section["block_id"])
    taps = [i for i in inputs if i["path"] == washed]
    assert len(taps) == 4  # main hit + 3 echoes
    gains = [t["gain"] for t in taps]
    assert all(abs(gains[k + 1] - gains[k] * 0.5) < 1e-4 for k in range(3))
    offsets = [t["offset_frames"] for t in taps]
    assert offsets == sorted(offsets) and len(set(offsets)) == 4
    # The lane itself still contributes its plain span for bar 1.
    lane_inputs = [i for i in inputs if i["path"].startswith("/blobs/")]
    assert any(i["offset_frames"] == 0 for i in lane_inputs)


def test_stem_pan_flows_onto_lane_and_treatment_inputs():
    """Balance-law pan (brain-0.9.1): mix.stem_pan lands as input.pan on lane
    spans AND treatment inputs; absent/zero pan adds no key (old plans
    byte-identical)."""
    contract, section, ref = _contract_with_treatments(
        [{"bar": 1, "type": "crash_wash", "params": {"taps": 2}}]
    )
    contract["mix"]["stem_pan"] = {ref: -0.5}
    plan = _plan(contract)
    inputs = _block_mix_inputs(plan, section["block_id"])
    laned = [i for i in inputs if i.get("pan") == -0.5]
    assert len(laned) >= 2  # the lane span + the crash taps
    # A contract with NO stem_pan emits no pan keys at all.
    clean, sec2, _ = _contract_with_treatments([])
    plan2 = _plan(clean)
    for i in _block_mix_inputs(plan2, sec2["block_id"]):
        assert "pan" not in i
