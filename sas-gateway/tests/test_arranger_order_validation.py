"""S-284 / S-285 (contract 0.10.0): reordering scene groups and tracks in the
Arrange view — `set_scene_order`, `set_track_order` and `doc.layout`. The
guard checks structure and bounds; the engine normalizes (null / [] → the
catalog's order) and keeps ids the catalog doesn't know yet. Layout is view
state: it never reaches lowering or the render."""
import pytest

from app.services.arranger import sync_validation as sv


def _problems(op):
    try:
        sv.validate_ops([op])
    except sv.SyncInputError as exc:
        return exc.problems
    return []


@pytest.mark.parametrize("order", [["sc_b", "sc_a"], None, []])
def test_a_scene_order_is_accepted(order):
    assert _problems({"op": "set_scene_order", "order": order}) == []


def test_a_scene_order_without_the_key_is_a_reset():
    assert _problems({"op": "set_scene_order"}) == []


@pytest.mark.parametrize("order", [["t_bass_a", "t_kick_a"], None, []])
def test_a_track_order_is_accepted(order):
    assert _problems({"op": "set_track_order", "sceneId": "sc_a", "order": order}) == []


@pytest.mark.parametrize("op_name, extra", [("set_scene_order", {}), ("set_track_order", {"sceneId": "sc_a"})])
@pytest.mark.parametrize("order, needle", [
    (["sc_a", "sc_a"], "twice"),
    ("sc_a,sc_b", "list"),
    ({"0": "sc_a"}, "list"),
    (["sc_a", "../x"], "order[1]"),
    (["sc_a", 7], "order[1]"),
    ([f"s{i}" for i in range(1025)], "1024"),
])
def test_a_malformed_order_is_refused(op_name, extra, order, needle):
    problems = _problems({"op": op_name, "order": order, **extra})
    assert problems and any(needle in p for p in problems), problems


def test_1024_ids_are_allowed():
    assert _problems({"op": "set_scene_order", "order": [f"s{i}" for i in range(1024)]}) == []


def test_a_track_order_needs_its_scene():
    assert any("sceneId" in p for p in _problems({"op": "set_track_order", "order": ["t_a"]}))
    assert _problems({"op": "set_track_order", "sceneId": "../etc", "order": None})


# -- doc.layout --------------------------------------------------------------

def _doc(layout):
    from tests.fake_contract import seeded_doc

    doc = seeded_doc("arr-1", ["sc_a"])
    doc["layout"] = layout
    return doc


@pytest.mark.parametrize("layout", [
    None,
    {},
    {"sceneOrder": ["sc_b", "sc_a"]},
    {"trackOrder": {"sc_a": ["t_bass_a", "t_kick_a"]}},
    {"sceneOrder": None, "trackOrder": None},
    {"sceneOrder": ["sc_a"], "futureKey": {"x": 1}},  # a newer peer's key is carried
])
def test_a_doc_layout_is_accepted(layout):
    sv.validate_doc_input(_doc(layout))


@pytest.mark.parametrize("layout, needle", [
    ("rows", "layout"),
    ({"sceneOrder": ["sc_a", "sc_a"]}, "twice"),
    ({"trackOrder": ["sc_a"]}, "trackOrder"),
    ({"trackOrder": {"../x": ["t_a"]}}, "trackOrder"),
    ({"trackOrder": {"sc_a": "t_a"}}, "list"),
])
def test_a_malformed_doc_layout_is_refused(layout, needle):
    with pytest.raises(sv.SyncInputError) as exc:
        sv.validate_doc_input(_doc(layout))
    assert any(needle in p for p in exc.value.problems), exc.value.problems
