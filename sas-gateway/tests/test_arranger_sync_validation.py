"""Untrusted-input validation for the Local Arranger sync API (S-064).

Desktop docs and ops are the first contract input the gateway accepts from a
client (every other contract is server-made). These are the abuse cases:
shape, size and op-count caps, non-finite numbers, ranges, ids, nesting,
lifecycle ops, stems-before-ops, and the lowered contract's own sanity.
"""
import math

import pytest

from app.services.arranger import sync_validation as sv

CATALOG = {
    "scenes": [{"id": "sc_a", "name": "A", "loopBars": 4, "meter": "4/4"}],
    "tracks": [{"id": "t_kick", "homeSceneId": "sc_a", "stemRef": "t_kick"}],
}


def _doc(**over):
    doc = {"schema": "sas-arrangement/1", "id": "arr-1", "projectId": "p", "name": "Mix",
           "instances": {"i1": {"id": "i1", "orderKey": "a0", "variantId": "v1"}},
           "variants": {"v1": {"id": "v1", "sceneId": "sc_a", "lengthBars": 4,
                               "newLayers": "on", "layers": {}}}}
    doc.update(over)
    return doc


def _errors(fn, *args):
    try:
        fn(*args)
    except sv.SyncInputError as exc:
        return exc.problems
    return []


# -- ops ------------------------------------------------------------------

def test_well_formed_ops_pass():
    ops = [
        {"op": "insert_instance", "instanceId": "i2", "orderKey": "a1",
         "newVariant": {"variantId": "v2", "sceneId": "sc_a", "lengthBars": 8}},
        {"op": "set_layer_play", "variantId": "v2", "trackId": "t_kick", "play": {"mask": "00001111"}},
        {"op": "set_layer_fade", "variantId": "v2", "trackId": "t_kick", "fadeInBeats": 4, "fadeOutBeats": None},
        {"op": "set_layer_gain", "variantId": "v2", "trackId": "t_kick", "gainDb": -3.5},
        {"op": "move_instance", "instanceId": "i2", "orderKey": "Zz"},
    ]
    assert _errors(sv.validate_ops, ops) == []


@pytest.mark.parametrize("ops, needle", [
    ("not a list", "ops must be a non-empty list"),
    ([], "ops must be a non-empty list"),
    ([{"op": "rename_arrangement", "arrangementId": "a", "name": "n"}] * 501, "at most 500 ops"),
    (["rename"], "op 0: must be an object"),
    ([{"op": "launch_missiles"}], "op 0: unknown op 'launch_missiles'"),
    ([{"op": "delete_arrangement", "arrangementId": "a"}], "op 0: delete_arrangement is not accepted here"),
    ([{"op": "create_arrangement", "arrangementId": "a", "projectId": "p", "name": "n"}],
     "op 0: create_arrangement is not accepted here"),
    ([{"op": "set_layer_gain", "variantId": "v", "trackId": "t", "gainDb": math.nan}], "non-finite"),
    ([{"op": "set_layer_gain", "variantId": "v", "trackId": "t", "gainDb": math.inf}], "non-finite"),
    ([{"op": "set_layer_gain", "variantId": "v", "trackId": "t", "gainDb": 1e9}], "gainDb"),
    ([{"op": "set_layer_fade", "variantId": "v", "trackId": "t", "fadeInBeats": -1}], "fadeInBeats"),
    ([{"op": "set_variant_length", "variantId": "v", "lengthBars": 0}], "lengthBars"),
    ([{"op": "set_variant_length", "variantId": "v", "lengthBars": 2.5}], "lengthBars"),
    ([{"op": "set_variant_length", "variantId": "v", "lengthBars": 100000}], "lengthBars"),
    ([{"op": "set_variant_length", "variantId": "v", "lengthBars": True}], "lengthBars"),
    ([{"op": "set_layer_play", "variantId": "v", "trackId": "t", "play": {"mask": "01x1"}}], "mask"),
    ([{"op": "set_layer_play", "variantId": "v", "trackId": "t", "play": "loud"}], "play"),
    ([{"op": "move_instance", "instanceId": "i" * 300, "orderKey": "a"}], "instanceId"),
    ([{"op": "move_instance", "instanceId": "bad\u0000id", "orderKey": "a"}], "instanceId"),
    ([{"op": "move_instance", "instanceId": 7, "orderKey": "a"}], "instanceId"),
    ([{"op": "move_instance", "instanceId": "i1", "orderKey": "a" * 300}], "orderKey"),
    ([{"op": "rename_variant", "variantId": "v", "name": "n" * 1000}], "too long"),
])
def test_abusive_ops_are_refused(ops, needle):
    problems = _errors(sv.validate_ops, ops)
    assert problems, ops
    assert any(needle in p for p in problems), problems


