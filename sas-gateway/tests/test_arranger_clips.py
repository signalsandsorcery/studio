"""Per-clip fades and gain (S-381, contract 0.13.0) on the gateway.

- The edge guard knows `set_clip_fade` / `set_clip_gain` and a lane's
  `clips` (one entry per clip edge point: the fade-out of the clip ending
  there, the fade-in and gain of the clip starting there), exactly as the
  engine's normClips / op cases, never stricter (the ±96 dB gain bound every
  op shares aside).
- The engine lowers clip settings onto the lane fields the render compiler
  already plays (fade_in/out_beats and curves, gain_db; a real clip edge
  cuts the run): no compiler change. The literal clip-fades / clip-gains
  goldens pin it read for read (test_arranger_contract_parity).
"""
import json
import re
import shutil
from pathlib import Path

import pytest

from app.services.arranger import contract_bridge as cb
from app.services.arranger import sync_validation as sv
from tests.test_arranger_contract_parity import LITERAL, _summary

ROOT = Path(__file__).resolve().parents[2]
FIXTURES = ROOT / "sas-arranger" / "packages" / "contract" / "fixtures"
BUNDLE = Path(__file__).resolve().parents[1] / "vendor" / "contract.mjs"
NODE = shutil.which("node")
CLIP_SCENARIOS = ("clip-fades", "clip-gains")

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
    text = (ROOT / "sas-arranger" / "packages" / "contract" / "src" / "version.ts").read_text()
    if engine.version() != re.search(r"CONTRACT_VERSION = '([^']+)'", text).group(1):
        pytest.skip("vendor/contract.mjs is stale — run contract_cli/build.sh")
    return engine


def _engine_accepts(engine, op):
    try:
        out = engine.apply(None, SETUP + [op], CATALOG)
    except cb.ContractEngineError:
        return False
    return not out["dropped"]


def _ids(cases):
    return [json.dumps(c)[:60] for c in cases]


def _refused_ids(cases):
    return [json.dumps(c)[:60] for c, _needle in cases]


# ---------------------------------------------------------------------------
# The ops
# ---------------------------------------------------------------------------

def _fade(**fields):
    return {"op": "set_clip_fade", "variantId": "v1", "trackId": "t_kick", "bar": 2, "atBeats": 0, **fields}


def _gain(**fields):
    return {"op": "set_clip_gain", "variantId": "v1", "trackId": "t_kick", "bar": 2, "atBeats": 0, **fields}


OPS_ACCEPTED = [
    _fade(fadeInBeats=1),
    _fade(fadeOutBeats=0),  # an explicit "no fade"
    _fade(fadeInBeats=None),  # null clears: still a field
    _fade(fadeInCurve="sCurve", fadeOutCurve="equalPower"),  # equalPower named overrides the lane's
    _fade(fadeOutCurve=None),
    _fade(fadeInBeats=0.5, fadeOutBeats=65536, fadeInCurve="linear", fadeOutCurve="exponential"),
    _fade(bar=1, atBeats=2.5, fadeInBeats=1),
    _fade(bar=5, atBeats=0, fadeOutBeats=2),  # the variant's end (lengthBars + 1 at 0)
    _fade(fadeInBeats=1, futureField=1),  # unknown keys pass
    _gain(gainDb=-6),
    _gain(gainDb=0),  # an explicit 0 dB
    _gain(gainDb=None),  # null clears
    _gain(gainDb=24),
    _gain(gainDb=30),  # the engine clamps to ±24
    _gain(bar=3, atBeats=1.25, gainDb=3),
]

OPS_REFUSED = [
    (_fade(), "needs a fade length or shape"),
    (_fade(bar=0, fadeInBeats=1), "bar: must be a whole bar"),
    (_fade(bar=1.5, fadeInBeats=1), "bar: must be a whole bar"),
    (_fade(bar="2", fadeInBeats=1), "bar: must be a whole bar"),
    (_fade(bar=None, fadeInBeats=1), "bar: must be a whole bar"),
    (_fade(bar=4097, fadeInBeats=1), "bar: must be a whole bar"),
    (_fade(atBeats=-1, fadeInBeats=1), "atBeats: must be a number in [0"),
    (_fade(atBeats=None, fadeInBeats=1), "atBeats: must be a number in [0"),
    (_fade(atBeats=True, fadeInBeats=1), "atBeats: must be a number in [0"),
    (_fade(atBeats=65537, fadeInBeats=1), "atBeats: must be a number in [0"),
    (_fade(fadeInBeats=-1), "fadeInBeats: must be a number"),
    (_fade(fadeOutBeats=65537), "fadeOutBeats: must be a number"),
    (_fade(fadeOutBeats="2"), "fadeOutBeats: must be a number"),
    (_fade(fadeInCurve="wobble"), "fadeInCurve: must be one of"),
    (_fade(fadeOutCurve=3), "fadeOutCurve: must be one of"),
    (_gain(), "gainDb: required"),
    (_gain(gainDb="3"), "gainDb: must be a number"),
    (_gain(gainDb=True), "gainDb: must be a number"),
    (_gain(bar=0, gainDb=1), "bar: must be a whole bar"),
    (_gain(atBeats=-0.5, gainDb=1), "atBeats: must be a number in [0"),
]

