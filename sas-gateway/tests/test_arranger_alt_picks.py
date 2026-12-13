"""S-319 (contract 0.11.0): take rotation per section. A track group's
alternatives (manifest alt_group_id / alt_group_order → catalog altGroupId /
altOrder) rotate across a scene's instances; `set_instance_alt_pick` and
instance `altPicks` pin which unit plays where. The guard checks structure
and bounds; the engine normalizes. Without the catalog fields the engine
can't tell alternatives apart, and every take would sound at once."""
import copy

import pytest

from app.services.arranger import sync_validation as sv
from app.services.arranger.desktop_catalog import catalog_from_manifest
from tests.arranger_fixtures import fake_sha, make_manifest


def _problems(op):
    try:
        sv.validate_ops([op])
    except sv.SyncInputError as exc:
        return exc.problems
    return []


def _pick(**over):
    op = {"op": "set_instance_alt_pick", "instanceId": "i1", "groupId": "g_lead", "order": 1}
    op.update(over)
    return op


# -- set_instance_alt_pick ------------------------------------------------------

@pytest.mark.parametrize("order", [0, 1, 1023, None])
def test_a_pick_is_accepted(order):
    assert _problems(_pick(order=order)) == []


def test_a_pick_without_the_order_key_clears_it():
    op = _pick()
    del op["order"]
    assert _problems(op) == []


@pytest.mark.parametrize("over, needle", [
    ({"groupId": None}, "groupId"),
    ({"groupId": "../x"}, "groupId"),
    ({"order": True}, "order"),
    ({"order": -1}, "order"),
    ({"order": 1024}, "order"),
    ({"order": 1.5}, "order"),
    ({"order": "1"}, "order"),
    ({"instanceId": "../i"}, "instanceId"),
])
def test_a_malformed_pick_is_refused(over, needle):
    problems = _problems(_pick(**over))
    assert problems and any(needle in p for p in problems), problems


def test_a_pick_needs_its_group():
    op = _pick()
    del op["groupId"]
    assert any("groupId" in p for p in _problems(op))


# -- altPicks on insert_instance and on doc instances ----------------------------

def _insert(alt_picks):
    return {"op": "insert_instance", "instanceId": "i9", "orderKey": "a5", "variantId": "v1", "altPicks": alt_picks}


BAD_PICKS = [
    ("g_lead", "altPicks"),
    ({f"g{i}": 0 for i in range(65)}, "64"),
    ({"../g": 0}, "altPicks"),
    ({"g_lead": True}, "altPicks"),
    ({"g_lead": -1}, "altPicks"),
    ({"g_lead": 1024}, "altPicks"),
    ({"g_lead": 0.5}, "altPicks"),
]


def test_insert_instance_takes_its_picks():
    assert _problems(_insert({"g_lead": 1, "g_pad": 0})) == []
    assert _problems(_insert({f"g{i}": 0 for i in range(64)})) == []
    assert _problems(_insert(None)) == []


@pytest.mark.parametrize("picks, needle", BAD_PICKS)
def test_insert_instance_refuses_malformed_picks(picks, needle):
    problems = _problems(_insert(picks))
    assert problems and any(needle in p for p in problems), problems


def _doc_with(picks):
    from tests.fake_contract import seeded_doc

    doc = seeded_doc("arr-1", ["sc_a", "sc_b"])
    first = next(iter(doc["instances"]))
    doc["instances"][first]["altPicks"] = picks
    return doc


def test_a_doc_with_alt_picks_round_trips_through_validation():
    doc = _doc_with({"g_lead": 1})
    before = copy.deepcopy(doc)
    sv.validate_doc_input(doc)  # raises on a problem
    assert doc == before  # validation never rewrites a doc


@pytest.mark.parametrize("picks, needle", BAD_PICKS)
def test_a_doc_with_malformed_alt_picks_is_refused(picks, needle):
    with pytest.raises(sv.SyncInputError) as exc:
        sv.validate_doc_input(_doc_with(picks))
    assert any(needle in p for p in exc.value.problems), exc.value.problems


# -- the catalog carries the alternatives ---------------------------------------

def _manifest_with_takes():
    m = make_manifest()
    for name, order in (("take_a", 0), ("take_b", 1)):
        sha = fake_sha(f"sc_a/{name}")
        m["files"].append({"sha256": sha, "size_bytes": 1_000_000, "logical_path": f"stems/sc_a/{name}.wav",
                           "kind": "stem"})
        m["scenes"][0]["stems"].append({"content_hash": sha, "track_id": f"t_{name}", "name": name, "role": "lead",
                                        "family": "harmonic", "volume": 0.8, "pan": 0.0, "lufs_i": -16.0,
                                        "recipe_hash": f"recipe:sc_a:{name}", "alt_group_id": "g_lead",
                                        "alt_group_order": order})
    return m


def test_the_catalog_carries_alt_groups_and_units():
    tracks = {t["id"]: t for t in catalog_from_manifest(_manifest_with_takes())["tracks"]}
    assert (tracks["t_take_a"]["altGroupId"], tracks["t_take_a"]["altOrder"]) == ("g_lead", 0)
    assert (tracks["t_take_b"]["altGroupId"], tracks["t_take_b"]["altOrder"]) == ("g_lead", 1)
    assert "altGroupId" not in tracks["t_kick_a"] and "altOrder" not in tracks["t_kick_a"]