def test_ops_byte_cap():
    """Each op is within its own caps; together they are too big to accept."""
    ops = [{"op": "put_variant", "variant": {
        "id": f"v{i}", "sceneId": "sc_a", "lengthBars": 1024, "newLayers": "on",
        "layers": {f"t{k}": {"play": {"mask": "01" * 512}} for k in range(200)}}}
        for i in range(3)]
    assert any("bytes" in p for p in _errors(sv.validate_ops, ops))


def test_nesting_cap():
    variant = {"id": "v", "sceneId": "sc_a", "lengthBars": 4, "newLayers": "on", "layers": {}}
    node = variant["layers"]
    for _ in range(30):
        node["t"] = {}
        node = node["t"]
    assert any("nested" in p for p in _errors(sv.validate_ops, [{"op": "put_variant", "variant": variant}]))


# -- docs -----------------------------------------------------------------

def test_a_plain_doc_passes():
    assert _errors(sv.validate_doc_input, _doc()) == []


@pytest.mark.parametrize("over, needle", [
    ({"schema": "sas-arrangement/0"}, "schema"),
    ({"id": ""}, "id"),
    ({"instances": []}, "instances"),
    ({"instances": {f"i{n}": {"id": f"i{n}", "orderKey": "a", "variantId": "v1"} for n in range(600)}},
     "at most 512 instances"),
    ({"variants": {"v1": {"id": "v1", "sceneId": "sc_a", "lengthBars": -4, "newLayers": "on",
                          "layers": {}}}}, "lengthBars"),
    ({"variants": {"v1": {"id": "v1", "sceneId": "sc_a", "lengthBars": 4, "newLayers": "on",
                          "layers": {f"t{n}": {} for n in range(300)}}}}, "at most 256 layers"),
    ({"variants": {"v1": {"id": "v1", "sceneId": "sc_a", "lengthBars": 4, "newLayers": "on",
                          "layers": {"t_kick": {"fadeOutBeats": math.nan}}}}}, "non-finite"),
    ({"name": "x" * 1000}, "too long"),
])
def test_abusive_docs_are_refused(over, needle):
    problems = _errors(sv.validate_doc_input, _doc(**over))
    assert any(needle in p for p in problems), problems


def test_doc_byte_cap():
    doc = _doc(variants={f"v{n}": {"id": f"v{n}", "sceneId": "sc_a", "lengthBars": 1024,
                                   "newLayers": "on", "name": "n" * 250,
                                   "layers": {f"t{k}": {"play": {"mask": "01" * 512}}
                                              for k in range(3)}}
                         for n in range(400)})
    assert any("bytes" in p for p in _errors(sv.validate_doc_input, doc))


# -- stems before ops -----------------------------------------------------