# The guard is stricter than the engine only where every op's gainDb is: ±96 dB (the engine clamps any finite to ±24).
GAIN_BOUND = _gain(gainDb=97)


@pytest.mark.parametrize("op", OPS_ACCEPTED, ids=_ids(OPS_ACCEPTED))
def test_the_guard_accepts_these_clip_ops(op):
    assert sv._op_problems(op, 0) == []


@pytest.mark.parametrize("op,needle", OPS_REFUSED, ids=_refused_ids(OPS_REFUSED))
def test_the_guard_refuses_these_clip_ops(op, needle):
    problems = sv._op_problems(op, 0)
    assert any(needle in p for p in problems), problems


def test_the_shared_gain_bound_applies_to_a_clip_gain():
    assert any("gainDb: must be a number in [-96, 96]" in p for p in sv._op_problems(GAIN_BOUND, 0))


@pytest.mark.parametrize("op", OPS_ACCEPTED, ids=_ids(OPS_ACCEPTED))
def test_the_engine_accepts_every_clip_op_the_guard_accepts(op):
    assert _engine_accepts(_engine_or_skip(), op)


@pytest.mark.parametrize("op,_needle", OPS_REFUSED, ids=_refused_ids(OPS_REFUSED))
def test_the_engine_refuses_every_clip_op_the_guard_refuses(op, _needle):
    """No exception needed: the engine refuses every one of them too."""
    assert not _engine_accepts(_engine_or_skip(), op)


def test_the_engine_refuses_a_point_past_the_variants_end_which_only_it_can_know():
    op = _fade(bar=5, atBeats=1, fadeInBeats=1)  # 4 bars: past the end
    assert sv._op_problems(op, 0) == []
    assert not _engine_accepts(_engine_or_skip(), op)


# ---------------------------------------------------------------------------
# A lane's clips (put_layer / put_variant / insert_instance / a doc)
# ---------------------------------------------------------------------------

LANES_ACCEPTED = [
    None,
    [],
    [{"bar": 2, "atBeats": 0, "fadeInBeats": 1}],
    [{"bar": 3, "atBeats": 0, "gainDb": -3}, {"bar": 1, "atBeats": 2, "fadeOutBeats": 0.5}],  # order is free
    [{"bar": 2, "atBeats": 0, "fadeInCurve": "equalPower", "fadeOutCurve": "sCurve"}],
    [{"bar": 2, "atBeats": 0, "fadeInCurve": "aNewerPeersCurve"}],  # a stored shape: any short name
    [{"bar": 2, "atBeats": 0, "gainDb": None, "fadeInBeats": None}],  # nulls: follow the lane
    [{"bar": 2, "atBeats": 0}],  # sets nothing: the engine drops it
    [{"bar": 4096, "atBeats": 0, "gainDb": 1}],  # past the end: the engine drops it
    [{"bar": 2, "atBeats": 0, "gainDb": 1, "future": {"x": 1}}],  # unknown keys pass
]

LANES_REFUSED = [
    ({"bar": 2, "atBeats": 0}, "clips: must be a list"),
    ("x", "clips: must be a list"),
    ([7], "must be an object"),
    ([{"atBeats": 0, "gainDb": 1}], "bar: must be a whole bar"),
    ([{"bar": 0, "atBeats": 0, "gainDb": 1}], "bar: must be a whole bar"),
    ([{"bar": 2, "gainDb": 1}], "atBeats: must be a number in [0"),
    ([{"bar": 2, "atBeats": -1, "gainDb": 1}], "atBeats: must be a number in [0"),
    ([{"bar": 2, "atBeats": 0, "gainDb": "1"}], "gainDb: must be a number"),
    ([{"bar": 2, "atBeats": 0, "fadeInBeats": -1}], "fadeInBeats: must be a number"),
    ([{"bar": 2, "atBeats": 0, "fadeOutBeats": 65537}], "fadeOutBeats: must be a number"),
    ([{"bar": 2, "atBeats": 0, "fadeInCurve": ""}], "fadeInCurve: must be a name"),
    ([{"bar": 2, "atBeats": 0, "fadeOutCurve": "x" * 33}], "fadeOutCurve: must be a name"),
    ([{"bar": 2, "atBeats": 0, "fadeOutCurve": 1}], "fadeOutCurve: must be a name"),
    ([{"bar": 2, "atBeats": 1, "gainDb": 1}, {"bar": 2, "atBeats": 1, "fadeInBeats": 1}], "two clip entries at bar 2"),
]


