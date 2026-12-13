"""S-270 (contract 0.9.0): `set_scene_gain` — "Normalize kick levels" and
hand-set scene levels. The gateway's guard checks structure and bounds only;
the contract engine normalizes (clamps gainDb to ±24 dB, 0.1 dB steps) and
carries unknown keys. An op the guard doesn't know would 422 the desktop's
whole batch, so the op must be accepted the moment the contract ships it."""
import pytest

from app.services.arranger import sync_validation as sv


def _gain(**over):
    g = {"gainDb": -3.5, "source": "kick-match",
         "match": {"basis": "kick", "measuredLufs": -9.1, "targetLufs": -12.6, "confidence": 0.92,
                   "headroomDb": 4.2, "inputsHash": "ab12"}}
    g.update(over)
    return g


def _problems(op):
    try:
        sv.validate_ops([op])
    except sv.SyncInputError as exc:
        return exc.problems
    return []


def test_a_kick_matched_scene_gain_is_accepted():
    assert _problems({"op": "set_scene_gain", "sceneId": "sc_a", "gain": _gain()}) == []


def test_a_manual_gain_without_match_and_a_cleared_gain_are_accepted():
    assert _problems({"op": "set_scene_gain", "sceneId": "sc_a", "gain": {"gainDb": 2, "source": "manual"}}) == []
    assert _problems({"op": "set_scene_gain", "sceneId": "sc_a", "gain": None}) == []


def test_a_newer_peers_extra_keys_are_carried_not_refused():
    assert _problems({"op": "set_scene_gain", "sceneId": "sc_a",
                      "gain": _gain(futureField={"x": 1}, match={"basis": "kick", "newKey": 1})}) == []


@pytest.mark.parametrize("gain, needle", [
    ("loud", "gain"),
    ({"source": "manual"}, "gainDb"),
    ({"gainDb": "3", "source": "manual"}, "gainDb"),
    ({"gainDb": 120, "source": "manual"}, "gainDb"),
    ({"gainDb": 1, "source": ""}, "source"),
    ({"gainDb": 1, "source": "x" * 33}, "source"),
    ({"gainDb": 1, "source": 7}, "source"),
    ({"gainDb": 1, "source": "manual", "match": "kick"}, "match"),
])
def test_a_malformed_scene_gain_is_refused(gain, needle):
    problems = _problems({"op": "set_scene_gain", "sceneId": "sc_a", "gain": gain})
    assert problems and any(needle in p for p in problems), problems


def test_the_scene_id_is_checked_and_required():
    assert _problems({"op": "set_scene_gain", "sceneId": "../etc", "gain": None})
    assert _problems({"op": "set_scene_gain", "gain": None})


def test_a_doc_carrying_scene_gains_passes_the_doc_guard():
    from tests.fake_contract import seeded_doc

    doc = seeded_doc("arr-1", ["sc_a"])
    doc["sceneGains"] = {"sc_a": _gain()}
    sv.validate_doc_input(doc)  # raises on a problem
