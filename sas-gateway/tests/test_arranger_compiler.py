"""Contract compiler: frame math, step ordering, envelopes, determinism."""
import json

from app.services.arranger.contract import GENERATOR_VERSION, validate_manifest
from app.services.arranger.flat_generator import build_flat_contract
from app.worker.compiler import compile_render_plan, js_round, qn_per_bar
from tests.arranger_fixtures import make_manifest

WORK = "/tmp/work"


def build_plan() -> dict:
    manifest = make_manifest()
    validate_manifest(manifest)
    contract = build_flat_contract(manifest, "cd" * 32, 0, GENERATOR_VERSION)
    blob_paths = {
        ref["content_hash"]: f"/blobs/{ref['content_hash']}"
        for ref in contract["stem_refs"].values()
    }
    return compile_render_plan(contract, blob_paths, WORK)


def test_qn_per_bar():
    assert qn_per_bar("4/4") == 4.0
    assert qn_per_bar("3/4") == 3.0
    assert qn_per_bar("6/8") == 3.0
    assert qn_per_bar("garbage") == 4.0


def test_step_ordering_and_final_chain():
    plan = build_plan()
    ops = [s["op"] for s in plan["steps"]]
    # one mix per block (3 blocks), trim-ranges only for the blend, then
    # concat → normalize → limit
    assert ops.count("mix") == 3
    assert ops[-3:] == ["concat", "normalize", "limit"]
    assert plan["master_wav"] == f"{WORK}/master.wav"
    # blend chops precede the blend's mix
    trim_idx = [i for i, o in enumerate(ops) if o == "trim-range"]
    assert len(trim_idx) == 5  # 3 out-lanes + 2 in-lanes
    second_mix = [i for i, o in enumerate(ops) if o == "mix"][1]
    assert all(i < second_mix for i in trim_idx)


def test_frame_math_at_120bpm_48k():
    plan = build_plan()
    # 120 bpm, 48k → 24000 frames/qn; 4/4 bar = 96000 frames.
    # Blocks: 16 + 4 + 8 bars = 28 bars = 2,688,000 frames.
    assert plan["total_frames"] == 28 * 96000
    mixes = [s for s in plan["steps"] if s["op"] == "mix"]
    assert mixes[0]["spec"]["length_frames"] == 16 * 96000
    assert mixes[1]["spec"]["length_frames"] == 4 * 96000
    assert mixes[2]["spec"]["length_frames"] == 8 * 96000


def test_section_pass_offsets_and_entry_envelope():
    plan = build_plan()
    first_mix = [s for s in plan["steps"] if s["op"] == "mix"][0]
    inputs = first_mix["spec"]["inputs"]
    offsets = sorted({i["offset_frames"] for i in inputs})
    # passes start at bars 0 and 8 → frames 0 and 768000
    assert offsets == [0, 8 * 96000]
    # pads enter on pass 2 with a fade: exactly one enveloped input at that offset
    enveloped = [i for i in inputs if "envelope" in i]
    assert len(enveloped) == 1
    env = enveloped[0]["envelope"]
    assert env[0]["gain"] == 0.0
    assert env[-1]["gain"] == 1.0
    frames = [p["frame"] for p in env]
    assert frames == sorted(frames)
    assert frames[0] == 8 * 96000  # fade starts at the entry offset
    assert frames[-1] == 8 * 96000 + 4 * 24000  # 4 qn fade


def test_blend_chops_take_tail_bars():
    plan = build_plan()
    trims = [s for s in plan["steps"] if s["op"] == "trim-range"]
    for t in trims:
        # 8-bar stems, 4-bar blend → chop starts at beat 16 (qn), lasts 16 qn.
        assert t["start_beat"] == 16.0
        assert t["duration_beats"] == 16.0
        assert t["bpm"] == 120.0