def _put_layer(clips):
    return {"op": "put_layer", "variantId": "v1", "trackId": "t_kick", "lane": {"play": "on", "clips": clips}}


@pytest.mark.parametrize("clips", LANES_ACCEPTED, ids=_ids(LANES_ACCEPTED))
def test_the_guard_accepts_these_lane_clips(clips):
    assert sv._op_problems(_put_layer(clips), 0) == []


@pytest.mark.parametrize("clips,needle", LANES_REFUSED, ids=_refused_ids(LANES_REFUSED))
def test_the_guard_refuses_these_lane_clips(clips, needle):
    problems = sv._op_problems(_put_layer(clips), 0)
    assert any(needle in p for p in problems), problems


def test_too_many_clip_entries_are_refused():
    clips = [{"bar": 1 + i // 4, "atBeats": i % 4, "gainDb": 1} for i in range(sv.MAX_LANE_CLIPS + 1)]
    problems = sv._op_problems(_put_layer(clips), 0)
    assert any("at most 1024 clip entries" in p for p in problems), problems


@pytest.mark.parametrize("clips", LANES_ACCEPTED, ids=_ids(LANES_ACCEPTED))
def test_the_engine_accepts_every_lane_the_guard_accepts(clips):
    assert _engine_accepts(_engine_or_skip(), _put_layer(clips))


@pytest.mark.parametrize("clips,_needle", LANES_REFUSED, ids=_refused_ids(LANES_REFUSED))
def test_the_engine_refuses_every_lane_the_guard_refuses(clips, _needle):
    assert not _engine_accepts(_engine_or_skip(), _put_layer(clips))


LANE = {"play": {"mask": "0111"}, "clips": [{"bar": 3, "atBeats": 0, "fadeInBeats": 1}]}
BAD_LANE = {"play": {"mask": "0111"}, "clips": [{"bar": 3, "atBeats": 0, "fadeInBeats": -1}]}


@pytest.mark.parametrize("make", [
    lambda lane: {"op": "put_layer", "variantId": "v1", "trackId": "t_kick", "lane": lane},
    lambda lane: {"op": "put_variant", "variant": {"id": "v1", "sceneId": "sc_a", "lengthBars": 4,
                                                   "layers": {"t_kick": lane}}},
    lambda lane: {"op": "insert_instance", "instanceId": "i1", "orderKey": "a0",
                  "newVariant": {"variantId": "v1", "sceneId": "sc_a", "layers": {"t_kick": lane}}},
], ids=["put_layer", "put_variant", "insert_instance"])
def test_a_lanes_clips_are_checked_wherever_lanes_appear(make):
    assert sv._op_problems(make(LANE), 0) == []
    problems = sv._op_problems(make(BAD_LANE), 0)
    assert any("clips[0].fadeInBeats" in p for p in problems), problems


def _literal(name, file):
    return json.loads((FIXTURES / "literal" / name / file).read_text())


def _clip_doc(name):
    engine = _engine_or_skip()
    out = engine.apply(None, _literal(name, "ops.json"), json.loads((FIXTURES / "literal" / "catalog.json").read_text()))
    assert out["dropped"] == []
    return out["doc"]


@pytest.mark.parametrize("name", CLIP_SCENARIOS)
def test_the_engines_own_clip_docs_pass_the_doc_guard(name):
    doc = _clip_doc(name)
    sv.validate_doc_input(doc)
    lanes = [lane for v in doc["variants"].values() for lane in v["layers"].values() if lane and "clips" in lane]
    assert lanes, "the fixture's doc carries clip entries"
    lanes[0]["clips"].append(dict(lanes[0]["clips"][0]))  # a second entry at one point
    with pytest.raises(sv.SyncInputError) as exc:
        sv.validate_doc_input(doc)
    assert any("two clip entries" in p for p in exc.value.problems)


@pytest.mark.parametrize("name", CLIP_SCENARIOS)
def test_the_literal_clip_op_logs_carry_the_new_ops_and_pass(name):
    ops = [op for op in _literal(name, "ops.json") if op.get("op") not in sv.LIFECYCLE_OPS]
    sv.validate_ops(ops)
    assert any(op["op"] in ("set_clip_fade", "set_clip_gain") for op in ops)


# ---------------------------------------------------------------------------
# Stems before ops: a setting names its track, a clear is inert (the engine's requireTrack line)
# ---------------------------------------------------------------------------

def test_stems_before_ops_a_clip_setting_names_its_track_a_clear_is_inert():
    catalog = {"tracks": [{"id": "t_known"}]}
    named = sv.missing_stem_tracks_in_ops([
        _fade(trackId="t_fade", fadeInBeats=1),
        _fade(trackId="t_zero", fadeOutBeats=0),  # an explicit "no fade" is a setting
        _fade(trackId="t_curve", fadeInCurve="linear"),
        _fade(trackId="t_fade_clear", fadeInBeats=None, fadeOutCurve=None),
        _gain(trackId="t_gain", gainDb=-3),
        _gain(trackId="t_gain0", gainDb=0),
        _gain(trackId="t_gain_clear", gainDb=None),
        _gain(trackId="t_known", gainDb=2),
    ], catalog)
    assert named == ["t_curve", "t_fade", "t_gain", "t_gain0", "t_zero"]


# ---------------------------------------------------------------------------
# Lowering and the render compiler: no new field, the goldens pin the plan
# ---------------------------------------------------------------------------

# Every section-lane field compiler.py reads (contract 0.12.0); 0.13.0 adds none.
COMPILER_LANE_KEYS = {
    "stem_ref", "enter_bar", "exit_bar", "fade_in_beats", "fade_out_beats", "fade_in_curve",
    "fade_out_curve", "gain_db", "gain_points", "source_offset_beats", "enter_inset_beats", "exit_inset_beats",
}


@pytest.mark.parametrize("name", CLIP_SCENARIOS)
def test_clip_settings_lower_onto_the_lane_fields_the_compiler_already_plays(name):
    for file in ("lowered.json", "contract.json"):
        data = _literal(name, file)
        keys = {k for block in data["blocks"] if block.get("kind", "section") == "section"
                for lane in block["lanes"] for k in lane}
        assert keys <= COMPILER_LANE_KEYS, (file, sorted(keys - COMPILER_LANE_KEYS))
    assert sv.lowered_problems(_literal(name, "lowered.json")) == []


def test_the_clip_scenarios_have_compiler_goldens():
    """A rename upstream must not silently drop them from the parity sweep."""
    assert set(CLIP_SCENARIOS) <= set(LITERAL)


@pytest.mark.parametrize("name", CLIP_SCENARIOS)
def test_the_clip_goldens_show_the_clip_settings(name):
    """clip-fades: some read carries a fade envelope at a clip edge; clip-gains:
    one stem plays at two gains in one block (a real edge at a gain change)."""
    golden = _literal(name, "compiler.json")
    total, blocks = _summary(_literal(name, "contract.json"))
    assert (total, blocks) == (golden["total_frames"], golden["blocks"])
    reads = [inp for block in golden["blocks"] for inp in block["inputs"]]
    if name == "clip-fades":
        assert any("envelope" in inp for inp in reads)
    else:
        by_block_stem = {}
        for block in golden["blocks"]:
            for inp in block["inputs"]:
                by_block_stem.setdefault((block["block_id"], inp["stem_ref"]), set()).add(inp["gain"])
        assert any(len(gains) > 1 for gains in by_block_stem.values()), by_block_stem


def test_an_unknown_stored_clip_curve_lowers_to_a_known_one():
    """A doc may keep a newer peer's clip curve name (normClips), but lowering
    plays only FADE_CURVES (the curve falls back to the lane's / equalPower),
    so lowered_problems never refuses that doc's writes with a 502."""
    engine = _engine_or_skip()
    catalog = json.loads((FIXTURES / "literal" / "catalog.json").read_text())
    doc = _clip_doc("clip-fades")
    renamed = 0
    for variant in doc["variants"].values():
        for lane in variant["layers"].values():
            for clip in (lane or {}).get("clips") or []:
                for length, curve in (("fadeInBeats", "fadeInCurve"), ("fadeOutBeats", "fadeOutCurve")):
                    if clip.get(length):
                        clip[curve] = "aNewerPeersCurve"
                        renamed += 1
    assert renamed, "the fixture's clips carry fades"
    sv.validate_doc_input(doc)
    out = engine.lower(doc, catalog)
    assert out["lowered"] is not None, out.get("problems")
    assert sv.lowered_problems(out["lowered"]) == []
    curves = {lane.get(f) for block in out["lowered"]["blocks"] for lane in block["lanes"]
              for f in ("fade_in_curve", "fade_out_curve")} - {None}
    assert curves <= set(sv.FADE_CURVES), curves