def test_audible_unknown_tracks_from_ops():
    ops = [
        {"op": "set_layer_play", "variantId": "v1", "trackId": "t_kick", "play": "on"},
        {"op": "set_layer_play", "variantId": "v1", "trackId": "t_ghost", "play": {"mask": "0011"}},
        {"op": "set_layer_play", "variantId": "v1", "trackId": "t_off", "play": "off"},
        {"op": "set_layer_play", "variantId": "v1", "trackId": "t_null", "play": None},
        {"op": "clear_layer", "variantId": "v1", "trackId": "t_clear"},
        {"op": "put_layer", "variantId": "v1", "trackId": "t_gone", "lane": None},
        {"op": "set_layer_gain", "variantId": "v1", "trackId": "t_gain", "gainDb": -3},
        {"op": "put_layer", "variantId": "v1", "trackId": "t_put", "lane": {"play": "on"}},
        {"op": "insert_instance", "instanceId": "i9", "orderKey": "b",
         "newVariant": {"variantId": "v9", "sceneId": "sc_a", "layers": {"t_nv": {"play": "on"}}}},
        {"op": "put_variant", "variant": {"id": "v8", "sceneId": "sc_a", "lengthBars": 4,
                                          "newLayers": "on", "layers": {"t_pv": {"play": "on"},
                                                                        "t_pv_off": {"play": "off"}}}},
    ]
    assert sv.missing_stem_tracks_in_ops(ops, CATALOG) == [
        "t_gain", "t_ghost", "t_nv", "t_put", "t_pv"]


def test_audible_unknown_tracks_in_a_doc():
    doc = _doc()
    doc["variants"]["v1"]["layers"] = {"t_kick": {"play": "on"}, "t_ghost": {"play": "on"},
                                       "t_inert": {"play": "off"}, "t_default": {"gainDb": -2}}
    assert sv.missing_stem_tracks_in_doc(doc, CATALOG) == ["t_ghost"]


def test_new_variants_must_name_known_scenes():
    ops = [{"op": "insert_instance", "instanceId": "i9", "orderKey": "b",
            "newVariant": {"variantId": "v9", "sceneId": "sc_zz"}}]
    assert sv.unknown_scenes_in_ops(ops, CATALOG) == ["sc_zz"]


# -- the lowered contract (defence in depth before it is stored) ----------

def _lowered(**lane):
    base = {"stem_ref": "t_kick", "enter_bar": 1, "fade_in_beats": 0}
    base.update(lane)
    return {"blocks": [{"block_id": "i1", "kind": "section", "scene_id": "sc_a",
                        "length_bars": 4, "time_signature": "4/4", "lanes": [base]}],
            "stems": {"t_kick": {"trackId": "t_kick", "sceneId": "sc_a", "loopBars": 4, "meter": "4/4"}}}


@pytest.mark.parametrize("lane, needle", [
    ({"source_offset_beats": -1}, "source_offset_beats"),
    ({"source_offset_beats": math.nan}, "source_offset_beats"),
    ({"enter_bar": 0}, "enter_bar"),
    ({"exit_bar": 1}, "exit_bar"),
    ({"fade_in_beats": -2}, "fade_in_beats"),
    ({"gain_db": math.inf}, "gain_db"),
    ({"stem_ref": "t_unknown"}, "stem_ref"),
])
def test_bad_lowered_lanes_are_refused(lane, needle):
    problems = sv.lowered_problems(_lowered(**lane))
    assert any(needle in p for p in problems), problems


def test_a_sane_lowered_contract_passes():
    assert sv.lowered_problems(_lowered(source_offset_beats=6.5, exit_bar=4, fade_out_beats=2,
                                        gain_db=-3)) == []


# -- contract 0.4.0 (S-096): phase offsets --------------------------------

def test_phase_offsets_in_range_pass():
    ops = [{"op": "set_layer_phase", "variantId": "v1", "trackId": "t_kick", "phase": "run",
            "offsetBeats": 6.5},
           {"op": "set_layer_phase", "variantId": "v1", "trackId": "t_kick", "phase": None,
            "offsetBeats": None},
           {"op": "put_layer", "variantId": "v1", "trackId": "t_kick",
            "lane": {"play": "on", "phaseOffsetBeats": 12}}]
    assert _errors(sv.validate_ops, ops) == []
    doc = _doc()
    doc["variants"]["v1"]["layers"] = {"t_kick": {"phaseOffsetBeats": 3.5}}
    assert _errors(sv.validate_doc_input, doc) == []


@pytest.mark.parametrize("value", [-1, 1e9, "6", True])
def test_bad_op_offset_beats_are_refused(value):
    ops = [{"op": "set_layer_phase", "variantId": "v1", "trackId": "t_kick", "phase": None,
            "offsetBeats": value}]
    assert any("offsetBeats" in p for p in _errors(sv.validate_ops, ops))


