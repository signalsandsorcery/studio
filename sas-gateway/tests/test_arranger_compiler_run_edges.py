"""J14 run edges in the render compiler (S-064 addendum).

Pushes may carry per-stem sidecars (StemRef.cold / .tail, {content_hash,
frames}); then the stem's own file is the CYCLIC render (its tail wrapped
into bar 1, like live looping) and:
- a lane RUN plays the COLD render from its start to its first pass seam
  (cold[offset…] mid-loop), then the cyclic stem;
- a run that butt-joins the same stem's run at the previous block's end (no
  fades at the join) carries on: no cold, and no tail at the join;
- a TAIL rings on after a run that ends exactly on a pass seam and is not
  carried on — summed over whatever follows, spilling across blocks;
- a lane fade-out silences the tail; a blend resets carrying; the song's end
  cuts every tail.
Absent sidecars = today's plan, byte-identical (tests/fixtures/compiler_golden).
Mirrors the contract package's planGeometry (entry/exit/continues).
"""
from app.worker import compiler
from app.worker.compiler import compile_render_plan
from tests.arranger_fixtures import fake_sha

FPQ = 24000  # 120 bpm @ 48 kHz
WORK = "/tmp/edges-work"


def _ref(name, bars, cold=True, tail_qn=None):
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


def _lane(ref="kick", enter=1, **extra):
    return {"stem_ref": ref, "enter_bar": enter, "fade_in_beats": 0, **extra}


def _plan(blocks, refs, gain_db=None):
    contract = {"contract_version": "arrangement/0", "project_bpm": 120.0, "sample_rate": 48000,
                "stem_refs": refs, "blocks": blocks,
                "mix": {"stem_gain_db": gain_db or {}}}
    paths = {h: f"/blobs/{h}" for h in compiler.contract_blob_hashes(contract)}
    return contract, compile_render_plan(contract, paths, WORK)


def _inputs(plan, block_id):
    mix = next(s for s in plan["steps"] if s["op"] == "mix" and s["output"] == f"{WORK}/{block_id}.wav")
    return mix["spec"]["inputs"]


def _trims(plan):
    return {s["output"]: s for s in plan["steps"] if s["op"] == "trim-range"}


def _reads(plan, block_id, name="kick"):
    """(source file kind, offset qn, src qn, dur qn|None) per input of `name`:
    kind is 'stem' | 'cold' | 'tail'; dur None = the whole file."""
    kinds = {f"/blobs/{fake_sha(name)}": "stem", f"/blobs/{fake_sha(name + '/cold')}": "cold",
             f"/blobs/{fake_sha(name + '/tail')}": "tail"}
    trims = _trims(plan)
    out = []
    for inp in _inputs(plan, block_id):
        path = inp["path"]
        if path in kinds:
            out.append((kinds[path], inp["offset_frames"] / FPQ, 0.0, None))
        elif path in trims and trims[path]["input"] in kinds:
            t = trims[path]
            out.append((kinds[t["input"]], inp["offset_frames"] / FPQ, t["start_beat"], t["duration_beats"]))
    return out


# ---------------------------------------------------------------------------

def test_blob_hashes_include_the_sidecars():
    contract = {"stem_refs": {"kick": _ref("kick", 4, tail_qn=2)}, "blocks": []}
    assert compiler.contract_blob_hashes(contract) == sorted(
        [fake_sha("kick"), fake_sha("kick/cold"), fake_sha("kick/tail")])


def test_a_run_opens_cold_then_goes_cyclic():
    _c, plan = _plan([_section("A", 8, [_lane()])], {"kick": _ref("kick", 4)})
    assert _reads(plan, "A") == [("cold", 0.0, 0.0, None), ("stem", 16.0, 0.0, None)]


def test_a_mid_loop_entry_reads_cold_from_its_offset():
    _c, plan = _plan([_section("A", 8, [_lane(enter=3)])], {"kick": _ref("kick", 4)})
    assert _reads(plan, "A") == [("cold", 8.0, 8.0, 8.0), ("stem", 16.0, 0.0, None)]


def test_an_offset_run_opens_cold_at_its_phase():
    _c, plan = _plan([_section("A", 4, [_lane(source_offset_beats=6.0)])], {"kick": _ref("kick", 4)})
    assert _reads(plan, "A") == [("cold", 0.0, 6.0, 10.0), ("stem", 10.0, 0.0, 6.0)]


def test_a_butt_join_carries_the_run_on():
    refs = {"kick": _ref("kick", 4, tail_qn=4)}
    _c, plan = _plan([_section("A", 4, [_lane()]), _section("B", 4, [_lane()])], refs)
    assert _reads(plan, "A") == [("cold", 0.0, 0.0, None)]
    assert _reads(plan, "B") == [("stem", 0.0, 0.0, None)]  # cyclic, and no tail at the join