def test_blend_envelopes_are_equal_power_pairs():
    plan = build_plan()
    blend_mix = [s for s in plan["steps"] if s["op"] == "mix"][1]
    ins = [i for i in blend_mix["spec"]["inputs"] if i["envelope"][0]["gain"] == 0.0]
    outs = [i for i in blend_mix["spec"]["inputs"] if i["envelope"][0]["gain"] == 1.0]
    assert len(ins) == 2 and len(outs) == 3
    # crossing point: both curves ≈ 0.7071 at the midpoint sample
    mid_in = ins[0]["envelope"][8]["gain"]
    mid_out = outs[0]["envelope"][8]["gain"]
    assert abs(mid_in - 0.707107) < 1e-4
    assert abs(mid_out - 0.707107) < 1e-4


def test_blend_hold_lanes_carry_no_envelope():
    """brain-0.2.0 layer-handoff seams: a 'hold' lane rides at full level
    through the blend (no envelope), while 'in'/'out' lanes keep their
    equal-power fades. The outgoing groove holding the floor is the fix for
    seams collapsing to near-silence (jazz-funk verdict, 2026-08-06)."""
    manifest = make_manifest()
    validate_manifest(manifest)
    contract = build_flat_contract(manifest, "cd" * 32, 0, GENERATOR_VERSION)
    blend = next(b for b in contract["blocks"] if b["kind"] == "blend")
    held_ref = blend["lanes"][0]["stem_ref"]
    blend["lanes"][0]["direction"] = "hold"
    blob_paths = {
        ref["content_hash"]: f"/blobs/{ref['content_hash']}"
        for ref in contract["stem_refs"].values()
    }
    plan = compile_render_plan(contract, blob_paths, WORK)
    blend_mix = [s for s in plan["steps"] if s["op"] == "mix"][1]
    held = [i for i in blend_mix["spec"]["inputs"] if held_ref in i["path"]]
    assert len(held) == 1
    assert "envelope" not in held[0]
    faded = [i for i in blend_mix["spec"]["inputs"] if held_ref not in i["path"]]
    assert faded and all("envelope" in i for i in faded)


def test_blend_stutter_roll_fill_lowering():
    """brain-0.3.0 seam announcement: a held lane marked fill='stutter_roll'
    plays its body up to the final bar, then a half-beat slice repeats across
    that bar with rising gains into the downbeat (Steve: seams need 'a drum
    fill or something to indicate a change is about to happen')."""
    manifest = make_manifest()
    validate_manifest(manifest)
    contract = build_flat_contract(manifest, "cd" * 32, 0, GENERATOR_VERSION)
    blend = next(b for b in contract["blocks"] if b["kind"] == "blend")
    rolled_ref = blend["lanes"][0]["stem_ref"]
    blend["lanes"][0]["direction"] = "hold"
    blend["lanes"][0]["fill"] = "stutter_roll"
    gapped_ref = blend["lanes"][1]["stem_ref"]
    blend["lanes"][1]["direction"] = "hold"
    blend["lanes"][1]["fill"] = "gap"
    blob_paths = {
        ref["content_hash"]: f"/blobs/{ref['content_hash']}"
        for ref in contract["stem_refs"].values()
    }
    plan = compile_render_plan(contract, blob_paths, WORK)
    blend_mix = [s for s in plan["steps"] if s["op"] == "mix"][1]
    ins = blend_mix["spec"]["inputs"]

    # Rolled lane: one body input + 8 fill repeats (4/4 → qpb/0.5) with a
    # crescendo, all sourced from a _fillsrc slice.
    fills = [i for i in ins if "_fillsrc" in i["path"] and rolled_ref in i["path"]]
    assert len(fills) == 8
    gains = [f["gain"] for f in fills]
    assert gains == sorted(gains) and gains[-1] > gains[0]
    assert all("envelope" in f and len(f["envelope"]) == 4 for f in fills)
    body = [i for i in ins if rolled_ref in i["path"] and "_fillsrc" not in i["path"]]
    assert len(body) == 1 and "envelope" not in body[0]
    # Body trim stops one bar short of the blend (4-bar blend → 12 qn body).
    body_trim = next(
        s for s in plan["steps"]
        if s["op"] == "trim-range" and s["output"] == body[0]["path"]
    )
    assert body_trim["duration_beats"] == 12.0

    # Gapped lane: single body input, trimmed half a bar short, no fill inputs.
    gap_inputs = [i for i in ins if gapped_ref in i["path"]]
    assert len(gap_inputs) == 1
    gap_trim = next(
        s for s in plan["steps"]
        if s["op"] == "trim-range" and s["output"] == gap_inputs[0]["path"]
    )
    assert gap_trim["duration_beats"] == 14.0


