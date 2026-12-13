"""Lane `source_offset_beats` (S-056, the Local Arranger contract addition).

Pinned wording (sas-app-mgmt docs/programs/local-arranger.md §4): the lane's
loop phase in quarter-note beats (taken modulo the loop length) at the
downbeat of its enter_bar; absent = today's block-anchored phase, an implicit
(enter_bar − 1) × beatsPerBar mod loopBeats; present, it replaces that anchor
and the passes continue in phase from there.

Geometry is asserted in quarter notes at 120 bpm / 48 kHz (24000 frames/qn),
straight off the render plan — no audio is rendered.
"""
import copy
import json

from pathlib import Path

import pytest

from app.services.arranger import seam_bed
from app.worker import compiler
from app.worker.compiler import compile_render_plan, qn_per_bar
from app.worker.duel_render import truncate_tail
from tests.arranger_fixtures import fake_sha

FPQ = 24000  # frames per quarter note at 120 bpm, 48 kHz
WORK = "/tmp/offset-work"
GOLDEN = Path(__file__).resolve().parent / "fixtures" / "compiler_golden"


def _ref(name, bars, scene="sc_a"):
    return {"content_hash": fake_sha(name), "scene_id": scene, "track_id": f"t_{name}",
            "role": None, "family": None, "bars": bars}


def _section(block_id, bars, lanes, ts="4/4", treatments=None):
    block = {"block_id": block_id, "kind": "section", "scene_id": "sc_a",
             "length_bars": bars, "time_signature": ts, "lanes": lanes}
    if treatments:
        block["treatments"] = treatments
    return block


def _lane(ref, enter=1, **extra):
    return {"stem_ref": ref, "enter_bar": enter, "fade_in_beats": 0, **extra}


def _contract(blocks, refs):
    return {"contract_version": "arrangement/0", "project_bpm": 120.0, "sample_rate": 48000,
            "stem_refs": refs, "blocks": blocks, "mix": {"stem_gain_db": {}}}


def _compile(contract):
    blob_paths = {r["content_hash"]: f"/blobs/{r['content_hash']}"
                  for r in contract["stem_refs"].values()}
    return compile_render_plan(contract, blob_paths, WORK)


def _mix_inputs(plan, block_id):
    mix = next(s for s in plan["steps"]
               if s["op"] == "mix" and s["output"] == f"{WORK}/{block_id}.wav")
    return mix["spec"]["inputs"]


def _clips(plan, contract, block_id, ref_id):
    """(timeline_qn, source_qn, duration_qn) for every plain-lane input of
    ref_id in the block — what the render actually plays, in play order.
    Treatment inputs (work files tagged _t<bar>_) are left out."""
    ref = contract["stem_refs"][ref_id]
    blob = f"/blobs/{ref['content_hash']}"
    block = next(b for b in contract["blocks"] if b["block_id"] == block_id)
    loop_qn = ref["bars"] * qn_per_bar(block["time_signature"])
    trims = {s["output"]: s for s in plan["steps"] if s["op"] == "trim-range"}
    out = []
    for inp in _mix_inputs(plan, block_id):
        if inp["path"] == blob:
            src, dur = 0.0, loop_qn
        elif inp["path"] in trims and trims[inp["path"]]["input"] == blob:
            if f"_{ref_id}_t" in inp["path"]:
                continue
            src, dur = trims[inp["path"]]["start_beat"], trims[inp["path"]]["duration_beats"]
        else:
            continue
        out.append((inp["offset_frames"] / FPQ, src, dur))
    return out


def _source_at(clips, t):
    """Source position (qn) the render plays at timeline qn t; None = silent."""
    for start, src, dur in clips:
        if start <= t < start + dur:
            return src + (t - start)
    return None


def _segs(*args, **kwargs):
    return [(s.start_qn, s.src_qn, s.dur_qn) for s in compiler.lane_segments(*args, **kwargs)]


# ---------------------------------------------------------------------------
# Pure geometry: lane_segments
# ---------------------------------------------------------------------------

