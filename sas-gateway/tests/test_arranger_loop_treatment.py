"""Bar loops (2026-09-13): the `loop` treatment carves a bar range out of a
lane and replays a short SOURCE window from each repeat's downbeat.

LOOP_VECTORS is shared VERBATIM with sas-app's
src/main/services/arranger/__tests__/ableton-mix-export-loops.test.ts — the
render compiler and the Ableton exporter must agree on every repeat."""
import json

from app.services.arranger.contract import GENERATOR_VERSION, validate_manifest
from app.services.arranger.flat_generator import build_flat_contract
from app.worker.compiler import (
    _carved_bars,
    _loop_range,
    _loop_window,
    compile_render_plan,
    js_round,
)
from tests.arranger_fixtures import make_manifest

WORK = "/tmp/work"
QPB = 4.0  # the flat fixture is 4/4
FPQ = 48000 * 60.0 / 120.0  # fixture: 48 kHz, 120 bpm

# (bar, params, stem_bars, length_bars, (start_bar, end_bar, window_bars, src_bar) | None)
LOOP_VECTORS = [
    (5, {"bars": 4, "window_bars": 1, "src_bar": 1}, 8, 16, (5, 8, 1, 1)),
    (3, {"bars": 3, "window_bars": 2, "src_bar": 5}, 8, 16, (3, 5, 2, 5)),
    (6, {"window_bars": 2}, 8, 16, (6, 7, 2, 6)),
    (14, {}, 8, 16, (14, 14, 1, 6)),
    (15, {"bars": 8, "window_bars": 99, "src_bar": 8}, 4, 16, (15, 16, 4, 1)),
    (8, {"window_bars": 2, "src_bar": 8}, 8, 16, (8, 9, 2, 7)),
    (17, {"bars": 2}, 8, 16, None),
    (0, {}, 8, 16, None),
]


def _contract_with_treatments(treatments):
    """Flat contract whose FIRST section block (blk_01: 16 bars; lane 0
    enters at bar 1 over an 8-bar stem) gains the given treatments, each
    bound to lane 0's stem_ref."""
    manifest = make_manifest()
    validate_manifest(manifest)
    contract = build_flat_contract(manifest, "cd" * 32, 0, GENERATOR_VERSION)
    section = next(b for b in contract["blocks"] if b["kind"] == "section")
    ref = section["lanes"][0]["stem_ref"]
    section["treatments"] = [dict(t, stem_ref=ref) for t in treatments]
    return contract, section, ref


def _loop(bar, params):
    return _contract_with_treatments([{"bar": bar, "type": "loop", "params": params}])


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


def _ref_inputs(plan, contract, section, ref):
    """Every section mix input sourced from `ref`'s stem, with its duration in
    quarter notes, sorted by offset: [(input, duration_qn)]."""
    stem_path = f"/blobs/{contract['stem_refs'][ref]['content_hash']}"
    durations = {stem_path: contract["stem_refs"][ref]["bars"] * QPB}
    for step in plan["steps"]:
        if step["op"] == "trim-range" and step["input"] == stem_path:
            durations[step["output"]] = step["duration_beats"]
    inputs = _block_mix_inputs(plan, section["block_id"])
    picked = [(i, durations[i["path"]]) for i in inputs if i["path"] in durations]
    return sorted(picked, key=lambda pair: pair[0]["offset_frames"])


def _assert_tiles(pairs, total_qn):
    """The lane's plain spans plus its loop repeats cover [0, total) exactly
    once — no bar doubled, none dropped."""
    cursor = 0.0
    for inp, duration_qn in pairs:
        assert inp["offset_frames"] == js_round(cursor * FPQ)
        cursor += duration_qn
    assert cursor == total_qn


def test_loop_geometry_vectors():
    for bar, params, stem_bars, length_bars, expected in LOOP_VECTORS:
        t = {"stem_ref": "r", "bar": bar, "type": "loop", "params": params}
        span = _loop_range(t, length_bars)
        if expected is None:
            assert span is None, (bar, params)
            continue
        assert span == expected[:2], (bar, params)
        assert _loop_window(t, stem_bars) == expected[2:], (bar, params)


def test_loop_carves_range_and_replays_one_bar():
    contract, section, ref = _loop(5, {"bars": 4, "window_bars": 1, "src_bar": 1})
    assert _carved_bars(section) == {ref: {5, 6, 7, 8}}
    plan = _plan(contract)

    trims = [s for s in plan["steps"] if s["op"] == "trim-range" and "_t5_loop" in s["output"]]
    assert trims == [
        {
            "op": "trim-range",
            "input": f"/blobs/{contract['stem_refs'][ref]['content_hash']}",
            "output": f"{WORK}/{section['block_id']}_{ref}_t5_loop_w1.wav",
            "bpm": contract["project_bpm"],
            "start_beat": 0.0,
            "duration_beats": 4.0,
        }
    ]
    pairs = _ref_inputs(plan, contract, section, ref)
    loops = [inp for inp, _ in pairs if "_t5_loop" in inp["path"]]
    assert [i["offset_frames"] for i in loops] == [
        js_round((b - 1) * QPB * FPQ) for b in (5, 6, 7, 8)
    ]
    # Hard cuts (sample parity with the exported clips) at the layer's gain.
    assert all("envelope" not in i for i in loops)
    assert len({inp["gain"] for inp, _ in pairs}) == 1
    _assert_tiles(pairs, 64.0)
    assert json.dumps(plan, sort_keys=True) == json.dumps(_plan(contract), sort_keys=True)


def test_loop_ragged_range_ends_on_window_head_and_resumes_in_phase():
    # bars 3-5 replay source bars 5-6: a 2-bar repeat, then a 1-bar head.
    contract, section, ref = _loop(3, {"bars": 3, "window_bars": 2, "src_bar": 5})
    plan = _plan(contract)
    trims = sorted(
        (s["output"].rsplit("_", 1)[-1], s["start_beat"], s["duration_beats"])
        for s in plan["steps"]
        if s["op"] == "trim-range" and "_t3_loop" in s["output"]
    )
    assert trims == [("w1.wav", 16.0, 4.0), ("w2.wav", 16.0, 8.0)]
    pairs = _ref_inputs(plan, contract, section, ref)
    loops = [inp for inp, _ in pairs if "_t3_loop" in inp["path"]]
    assert [i["offset_frames"] for i in loops] == [js_round(8 * FPQ), js_round(16 * FPQ)]
    # The lane resumes at bar 6 on source offset 20 qn (in phase), not bar 1.
    resume = next(
        s for s in plan["steps"]
        if s["op"] == "trim-range" and s["output"].endswith(f"{ref}_s1_p0.wav")
    )
    assert resume["start_beat"] == 20.0 and resume["duration_beats"] == 12.0
    _assert_tiles(pairs, 64.0)


def test_loop_pans_with_its_layer():
    contract, section, ref = _loop(9, {"bars": 2})
    contract["mix"]["stem_pan"] = {ref: 0.25}
    inputs = _block_mix_inputs(_plan(contract), section["block_id"])
    loops = [i for i in inputs if "_t9_loop" in i["path"]]
    assert len(loops) == 2 and all(i["pan"] == 0.25 for i in loops)


def test_loop_outside_block_compiles_like_no_treatment():
    looped, section, _ref = _loop(17, {"bars": 2})
    assert _carved_bars(section) == {}
    plain, _section, _ = _contract_with_treatments([])
    assert json.dumps(_plan(looped), sort_keys=True) == json.dumps(_plan(plain), sort_keys=True)