@pytest.mark.parametrize("value", [-0.5, 1e9, "3"])
def test_bad_lane_phase_offsets_are_refused(value):
    doc = _doc()
    doc["variants"]["v1"]["layers"] = {"t_kick": {"phaseOffsetBeats": value}}
    assert any("phaseOffsetBeats" in p for p in _errors(sv.validate_doc_input, doc))
    ops = [{"op": "put_layer", "variantId": "v1", "trackId": "t_kick", "lane": {"phaseOffsetBeats": value}}]
    assert any("phaseOffsetBeats" in p for p in _errors(sv.validate_ops, ops))


# -- contract 0.5.0 (S-098): phase segments, instance extras, forward compat --

SEG_OP = {"op": "set_layer_phase", "variantId": "v1", "trackId": "t_kick", "phase": None}


def test_phase_segments_pass():
    ops = [{**SEG_OP, "segments": [{"fromBar": 1, "offsetBeats": 0}, {"fromBar": 5, "offsetBeats": 6.5}]},
           {**SEG_OP, "segments": [{"fromBar": 9, "offsetBeats": 2}, {"fromBar": 3, "offsetBeats": 4}]},
           {**SEG_OP, "segments": None},
           {**SEG_OP, "segments": []},
           {"op": "put_layer", "variantId": "v1", "trackId": "t_kick",
            "lane": {"play": "on", "phaseSegments": [{"fromBar": 4096, "offsetBeats": 12}]}}]
    assert _errors(sv.validate_ops, ops) == []
    doc = _doc()
    doc["variants"]["v1"]["layers"] = {"t_kick": {"phaseSegments": [{"fromBar": 2, "offsetBeats": 3}]}}
    assert _errors(sv.validate_doc_input, doc) == []


@pytest.mark.parametrize("segments, needle", [
    ("not-a-list", "segments"),
    ([{"fromBar": 0, "offsetBeats": 1}], "fromBar"),
    ([{"fromBar": 4097, "offsetBeats": 1}], "fromBar"),
    ([{"fromBar": 2.5, "offsetBeats": 1}], "fromBar"),
    ([{"fromBar": True, "offsetBeats": 1}], "fromBar"),
    ([{"fromBar": 2, "offsetBeats": -1}], "offsetBeats"),
    ([{"fromBar": 2, "offsetBeats": 1e9}], "offsetBeats"),
    ([{"fromBar": 2, "offsetBeats": "1"}], "offsetBeats"),
    ([{"fromBar": 2}], "offsetBeats"),
    (["x"], "must be an object"),
    ([{"fromBar": 2, "offsetBeats": 1}, {"fromBar": 2, "offsetBeats": 3}], "fromBar 2 twice"),
    ([{"fromBar": b, "offsetBeats": 0} for b in range(1, 4099)], "at most 4096"),
])
def test_bad_phase_segments_are_refused(segments, needle):
    problems = _errors(sv.validate_ops, [{**SEG_OP, "segments": segments}])
    assert any(needle in p for p in problems), problems
    lane_ops = [{"op": "put_layer", "variantId": "v1", "trackId": "t_kick",
                 "lane": {"phaseSegments": segments}}]
    assert any(needle in p or "phaseSegments" in p for p in _errors(sv.validate_ops, lane_ops))


def test_instance_extra_is_a_bounded_object():
    ok = [{"op": "insert_instance", "instanceId": "i2", "orderKey": "a1", "variantId": "v1",
           "extra": {"futureField": {"nested": [1, 2, 3]}, "note": "from a newer peer"}}]
    assert _errors(sv.validate_ops, ok) == []
    for extra, needle in (("x", "extra"), ([1], "extra"),
                          ({f"k{n}": n for n in range(100)}, "extra"),
                          ({"blob": "z" * 20000}, "extra")):
        bad = [{**ok[0], "extra": extra}]
        assert any(needle in p for p in _errors(sv.validate_ops, bad)), extra