def test_absent_offset_is_block_anchored():
    assert _segs(1, 8, enter_bar=1, loop_bars=4, qpb=4.0) == [(0.0, 0.0, 16.0), (16.0, 0.0, 16.0)]
    assert all(s.full for s in compiler.lane_segments(1, 8, enter_bar=1, loop_bars=4, qpb=4.0))
    # Entering at bar 3 of a 4-bar loop plays loop bar 3 (implicit offset 8).
    assert _segs(3, 8, enter_bar=3, loop_bars=4, qpb=4.0) == [(8.0, 8.0, 8.0), (16.0, 0.0, 16.0)]


def test_offset_replaces_the_block_anchor():
    """A guest run entering mid-block starts from ITS loop's bar 1 (offset 0),
    where the block anchor would have started it at loop bar 5."""
    absent = _segs(5, 8, enter_bar=5, loop_bars=8, qpb=4.0)
    assert absent == [(16.0, 16.0, 16.0)]
    assert _segs(5, 8, enter_bar=5, loop_bars=8, qpb=4.0, source_offset_beats=0) == [
        (16.0, 0.0, 16.0)
    ]


def test_offset_off_the_bar_grid_wraps_mid_bar():
    assert _segs(1, 4, enter_bar=1, loop_bars=2, qpb=4.0, source_offset_beats=2.5) == [
        (0.0, 2.5, 5.5), (5.5, 0.0, 8.0), (13.5, 0.0, 2.5)
    ]


def test_offset_is_taken_modulo_the_loop():
    kw = dict(enter_bar=1, loop_bars=2, qpb=4.0)
    assert _segs(1, 4, source_offset_beats=10.5, **kw) == _segs(1, 4, source_offset_beats=2.5, **kw)
    # A whole number of loops is phase 0: whole passes, the stem file untrimmed.
    whole = compiler.lane_segments(1, 4, source_offset_beats=16.0, **kw)
    assert [(s.start_qn, s.src_qn, s.dur_qn) for s in whole] == [(0.0, 0.0, 8.0), (8.0, 0.0, 8.0)]
    assert all(s.full for s in whole)


def test_offset_is_measured_from_the_enter_bar_downbeat():
    """A span that starts after the lane's entry (a carve split it) is phased
    from the enter_bar downbeat: bar 4 is 3 bars after bar 1."""
    assert _segs(4, 5, enter_bar=1, loop_bars=4, qpb=4.0, source_offset_beats=2.0) == [
        (12.0, 14.0, 2.0), (14.0, 0.0, 6.0)
    ]


@pytest.mark.parametrize("ts", ["4/4", "3/4", "6/8", "7/8", "5/4", "12/8", "2/2"])
def test_offset_equal_to_the_implicit_anchor_is_the_legacy_geometry(ts):
    """Mixed meters: beatsPerBar is in quarter notes (6/8 → 3). Present with
    the implicit value (enter_bar − 1) × qpb mod loopBeats must reproduce the
    block-anchored geometry exactly, in every meter."""
    qpb = qn_per_bar(ts)
    for loop_bars in range(1, 6):
        for enter in range(1, 10):
            implicit = ((enter - 1) * qpb) % (loop_bars * qpb)
            for span_enter in range(enter, 11):
                for span_end in range(span_enter, 13):
                    legacy = compiler.lane_segments(
                        span_enter, span_end, enter_bar=enter, loop_bars=loop_bars, qpb=qpb)
                    offset = compiler.lane_segments(
                        span_enter, span_end, enter_bar=enter, loop_bars=loop_bars, qpb=qpb,
                        source_offset_beats=implicit)
                    assert [(s.start_qn, s.src_qn, s.dur_qn, s.full) for s in offset] == [
                        (s.start_qn, s.src_qn, s.dur_qn, s.full) for s in legacy
                    ], (ts, loop_bars, enter, span_enter, span_end)


def test_non_finite_offset_is_rejected():
    with pytest.raises(ValueError):
        compiler.lane_segments(1, 4, enter_bar=1, loop_bars=2, qpb=4.0,
                               source_offset_beats=float("nan"))


# ---------------------------------------------------------------------------
# The render plan
# ---------------------------------------------------------------------------

