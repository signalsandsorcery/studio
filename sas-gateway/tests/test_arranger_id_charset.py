"""S-172 (P1): ids a user controls are validated to a filesystem-safe
charset at the edge — [A-Za-z0-9_.:-], 1-128 chars, never '..' — on BOTH
paths that feed the render worker: the bundle manifest (scene_id /
track_id; the cloud generator and the desktop catalog both build from it)
and the desktop sync API (doc, instance, variant, track, scene and treatment
ids; layer keys). A fractional-index orderKey is not an id and keeps its own
rule. Behind this, the compiler and the worker confine paths independently
(test_arranger_path_confinement.py)."""
import copy

import pytest

from app.services.arranger import contract as manifest_contract
from app.services.arranger import sync_validation as sv
from tests.arranger_fixtures import make_manifest
from tests.test_arranger_sync_api import api, engine, fake_storage  # noqa: F401 — fixtures

BAD = ["a/b", "..", "a..b", "../x", "/abs", "x y", "tab\tid", "ü", "a\\b", "a" * 129, "", "semi;colon",
       "q?", "star*", "new\nline"]
GOOD = ["sc_a", "t_kick_a", "3f2b8c1e-0d4a-4c8e-9b1a-7e6f5d4c3b2a", "arr-1:i1", "a.b", "A_9-z.y:x",
        "a" * 128]


def _manifest_with(field, value):
    manifest = make_manifest()
    if field == "scene_id":
        old = manifest["scenes"][0]["scene_id"]
        manifest["scenes"][0]["scene_id"] = value
        for slot in manifest.get("performance_stack") or []:
            if slot.get("scene_id") == old:
                slot["scene_id"] = value
    else:
        manifest["scenes"][0]["stems"][0]["track_id"] = value
    return manifest


@pytest.mark.parametrize("field", ["scene_id", "track_id"])
@pytest.mark.parametrize("value", BAD)
def test_unsafe_manifest_ids_are_refused(field, value):
    with pytest.raises(manifest_contract.ManifestError) as err:
        manifest_contract.validate_manifest(_manifest_with(field, value))
    assert field in str(err.value)


@pytest.mark.parametrize("field", ["scene_id", "track_id"])
@pytest.mark.parametrize("value", GOOD)
def test_safe_manifest_ids_pass(field, value):
    manifest_contract.validate_manifest(_manifest_with(field, value))


def test_a_traversal_manifest_is_a_422_at_the_push(api):
    resp = api.post("/v1/arranger/bundles", json={
        "document_id": "doc-s172", "title": "T",
        "manifest": _manifest_with("scene_id", "x/../../../../tmp/evil")})
    assert resp.status_code == 422, resp.text
    assert resp.json()["detail"]["error"] == "invalid_manifest"


def _doc():
    return {"schema": "sas-arrangement/1", "id": "arr-1", "projectId": "p", "name": "Mix",
            "instances": {"i1": {"id": "i1", "orderKey": "a0", "variantId": "v1"}},
            "variants": {"v1": {"id": "v1", "sceneId": "sc_a", "lengthBars": 4, "newLayers": "on",
                                "layers": {"t_kick": {"play": "on"}}}}}


def _problems(fn, arg):
    try:
        fn(arg)
    except sv.SyncInputError as exc:
        return exc.problems
    return []


@pytest.mark.parametrize("value", BAD)
def test_unsafe_sync_ids_are_refused(value):
    for mutate in (
        lambda d: d.update(id=value),
        lambda d: d["instances"]["i1"].update(id=value),
        lambda d: d["instances"]["i1"].update(variantId=value),
        lambda d: d["variants"]["v1"].update(id=value),
        lambda d: d["variants"]["v1"].update(sceneId=value),
        lambda d: d["variants"]["v1"]["layers"].update({value: {"play": "on"}}),
    ):
        doc = _doc()
        mutate(doc)
        assert _problems(sv.validate_doc_input, doc), (value, doc)
    for op in ({"op": "set_layer_play", "variantId": "v1", "trackId": value, "play": "on"},
               {"op": "move_instance", "instanceId": value, "orderKey": "a1"},
               {"op": "insert_instance", "instanceId": "i2", "orderKey": "a1",
                "newVariant": {"variantId": "v2", "sceneId": value}}):
        assert _problems(sv.validate_ops, [op]), (value, op)


@pytest.mark.parametrize("value", GOOD)
def test_safe_sync_ids_pass(value):
    doc = _doc()
    doc["id"] = value
    doc["instances"] = {value: {"id": value, "orderKey": "a0", "variantId": "v1"}}
    doc["variants"]["v1"]["layers"] = {value: {"play": "on"}}
    assert _problems(sv.validate_doc_input, doc) == []
    assert _problems(sv.validate_ops, [{"op": "set_layer_play", "variantId": "v1", "trackId": value,
                                        "play": "on"}]) == []


def test_an_order_key_keeps_its_own_rule():
    """Fractional-index keys are not ids and never name a file: any printable
    ASCII, as before (never stricter than the engine)."""
    doc = _doc()
    doc["instances"]["i1"]["orderKey"] = "a0~V!z"
    assert _problems(sv.validate_doc_input, doc) == []
    assert _problems(sv.validate_ops, [{"op": "move_instance", "instanceId": "i1", "orderKey": "a0~V!z"}]) == []


def test_every_fixture_id_is_safe():
    """The gateway's own fixtures (manifest + seeded docs) pass unchanged."""
    from tests.fake_contract import seeded_doc
    manifest_contract.validate_manifest(make_manifest())
    assert _problems(sv.validate_doc_input, seeded_doc("arr-1", ["sc_a", "sc_b"])) == []
    assert copy.deepcopy(make_manifest()) == make_manifest()