def test_plan_is_deterministic():
    a = json.dumps(build_plan(), sort_keys=True)
    b = json.dumps(build_plan(), sort_keys=True)
    assert a == b


def test_js_round_matches_math_round_semantics():
    assert js_round(2.5) == 3
    assert js_round(-2.5) == -2
    assert js_round(95999.5) == 96000


def test_partial_pass_exit_with_fade_out():
    """Outro-style lane: exit at the block midpoint with a fade — the compiler
    chops the stem in-phase and applies a descending envelope at the end."""
    manifest = make_manifest()
    validate_manifest(manifest)
    contract = build_flat_contract(manifest, "ee" * 32, 0, GENERATOR_VERSION)
    section = contract["blocks"][0]  # 16 bars over the 8-bar sc_a
    lane = section["lanes"][0]
    lane["exit_bar"] = 5           # play bars 1-4 only
    lane["fade_out_beats"] = 8.0
    blob_paths = {
        ref["content_hash"]: f"/blobs/{ref['content_hash']}"
        for ref in contract["stem_refs"].values()
    }
    plan = compile_render_plan(contract, blob_paths, WORK)

    trims = [s for s in plan["steps"] if s["op"] == "trim-range"
             and s["output"].startswith(f"{WORK}/{section['block_id']}")]
    assert len(trims) == 1
    assert trims[0]["start_beat"] == 0.0
    assert trims[0]["duration_beats"] == 16.0  # 4 bars × 4 qn

    first_mix = [s for s in plan["steps"] if s["op"] == "mix"][0]
    lane_inputs = [i for i in first_mix["spec"]["inputs"]
                   if i["path"] == trims[0]["output"]]
    assert len(lane_inputs) == 1
    env = lane_inputs[0]["envelope"]
    assert env[0]["gain"] == 1.0 and env[-1]["gain"] == 0.0
    # Fade ends exactly at the segment end: bar 4 end = 4 bars × 96000.
    assert env[-1]["frame"] == 4 * 96000


def test_partial_pass_mid_loop_entry_is_phase_continuous():
    """half_entry-style lane entering mid-loop at repeats=1: the chop's source
    start matches its timeline position (in-phase)."""
    manifest = make_manifest()
    validate_manifest(manifest)
    contract = build_flat_contract(manifest, "ee" * 32, 0, GENERATOR_VERSION)
    section = contract["blocks"][2]  # sc_b, 8 bars over 8-bar scene (repeats 1)
    lane = section["lanes"][0]
    lane["enter_bar"] = 5
    lane["fade_in_beats"] = 4.0
    blob_paths = {
        ref["content_hash"]: f"/blobs/{ref['content_hash']}"
        for ref in contract["stem_refs"].values()
    }
    plan = compile_render_plan(contract, blob_paths, WORK)

    trims = [s for s in plan["steps"] if s["op"] == "trim-range"
             and s["output"].startswith(f"{WORK}/{section['block_id']}")]
    assert len(trims) == 1
    assert trims[0]["start_beat"] == 16.0     # source bar 5 → in-phase
    assert trims[0]["duration_beats"] == 16.0  # bars 5-8
    last_mix = [s for s in plan["steps"] if s["op"] == "mix"][-1]
    seg = [i for i in last_mix["spec"]["inputs"] if i["path"] == trims[0]["output"]][0]
    assert seg["offset_frames"] == 4 * 96000  # placed at timeline bar 5