def test_continuous_run_across_blocks_never_restarts():
    """a's kick (4-bar loop) plays through a 6-bar a instance into an 8-bar b
    instance: b's lane carries the run's phase (24 qn mod 16 = 8), so the
    source position is the run's own clock across the boundary."""
    refs = {"kick": _ref("kick", 4)}
    contract = _contract(
        [_section("A", 6, [_lane("kick")]),
         _section("B", 8, [_lane("kick", source_offset_beats=8.0)])],
        refs,
    )
    plan = _compile(contract)
    a = _clips(plan, contract, "A", "kick")
    b = _clips(plan, contract, "B", "kick")
    assert b == [(0.0, 8.0, 8.0), (8.0, 0.0, 16.0), (24.0, 0.0, 8.0)]
    # Sample every 16th note of the song: source == song position mod 16.
    for k in range(int((24 + 32) * 4)):
        t = k / 4
        src = _source_at(a, t) if t < 24 else _source_at(b, t - 24)
        assert src == pytest.approx(t % 16.0), t
    # Frames: b's first wrap lands 8 qn in.
    assert [i["offset_frames"] for i in _mix_inputs(plan, "B")] == [0, 8 * FPQ, 24 * FPQ]


def test_guest_run_entering_mid_block_then_continuing():
    """A guest (8-bar loop) enters an instance at bar 5 with its run's phase 0
    and continues into the next instance at phase 16."""
    refs = {"pad": _ref("pad", 8, scene="sc_other")}
    contract = _contract(
        [_section("B1", 8, [_lane("pad", enter=5, source_offset_beats=0)]),
         _section("C1", 8, [_lane("pad", source_offset_beats=16)])],
        refs,
    )
    plan = _compile(contract)
    assert _clips(plan, contract, "B1", "pad") == [(16.0, 0.0, 16.0)]
    assert _clips(plan, contract, "C1", "pad") == [(0.0, 16.0, 16.0), (16.0, 0.0, 16.0)]


def test_mixed_meter_6_8_offset():
    """6/8: a bar is 3 quarter notes. A 4-bar 6/8 loop is 12 qn; entering at
    bar 2 with a dotted-quarter offset (1.5 qn)."""
    refs = {"arp": _ref("arp", 4)}
    contract = _contract(
        [_section("S", 8, [_lane("arp", enter=2, source_offset_beats=1.5)], ts="6/8"),
         _section("T", 8, [_lane("arp", enter=2)], ts="6/8")],
        refs,
    )
    plan = _compile(contract)
    assert _clips(plan, contract, "S", "arp") == [(3.0, 1.5, 10.5), (13.5, 0.0, 10.5)]
    # Absent in 6/8: implicit (2 − 1) × 3 = 3 qn → loop bar 2.
    assert _clips(plan, contract, "T", "arp") == [(3.0, 3.0, 9.0), (12.0, 0.0, 12.0)]
    assert [i["offset_frames"] for i in _mix_inputs(plan, "S")] == [3 * FPQ, int(13.5 * FPQ)]


def test_offset_lane_honours_exit_bar_and_fade_out():
    refs = {"bass": _ref("bass", 4)}
    lane = _lane("bass", source_offset_beats=2.0, exit_bar=4, fade_out_beats=4.0)
    contract = _contract([_section("S", 8, [lane])], refs)
    plan = _compile(contract)
    assert _clips(plan, contract, "S", "bass") == [(0.0, 2.0, 12.0)]
    env = _mix_inputs(plan, "S")[0]["envelope"]
    assert env[0] == {"frame": 8 * FPQ, "gain": 1.0}
    assert env[-1] == {"frame": 12 * FPQ, "gain": 0.0}  # exit_bar 4's downbeat


def test_offset_fade_in_spans_the_loop_wrap():
    """A 4-beat fade-in on a run whose first pass is 1 beat long ramps over
    4 beats across the wrap — the run's fade, not clamped to the edge piece."""
    refs = {"hat": _ref("hat", 1)}
    lane = _lane("hat", source_offset_beats=3.0, fade_in_beats=4.0)
    contract = _contract([_section("S", 2, [lane])], refs)
    plan = _compile(contract)
    assert _clips(plan, contract, "S", "hat") == [(0.0, 3.0, 1.0), (1.0, 0.0, 4.0), (5.0, 0.0, 3.0)]
    first, second, third = _mix_inputs(plan, "S")
    curve = compiler._env(0, 4 * FPQ, "in")
    assert first["envelope"] == curve
    assert second["envelope"] == curve
    assert "envelope" not in third