def test_unknown_keys_are_forward_compatible_but_bounded():
    """A newer peer's fields pass (within size/depth caps); every KNOWN key is
    still validated next to them."""
    doc = _doc()
    doc["futureDocField"] = {"a": 1}
    doc["instances"]["i1"]["futureInstanceField"] = [1, 2]
    doc["variants"]["v1"]["futureVariantField"] = "x"
    doc["variants"]["v1"]["layers"] = {"t_kick": {"play": "on", "futureLaneField": {"b": 2}}}
    assert _errors(sv.validate_doc_input, doc) == []
    doc["variants"]["v1"]["layers"]["t_kick"]["fadeInBeats"] = -3  # a known key, still checked
    assert any("fadeInBeats" in p for p in _errors(sv.validate_doc_input, doc))
    doc["variants"]["v1"]["layers"]["t_kick"]["fadeInBeats"] = 1
    doc["variants"]["v1"]["futureVariantField"] = float("nan")  # unknown, still finite-checked
    assert any("non-finite" in p for p in _errors(sv.validate_doc_input, doc))


def test_the_guard_never_refuses_what_the_engine_accepts():
    """The package's own caps (apply.ts): MAX_VARIANT_BARS 4096, text 512,
    fades and phase offsets 65536 beats. Ids are the ONE deliberate exception
    (S-172): filesystem-safe and ≤ 128, where the engine takes any string ≤ 256
    — every id the desktop / arranger mints fits (test_arranger_id_charset.py)."""
    long_mask = "01" * 2048  # 4096 bars
    ops = [{"op": "set_variant_length", "variantId": "v" * 128, "lengthBars": 4096},
           {"op": "set_layer_play", "variantId": "v1", "trackId": "t_kick", "play": {"mask": long_mask}},
           {"op": "rename_variant", "variantId": "v1", "name": "n" * 512},
           {"op": "set_layer_fade", "variantId": "v1", "trackId": "t_kick", "fadeInBeats": 65536},
           {**SEG_OP, "offsetBeats": 65536}]
    assert _errors(sv.validate_ops, ops) == []


# -- contract 0.6.0 (S-103): fade curves + gain envelopes ------------------

ENV_OP = {"op": "set_layer_gain_envelope", "variantId": "v1", "trackId": "t_kick"}


def test_wave_edit_ops_pass():
    ops = [{**ENV_OP, "points": [{"beat": 0, "db": 0}, {"beat": 4.5, "db": -24}, {"beat": 9, "db": 24}]},
           {**ENV_OP, "points": None},
           {**ENV_OP, "points": []},
           {"op": "set_layer_fade", "variantId": "v1", "trackId": "t_kick", "fadeInBeats": 4,
            "fadeInCurve": "sCurve", "fadeOutCurve": None},
           {"op": "put_layer", "variantId": "v1", "trackId": "t_kick",
            "lane": {"play": "on", "fadeOutCurve": "exponential",
                     "gainPoints": [{"beat": 1, "db": -3}]}}]
    assert _errors(sv.validate_ops, ops) == []


@pytest.mark.parametrize("points, needle", [
    ("x", "points"),
    ([{"beat": -1, "db": 0}], "beat"),
    ([{"beat": 1, "db": 25}], "db"),
    ([{"beat": 1, "db": -24.5}], "db"),
    ([{"beat": 1, "db": "0"}], "db"),
    ([{"beat": True, "db": 0}], "beat"),
    ([{"beat": 1}], "db"),
    ([{"beat": 2, "db": 0}, {"beat": 2, "db": -1}], "strictly increasing"),
    ([{"beat": 3, "db": 0}, {"beat": 1, "db": -1}], "strictly increasing"),
    ([{"beat": b, "db": 0} for b in range(257)], "at most 256"),
    (["p"], "must be an object"),
])
def test_bad_gain_envelopes_are_refused(points, needle):
    assert any(needle in p for p in _errors(sv.validate_ops, [{**ENV_OP, "points": points}]))