def test_an_offset_continuation_carries_on_too():
    refs = {"kick": _ref("kick", 4, tail_qn=4)}
    _c, plan = _plan([_section("A", 6, [_lane()]),
                      _section("B", 4, [_lane(source_offset_beats=8.0)])], refs)
    assert _reads(plan, "B") == [("stem", 0.0, 8.0, 8.0), ("stem", 8.0, 0.0, 8.0)]


def test_a_fade_in_at_the_join_starts_cold_again():
    refs = {"kick": _ref("kick", 4)}
    _c, plan = _plan([_section("A", 4, [_lane()]), _section("B", 4, [_lane(fade_in_beats=2.0)])], refs)
    assert _reads(plan, "B")[0][0] == "cold"


def test_a_run_ending_on_a_seam_rings_its_tail_into_the_next_block():
    refs = {"kick": _ref("kick", 4, tail_qn=2), "pad": _ref("pad", 4, cold=False)}
    _c, plan = _plan([_section("A", 4, [_lane()]), _section("B", 4, [_lane("pad")])], refs,
                     gain_db={"kick": -6.0})
    assert _reads(plan, "B") == [("tail", 0.0, 0.0, None)]
    tail = next(i for i in _inputs(plan, "B") if i["path"].endswith(fake_sha("kick/tail")))
    assert tail["gain"] == compiler._lin_gain(-6.0) and "envelope" not in tail


def test_a_run_ending_mid_pass_is_cut():
    refs = {"kick": _ref("kick", 4, tail_qn=2), "pad": _ref("pad", 4, cold=False)}
    _c, plan = _plan([_section("A", 4, [_lane(exit_bar=4)]), _section("B", 4, [_lane("pad")])], refs)
    assert _reads(plan, "A") == [("cold", 0.0, 0.0, 12.0)]
    assert _reads(plan, "B") == []


def test_a_mid_block_exit_on_a_seam_rings_inside_the_block():
    refs = {"kick": _ref("kick", 2, tail_qn=3)}
    _c, plan = _plan([_section("A", 8, [_lane(exit_bar=5)])], refs)
    assert _reads(plan, "A") == [("cold", 0.0, 0.0, None), ("stem", 8.0, 0.0, None),
                                 ("tail", 16.0, 0.0, None)]


def test_a_fade_out_silences_the_tail():
    refs = {"kick": _ref("kick", 2, tail_qn=3)}
    _c, plan = _plan([_section("A", 8, [_lane(exit_bar=5, fade_out_beats=4.0)])], refs)
    assert [r[0] for r in _reads(plan, "A")] == ["cold", "stem"]


def test_a_long_tail_spills_across_blocks():
    refs = {"kick": _ref("kick", 4, tail_qn=12), "pad": _ref("pad", 4, cold=False)}
    _c, plan = _plan([_section("A", 4, [_lane()]), _section("B", 1, [_lane("pad")]),
                      _section("C", 4, [_lane("pad")])], refs)
    assert _reads(plan, "B") == [("tail", 0.0, 0.0, None)]  # the mix truncates it at B's end
    assert _reads(plan, "C") == [("tail", 0.0, 4.0, 8.0)]   # the remainder, from 4 qn in


def test_a_blend_resets_carrying_and_takes_the_tail():
    refs = {"kick": _ref("kick", 4, tail_qn=2)}
    blend = {"block_id": "X", "kind": "blend", "from_scene": "sc_a", "to_scene": "sc_a",
             "length_bars": 1, "time_signature": "4/4",
             "lanes": [{"stem_ref": "kick", "direction": "hold"}]}
    _c, plan = _plan([_section("A", 4, [_lane()]), blend, _section("C", 4, [_lane()])], refs)
    assert ("tail", 0.0, 0.0, None) in _reads(plan, "X")
    assert _reads(plan, "C")[0][0] == "cold"


def test_after_a_carve_the_run_resumes_cold():
    refs = {"kick": _ref("kick", 4)}
    block = _section("A", 8, [_lane()],
                     treatments=[{"stem_ref": "kick", "bar": 3, "type": "gap", "params": {"beats": 4}}])
    _c, plan = _plan([block], refs)
    # A whole-bar gap adds no audio; the span after it (bar 4 on) starts cold.
    assert _reads(plan, "A") == [("cold", 0.0, 0.0, 8.0), ("cold", 12.0, 12.0, 4.0),
                                 ("stem", 16.0, 0.0, None)]


def test_the_song_end_cuts_the_last_tail():
    refs = {"kick": _ref("kick", 4, tail_qn=2)}
    _c, plan = _plan([_section("A", 4, [_lane()])], refs)
    assert _reads(plan, "A") == [("cold", 0.0, 0.0, None)]
    assert len([s for s in plan["steps"] if s["op"] == "mix"]) == 1


def test_stems_without_sidecars_keep_their_plan():
    plain = {"kick": _ref("kick", 4, cold=False)}
    _c, plan = _plan([_section("A", 4, [_lane()]), _section("B", 4, [_lane()])], plain)
    assert _reads(plan, "A") == [("stem", 0.0, 0.0, None)]
    assert _reads(plan, "B") == [("stem", 0.0, 0.0, None)]