def test_offset_fade_out_spans_the_loop_wrap():
    refs = {"hat": _ref("hat", 1)}
    lane = _lane("hat", source_offset_beats=1.0, fade_out_beats=4.0)
    contract = _contract([_section("S", 2, [lane])], refs)
    plan = _compile(contract)
    # 8 qn from phase 1: 3 + 4 + 1.
    assert _clips(plan, contract, "S", "hat") == [(0.0, 1.0, 3.0), (3.0, 0.0, 4.0), (7.0, 0.0, 1.0)]
    first, second, third = _mix_inputs(plan, "S")
    curve = compiler._env(4 * FPQ, 8 * FPQ, "out")
    assert "envelope" not in first
    assert second["envelope"] == curve
    assert third["envelope"] == curve


def test_carve_on_an_offset_lane_keeps_the_run_phase():
    """A treatment carving bar 3 splits the lane; the span after it resumes
    where the run's clock is, not where the block anchor would put it."""
    refs = {"kick": _ref("kick", 4)}
    lane = _lane("kick", source_offset_beats=4.0)
    contract = _contract(
        [_section("S", 8, [lane], treatments=[
            {"stem_ref": "kick", "bar": 3, "type": "gap", "params": {"beats": 4}}])],
        refs,
    )
    plan = _compile(contract)
    clips = _clips(plan, contract, "S", "kick")
    assert clips == [(0.0, 4.0, 8.0), (12.0, 0.0, 16.0), (28.0, 0.0, 4.0)]


def test_repeated_stem_lanes_in_one_block_get_their_own_work_files():
    """Literal lowering emits one lane per on-run, so one stem can appear as
    two lanes of a block (a mask "11001100"). Each keeps its own trims."""
    refs = {"lead": _ref("lead", 8)}
    contract = _contract(
        [_section("S", 8, [_lane("lead", exit_bar=3), _lane("lead", enter=5, exit_bar=7)])],
        refs,
    )
    plan = _compile(contract)
    trims = [s for s in plan["steps"] if s["op"] == "trim-range"]
    assert len({t["output"] for t in trims}) == 2
    assert _clips(plan, contract, "S", "lead") == [(0.0, 0.0, 8.0), (16.0, 16.0, 8.0)]


def _canonical(plan):
    """Work-file names are private to a plan: rename them by first use."""
    names = {}
    for token in _paths(plan):
        names.setdefault(token, f"<w{len(names)}>")
    text = json.dumps(plan)
    for token, alias in names.items():
        text = text.replace(json.dumps(token), json.dumps(alias))
    return json.loads(text)


def _paths(plan):
    out = []
    for s in plan["steps"]:
        for key in ("input", "output"):
            if isinstance(s.get(key), str) and s[key].startswith("/tmp/"):
                out.append(s[key])
        for p in s.get("inputs") or []:
            if isinstance(p, str):
                out.append(p)
        for inp in (s.get("spec") or {}).get("inputs") or []:
            if inp["path"].startswith("/tmp/"):
                out.append(inp["path"])
    return out


@pytest.mark.parametrize("name", ["loop-cycle", "rhythm-cycle", "flat-seed0"])
def test_golden_contracts_with_the_implicit_offset_render_the_same(name):
    """Stamp every section lane of a real draft with its implicit offset:
    the plan is the golden one (work-file names aside)."""
    doc = json.loads((GOLDEN / f"{name}.json").read_text())
    contract = copy.deepcopy(doc["contract"])
    for block in contract["blocks"]:
        if block["kind"] != "section":
            continue
        qpb = qn_per_bar(block.get("time_signature", "4/4"))
        for lane in block["lanes"]:
            loop_qn = contract["stem_refs"][lane["stem_ref"]]["bars"] * qpb
            lane["source_offset_beats"] = ((max(1, lane.get("enter_bar", 1)) - 1) * qpb) % loop_qn
    plan = compile_render_plan(contract, doc["blob_paths"], doc["work_dir"])
    assert _canonical(plan) == _canonical(doc["plan"])