@pytest.mark.parametrize("curve", ["cubic", 3, ""])
def test_bad_fade_curves_are_refused(curve):
    op = {"op": "set_layer_fade", "variantId": "v1", "trackId": "t_kick", "fadeInCurve": curve}
    assert any("fadeInCurve" in p for p in _errors(sv.validate_ops, [op]))
    doc = _doc()
    doc["variants"]["v1"]["layers"] = {"t_kick": {"fadeOutCurve": curve}}
    assert any("fadeOutCurve" in p for p in _errors(sv.validate_doc_input, doc))


def test_a_gain_envelope_on_an_unknown_track_needs_its_stem_first():
    ops = [{**ENV_OP, "trackId": "t_ghost", "points": [{"beat": 0, "db": -6}]},
           {**ENV_OP, "trackId": "t_gone", "points": None}]  # clearing is inert
    assert sv.missing_stem_tracks_in_ops(ops, CATALOG) == ["t_ghost"]


@pytest.mark.parametrize("lane, needle", [
    ({"gain_points": [{"beat": "x", "db": 0}]}, "gain_points"),
    ({"gain_points": [{"beat": 1, "db": float("nan")}]}, "gain_points"),
    ({"fade_in_curve": "cubic"}, "fade_in_curve"),
])
def test_bad_lowered_wave_fields_are_refused(lane, needle):
    assert any(needle in p for p in sv.lowered_problems(_lowered(**lane)))


# -- contract 0.7.0 (S-119, D-054): clip splits ----------------------------

SPLIT_OP = {"op": "set_layer_splits", "variantId": "v1", "trackId": "t_kick"}


def test_splits_pass():
    """Whole variant-local bars 1…4096 (bar 1 = don't chain from the previous
    instance). ORDER is free — the engine's normSplits sorts; refusing what
    it would normalize would wedge a desktop sync."""
    ops = [{**SPLIT_OP, "splits": [1, 5, 9]},
           {**SPLIT_OP, "splits": [9, 3]},
           {**SPLIT_OP, "splits": [4096]},
           {**SPLIT_OP, "splits": None},
           {**SPLIT_OP, "splits": []},
           {"op": "put_layer", "variantId": "v1", "trackId": "t_kick",
            "lane": {"play": "on", "splits": [2, 6]}}]
    assert _errors(sv.validate_ops, ops) == []
    doc = _doc()
    doc["variants"]["v1"]["layers"] = {"t_kick": {"splits": [3]}}
    assert _errors(sv.validate_doc_input, doc) == []


@pytest.mark.parametrize("splits, needle", [
    ("3", "splits"),
    ({"bar": 3}, "splits"),
    ([0], "splits[0]"),
    ([4097], "splits[0]"),
    ([2.5], "splits[0]"),
    ([True], "splits[0]"),
    (["3"], "splits[0]"),
    ([None], "splits[0]"),
    ([3, -1], "splits[1]"),
    ([5, 2, 5], "bar 5 twice"),  # the engine throws 'two splits at one bar'
    (list(range(1, 4098)), "at most 4096"),
])
def test_bad_splits_are_refused(splits, needle):
    assert any(needle in p for p in _errors(sv.validate_ops, [{**SPLIT_OP, "splits": splits}]))
    lane_op = [{"op": "put_layer", "variantId": "v1", "trackId": "t_kick", "lane": {"splits": splits}}]
    assert any("splits" in p for p in _errors(sv.validate_ops, lane_op))
    doc = _doc()
    doc["variants"]["v1"]["layers"] = {"t_kick": {"splits": splits}}
    assert any("splits" in p for p in _errors(sv.validate_doc_input, doc))


def test_splits_on_an_unknown_track_need_its_stem_first():
    ops = [{**SPLIT_OP, "trackId": "t_ghost", "splits": [2]},
           {**SPLIT_OP, "trackId": "t_gone", "splits": None},  # clearing is inert
           {**SPLIT_OP, "trackId": "t_gone2", "splits": []}]
    assert sv.missing_stem_tracks_in_ops(ops, CATALOG) == ["t_ghost"]


# -- contract 0.8.0 (S-170, D-071): track mute / solo ------------------------

def test_mute_solo_ops_pass():
    ops = [{"op": "set_track_mute", "trackId": "t_kick", "muted": True},
           {"op": "set_track_mute", "trackId": "t_kick", "muted": False},
           {"op": "set_track_solo", "trackId": "t_bass", "soloed": True},
           {"op": "set_track_solo", "trackId": "t_gone", "soloed": False}]
    assert _errors(sv.validate_ops, ops) == []


@pytest.mark.parametrize("op, needle", [
    ({"op": "set_track_mute", "trackId": "t_kick"}, "muted"),
    ({"op": "set_track_mute", "trackId": "t_kick", "muted": "yes"}, "muted"),
    ({"op": "set_track_mute", "trackId": "t_kick", "muted": 1}, "muted"),
    ({"op": "set_track_mute", "trackId": "t_kick", "muted": None}, "muted"),
    ({"op": "set_track_solo", "trackId": "t_kick", "soloed": 0}, "soloed"),
    ({"op": "set_track_solo", "trackId": "t_kick"}, "soloed"),
    ({"op": "set_track_mute", "trackId": "", "muted": True}, "trackId"),
    ({"op": "set_track_solo", "trackId": 7, "soloed": True}, "trackId"),
])
def test_bad_mute_solo_ops_are_refused(op, needle):
    assert any(needle in p for p in _errors(sv.validate_ops, [op]))


def test_track_states_pass_and_carry_unknown_keys():
    doc = _doc()
    doc["trackStates"] = {"t_kick": {"muted": True},
                          "t_bass": {"soloed": True, "muted": False},
                          "t_pad": {"soloed": True, "futureFlag": {"x": 1}},
                          "t_gone": {}}
    assert _errors(sv.validate_doc_input, doc) == []
    del doc["trackStates"]
    assert _errors(sv.validate_doc_input, doc) == []
    doc["trackStates"] = None
    assert _errors(sv.validate_doc_input, doc) == []


@pytest.mark.parametrize("states, needle", [
    ([], "trackStates"),
    ("t_kick", "trackStates"),
    ({"t_kick": True}, "t_kick"),
    ({"t_kick": {"muted": "true"}}, "muted"),
    ({"t_kick": {"soloed": 1}}, "soloed"),
    ({"t_kick": {"muted": None}}, "muted"),
    ({"": {"muted": True}}, "track id"),
    ({"t_kick": {"x": float("nan")}}, "non-finite"),
])
def test_bad_track_states_are_refused(states, needle):
    doc = _doc()
    doc["trackStates"] = states
    assert any(needle in p for p in _errors(sv.validate_doc_input, doc)), _errors(sv.validate_doc_input, doc)


def test_muting_or_soloing_an_unknown_track_needs_its_stem_first():
    ops = [{"op": "set_track_mute", "trackId": "t_ghost", "muted": True},
           {"op": "set_track_solo", "trackId": "t_ghost2", "soloed": True},
           {"op": "set_track_mute", "trackId": "t_gone", "muted": False},   # unmuting is inert
           {"op": "set_track_solo", "trackId": "t_gone2", "soloed": False}]
    assert sv.missing_stem_tracks_in_ops(ops, CATALOG) == ["t_ghost", "t_ghost2"]


# -- S-196 parity: the guard knows exactly the contract's ops ----------------

def test_known_ops_are_exactly_the_contracts_op_names():
    """The contract's OP_NAME_TABLE (fieldKeys.ts, compile-checked against
    the Op union) is the source of truth. An op the guard doesn't know is
    a 422 for the desktop's whole batch (a wedged sync); one the contract
    dropped would be applied by nobody. Re-vendoring a contract with a new
    op must come with its validation here."""
    import re
    from pathlib import Path
    src = Path(__file__).resolve().parents[2] / "sas-arranger" / "packages" / "contract" / "src" / "arrangement" / "fieldKeys.ts"
    if not src.exists():
        pytest.skip("sas-arranger contract source not checked out")
    text = src.read_text()
    table = text[text.index("const OP_NAME_TABLE = {"):text.index("} as const", text.index("const OP_NAME_TABLE"))]
    contract_ops = set(re.findall(r"^\s*([a-z_]+)\s*:\s*true", table, re.M))
    assert len(contract_ops) >= 30
    assert set(sv.KNOWN_OPS) == contract_ops