# ---------------------------------------------------------------------------
# Callers that re-window a section: duel clips, AI seam context
# ---------------------------------------------------------------------------

def test_duel_tail_window_carries_an_offset_lanes_phase():
    refs = {"pad": _ref("pad", 8), "kick": _ref("kick", 4)}
    section = _section("S", 16, [
        _lane("pad", source_offset_beats=4.0),              # playing across the cut
        _lane("kick", enter=11, source_offset_beats=2.0),   # enters inside the window
        _lane("kick", enter=3, exit_bar=6),                 # legacy lane, gone before it
    ])
    tail = truncate_tail(section, 8, 8)
    assert tail["length_bars"] == 8
    pad, kick = tail["lanes"]
    assert pad["enter_bar"] == 1 and pad["source_offset_beats"] == 36.0  # 4 + 8 bars × 4
    assert kick["enter_bar"] == 3 and kick["source_offset_beats"] == 2.0

    full = _contract([section], refs)
    cut = _contract([{**tail, "block_id": "T"}], refs)
    full_plan, cut_plan = _compile(full), _compile(cut)
    for ref_id in ("pad", "kick"):
        whole = _clips(full_plan, full, "S", ref_id)
        window = _clips(cut_plan, cut, "T", ref_id)
        for k in range(8 * 4 * 4):
            t = k / 4
            assert _source_at(window, t) == _source_at(whole, 32 + t), (ref_id, t)


def test_duel_tail_window_leaves_offset_free_lanes_alone():
    section = _section("S", 16, [_lane("pad"), _lane("kick", enter=12)])
    tail = truncate_tail(section, 8, 8)
    assert all("source_offset_beats" not in lane for lane in tail["lanes"])


def test_seam_context_window_sources_an_offset_lane_in_phase(monkeypatch, tmp_path):
    calls = []
    monkeypatch.setattr(seam_bed, "_tool", lambda *args: calls.append(args))
    refs = {"pad": _ref("pad", 4)}
    section = _section("S", 8, [_lane("pad", source_offset_beats=6.0)])
    inputs, frames = seam_bed._section_window_inputs(
        section, tail=True, window_bars=2, exclude=set(), stem_refs=refs,
        blob_paths={refs["pad"]["content_hash"]: "/blobs/pad"}, stem_gain_db={},
        stem_pan={}, bpm=120.0, sr=48000, work_dir=str(tmp_path), tag="ctx",
    )
    # Window = bars 7-8 (24..32 qn). Run phase at 24 qn: (6 + 24) mod 16 = 14.
    trims = [dict(zip(c[1::2], c[2::2])) for c in calls if c[0] == "trim-range"]
    assert [(float(t["--start-beat"]), float(t["--duration-beats"])) for t in trims] == [
        (14.0, 2.0), (0.0, 6.0)
    ]
    assert [i["offset_frames"] for i in inputs] == [0, 2 * FPQ]
    assert frames == 8 * FPQ


# ---------------------------------------------------------------------------
# Sample level: the staged sas-audio-tool plays what the geometry says
# ---------------------------------------------------------------------------

def _tool_path():
    from tests.test_arranger_loop_cycle import _tool_path as staged
    return staged()


def _render_blocks(contract, blob_paths, work):
    """Run a plan's trims + block mixes (no concat/master) → {block_id: frames}."""
    import wave

    import numpy as np

    from app.worker import render

    plan = compile_render_plan(contract, blob_paths, str(work))
    steps = [s for s in plan["steps"] if s["op"] in ("trim-range", "mix")]
    render.execute_plan({"steps": steps}, str(work), blob_paths=blob_paths)
    out = {}
    for block in contract["blocks"]:
        with wave.open(str(work / f"{block['block_id']}.wav"), "rb") as w:
            out[block["block_id"]] = np.frombuffer(
                w.readframes(w.getnframes()), dtype=np.int16).reshape(-1, 2)
    return out


@pytest.mark.skipif(not _tool_path().exists(),
                    reason="staged sas-audio-tool not found — `npm run build:native:tool` in sas-app")
def test_offset_runs_render_sample_exact(tmp_path, monkeypatch):
    np = pytest.importorskip("numpy")
    import wave

    from app.config import settings

    monkeypatch.setattr(settings, "arranger_audio_tool_path", str(_tool_path()))
    loop_frames = 12 * FPQ  # a 3-bar 4/4 loop at 120 bpm / 48 kHz
    idx = np.arange(loop_frames, dtype=np.int64)
    # Prime-period saws: any misplaced source frame shows up.
    stem = np.stack([(idx % 4001 - 2000) * 3, (idx % 3989 - 1994) * 3], axis=1).astype(np.int16)
    path = tmp_path / "kick.wav"
    with wave.open(str(path), "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(48000)
        w.writeframes(stem.tobytes())
    refs = {"kick": _ref("kick", 3)}
    blob_paths = {refs["kick"]["content_hash"]: str(path)}

    def render(blocks, name):
        work = tmp_path / name
        work.mkdir()
        return _render_blocks(_contract(blocks, refs), blob_paths, work)

    # One 7-bar run vs the same run as a 2-bar block + a 5-bar block that
    # carries the run's phase (8 qn): the audio is the same, sample for sample.
    whole = render([_section("W", 7, [_lane("kick")])], "whole")["W"]
    split = render([_section("A", 2, [_lane("kick")]),
                    _section("B", 5, [_lane("kick", source_offset_beats=8.0)])], "split")
    assert np.array_equal(np.concatenate([split["A"], split["B"]]), whole)

    # Off the bar grid: a dotted-quarter phase plays source (1.5 qn + t) mod loop.
    got = render([_section("O", 4, [_lane("kick", source_offset_beats=1.5)])], "offgrid")["O"]
    headroom = 10.0 ** (compiler.BLOCK_HEADROOM_DB / 20.0)
    pos = (int(1.5 * FPQ) + np.arange(16 * FPQ)) % loop_frames
    expected = np.floor(stem[pos].astype(np.float64) * headroom + 0.5)
    assert float(np.abs(got.astype(np.float64) - expected).max()) <= 1.0


# ---------------------------------------------------------------------------
# Package parity (S-053 types.ts): StemRef.time_signature, SectionLane.gain_db
# ---------------------------------------------------------------------------

def test_cross_meter_guest_loops_by_its_own_length():
    """A 4-bar 4/4 stem (16 qn) under a 6/8 host (3 qn bars): the loop wraps
    every 16 qn, not every 4 × 3. Absent offset = the implicit block anchor."""
    refs = {"kick": {**_ref("kick", 4), "time_signature": "4/4"}}
    contract = _contract(
        [_section("S", 8, [_lane("kick")], ts="6/8"),
         _section("T", 8, [_lane("kick", enter=3, source_offset_beats=4.0)], ts="6/8")],
        refs,
    )
    plan = _compile(contract)
    blob = f"/blobs/{refs['kick']['content_hash']}"
    s_inputs = _mix_inputs(plan, "S")
    assert [i["offset_frames"] for i in s_inputs] == [0, 16 * FPQ]
    assert s_inputs[0]["path"] == blob  # a whole 16-qn pass: the stem, untrimmed
    trims = {s["output"]: s for s in plan["steps"] if s["op"] == "trim-range"}
    tail = trims[s_inputs[1]["path"]]
    assert (tail["start_beat"], tail["duration_beats"]) == (0.0, 8.0)
    # Entering 6/8 bar 3 (6 qn in) at phase 4: 12 qn to the wrap, then 6 more.
    t_inputs = _mix_inputs(plan, "T")
    assert [i["offset_frames"] for i in t_inputs] == [6 * FPQ, 18 * FPQ]
    assert [(trims[i["path"]]["start_beat"], trims[i["path"]]["duration_beats"])
            for i in t_inputs] == [(4.0, 12.0), (0.0, 6.0)]


@pytest.mark.parametrize("name", ["loop-cycle", "rhythm-cycle", "kitchen-sink"])
def test_a_stem_meter_equal_to_the_block_meter_changes_nothing(name):
    doc = json.loads((GOLDEN / f"{name}.json").read_text())
    contract = copy.deepcopy(doc["contract"])
    meter = {}
    for block in contract["blocks"]:
        if block["kind"] == "section":
            for lane in block["lanes"]:
                meter.setdefault(lane["stem_ref"], block.get("time_signature", "4/4"))
    for ref_id, ts in meter.items():
        contract["stem_refs"][ref_id]["time_signature"] = ts
    if name == "kitchen-sink":  # l3/c6 play in 6/8 and 7/8: only stamp one-meter stems
        for ref_id in ("l3", "c6"):
            contract["stem_refs"][ref_id].pop("time_signature")
    plan = compile_render_plan(contract, doc["blob_paths"], doc["work_dir"])
    assert json.dumps(plan) == json.dumps(doc["plan"])


def test_lane_gain_db_rides_on_top_of_the_stem_gain():
    refs = {"lead": _ref("lead", 8)}
    contract = _contract(
        [_section("S", 8, [_lane("lead", exit_bar=3, gain_db=-6.0),
                           _lane("lead", enter=5, exit_bar=7)])],
        refs,
    )
    contract["mix"]["stem_gain_db"] = {"lead": 2.0}
    plan = _compile(contract)
    quiet, plain = _mix_inputs(plan, "S")
    assert quiet["gain"] == compiler._lin_gain(-4.0)
    assert plain["gain"] == compiler._lin_gain(2.0)


def test_a_treatment_gain_db_rides_on_top_of_the_stem_gain():
    """Contract 0.3.0 (S-063): placed treatments carry their lane's gain as
    ContractTreatment.gain_db; the render must play them at that level."""
    refs = {"kick": _ref("kick", 4)}
    treatments = [{"stem_ref": "kick", "bar": 2, "type": "reverse_bar", "gain_db": -6.0},
                  {"stem_ref": "kick", "bar": 4, "type": "reverse_bar"}]
    contract = _contract([_section("S", 4, [_lane("kick", exit_bar=2)], treatments=treatments)], refs)
    contract["mix"]["stem_gain_db"] = {"kick": 1.5}
    plan = _compile(contract)
    reversed_inputs = [i for i in _mix_inputs(plan, "S") if "_t2_" in i["path"] or "_t4_" in i["path"]]
    gains = {("t2" if "_t2_" in i["path"] else "t4"): i["gain"] for i in reversed_inputs}
    assert gains == {"t2": compiler._lin_gain(-4.5), "t4": compiler._lin_gain(1.5)}


# ---------------------------------------------------------------------------
# Blends longer than their stem loop (S-077, mgmt option (b), D-045)
# ---------------------------------------------------------------------------

def _blend(block_id, bars, lanes):
    return {"block_id": block_id, "kind": "blend", "from_scene": "sc_a", "to_scene": "sc_b",
            "length_bars": bars, "time_signature": "4/4", "lanes": lanes}


def _blend_reads(plan, block_id, ref):
    trims = {s["output"]: s for s in plan["steps"] if s["op"] == "trim-range"}
    out = []
    for inp in _mix_inputs(plan, block_id):
        t = trims.get(inp["path"])
        if t and t["input"].endswith(fake_sha(ref)) and "fillsrc" not in inp["path"]:
            out.append((inp["offset_frames"] / FPQ, t["start_beat"], t["duration_beats"],
                        inp.get("envelope")))
    return out


def test_a_held_blend_longer_than_its_stem_keeps_looping():
    """A 1-bar hat held through a 2-bar blend with a gap fill: a 6-beat body
    from a 4-beat stem plays 4 + 2 (the loop wraps), never 6 beats of a
    4-beat file (2 beats of silence before the gap)."""
    refs = {"hat": _ref("hat", 1)}
    plan = _compile(_contract([_blend("X", 2, [{"stem_ref": "hat", "direction": "hold", "fill": "gap"}])],
                              refs))
    assert [r[:3] for r in _blend_reads(plan, "X", "hat")] == [(0.0, 0.0, 4.0), (4.0, 0.0, 2.0)]
    assert all(r[3] is None for r in _blend_reads(plan, "X", "hat"))
    names = [i["path"] for i in _mix_inputs(plan, "X")]
    assert all(n.endswith("_hold.wav") for n in names)  # every piece is a blend body


def test_a_crossfading_blend_longer_than_its_stem_loops_under_one_curve():
    refs = {"pad": _ref("pad", 1)}
    plan = _compile(_contract([_blend("X", 3, [{"stem_ref": "pad", "direction": "out"}])], refs))
    reads = _blend_reads(plan, "X", "pad")
    assert [r[:3] for r in reads] == [(0.0, 0.0, 4.0), (4.0, 0.0, 4.0), (8.0, 0.0, 4.0)]
    curve = compiler._env(0, 12 * FPQ, "out")
    assert all(r[3] == curve for r in reads)  # the block-wide crossfade on every piece


def test_a_blend_that_fits_its_stem_is_one_read_as_before():
    refs = {"pad": _ref("pad", 4)}
    plan = _compile(_contract([_blend("X", 2, [{"stem_ref": "pad", "direction": "in"}])], refs))
    reads = _blend_reads(plan, "X", "pad")
    assert [r[:3] for r in reads] == [(0.0, 8.0, 8.0)]
    assert [i["path"] for i in _mix_inputs(plan, "X")] == [f"{WORK}/X_pad_in.wav"]


# ---------------------------------------------------------------------------
# S-078 (D-045): the legacy quirks, fixed
# ---------------------------------------------------------------------------

def test_an_offset_free_fade_is_the_runs_own_curve_across_passes():
    """J13 fixed: a 1-bar loop fading in over 8 beats ramps over all 8 — the
    curve spans the loop wrap instead of being clamped to the first pass."""
    refs = {"hat": _ref("hat", 1)}
    plan = _compile(_contract([_section("S", 2, [_lane("hat", fade_in_beats=8.0)])], refs))
    first, second = _mix_inputs(plan, "S")
    curve = compiler._env(0, 8 * FPQ, "in")
    assert first["envelope"] == curve and second["envelope"] == curve


def test_an_offset_free_fade_out_spans_the_last_wrap_too():
    refs = {"hat": _ref("hat", 1)}
    plan = _compile(_contract([_section("S", 2, [_lane("hat", fade_out_beats=6.0)])], refs))
    first, second = _mix_inputs(plan, "S")
    curve = compiler._env(2 * FPQ, 8 * FPQ, "out")
    assert first["envelope"] == curve and second["envelope"] == curve


def test_a_fade_that_fits_its_edge_pass_is_unchanged():
    refs = {"pad": _ref("pad", 2)}
    plan = _compile(_contract([_section("S", 4, [_lane("pad", fade_in_beats=4.0)])], refs))
    first, second = _mix_inputs(plan, "S")
    assert first["envelope"] == compiler._env(0, 4 * FPQ, "in") and "envelope" not in second


def test_a_stutter_roll_slice_wraps_into_the_loop():
    """A 1-bar hat held through a 2-bar blend: the roll slices the beat the
    loop is on at the body's end (mod the loop), never past the stem's end."""
    refs = {"hat": _ref("hat", 1)}
    plan = _compile(_contract(
        [_blend("X", 2, [{"stem_ref": "hat", "direction": "hold", "fill": "stutter_roll"}])], refs))
    [slice_trim] = [s for s in plan["steps"] if s["op"] == "trim-range" and s["output"].endswith("_fillsrc.wav")]
    assert slice_trim["start_beat"] == 0.0 and slice_trim["duration_beats"] == 0.5


def test_a_stutter_roll_on_a_long_stem_is_unchanged():
    refs = {"kick": _ref("kick", 4)}
    plan = _compile(_contract(
        [_blend("X", 2, [{"stem_ref": "kick", "direction": "hold", "fill": "stutter_roll"}])], refs))
    [slice_trim] = [s for s in plan["steps"] if s["op"] == "trim-range" and s["output"].endswith("_fillsrc.wav")]
    assert slice_trim["start_beat"] == 12.0  # 16 − 8 + 4: inside the loop, as before
