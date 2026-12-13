"""S-197 (web parity P1, D-082): GET /v1/arranger/drafts/{id}/doc carries
`availability`, a sibling of `catalog` (whose shape is untouched):

    {"bundle_id", "scene_ids", "track_ids_with_stems", "sealed_at"}

It describes the bundle a push on this draft is validated against (the
draft's own bundle, the ops endpoint's fallback), so a web client can tell
in advance what will pass `422 unknown_scene` / `422 stems_missing`. The
tests prove that through the real 422 paths, not by restating the rule.
Null only if the draft's bundle row is gone (Draft.bundle_id is NOT NULL
with an FK, so in practice every draft, cloud ones included, has one)."""
import copy
import uuid

from app.models.arranger import Bundle, Draft
from tests.arranger_fixtures import make_manifest
from tests.fake_contract import seeded_doc
from tests.test_arranger_sync_api import (  # noqa: F401 — fixtures
    api,
    create,
    desktop,
    engine,
    fake_storage,
    post_ops,
    push,
)

# catalog_from_manifest(make_manifest()) as served before S-197: unchanged.
CATALOG_SNAPSHOT = {
    "scenes": [{"id": "sc_a", "loopBars": 8, "meter": "4/4", "name": "SC_A"},
               {"id": "sc_b", "loopBars": 8, "meter": "4/4", "name": "SC_B"}],
    "tracks": [{"homeSceneId": "sc_a", "id": "t_kick_a", "name": "kick_a", "role": "kicks", "stemRef": "t_kick_a"},
               {"homeSceneId": "sc_a", "id": "t_bass_a", "name": "bass_a", "role": "bass", "stemRef": "t_bass_a"},
               {"homeSceneId": "sc_a", "id": "t_pads_a", "name": "pads_a", "role": "pads", "stemRef": "t_pads_a"},
               {"homeSceneId": "sc_b", "id": "t_kick_b", "name": "kick_b", "role": "kicks", "stemRef": "t_kick_b"},
               {"homeSceneId": "sc_b", "id": "t_lead_b", "name": "lead_b", "role": "lead", "stemRef": "t_lead_b"}],
}


def _doc_body(api, draft_id):
    resp = api.get(f"/v1/arranger/drafts/{draft_id}/doc")
    assert resp.status_code == 200, resp.text
    return resp.json()


def test_a_desktop_draft_reports_its_bundles_availability(api, fake_storage, db):
    plan, root = desktop(api, fake_storage, db)
    body = _doc_body(api, root["draft_id"])
    bundle = db.get(Bundle, uuid.UUID(plan["bundle_id"]))
    assert body["availability"] == {
        "bundle_id": plan["bundle_id"],
        "scene_ids": ["sc_a", "sc_b"],
        "track_ids_with_stems": ["t_kick_a", "t_bass_a", "t_pads_a", "t_kick_b", "t_lead_b"],
        "sealed_at": bundle.sealed_at.isoformat(),
    }


def test_the_catalog_is_unchanged(api, fake_storage, db):
    _plan, root = desktop(api, fake_storage, db)
    body = _doc_body(api, root["draft_id"])
    assert body["catalog"] == CATALOG_SNAPSHOT
    assert set(body) == {"source", "draft_id", "doc", "doc_hash", "contract_version", "catalog", "availability"}


def test_availability_is_exactly_what_passes_the_422s(api, fake_storage, db):
    """Every listed scene passes unknown_scene and every listed track passes
    stems_missing; anything else is refused — through the real endpoint."""
    _plan, root = desktop(api, fake_storage, db)
    avail = _doc_body(api, root["draft_id"])["availability"]
    head = root["draft_id"]
    for track in avail["track_ids_with_stems"]:
        resp = post_ops(api, head, [{"op": "set_layer_play", "variantId": "v1", "trackId": track, "play": "on"}])
        assert resp.status_code == 200, (track, resp.text)
        head = resp.json()["draft_id"]
    refused = post_ops(api, head, [{"op": "set_layer_play", "variantId": "v1", "trackId": "t_not_pushed",
                                    "play": "on"}])
    assert refused.status_code == 422 and refused.json()["detail"]["error"] == "stems_missing"
    for n, scene in enumerate(avail["scene_ids"]):
        resp = post_ops(api, head, [{"op": "insert_instance", "instanceId": f"x{n}", "orderKey": f"b{n}",
                                     "newVariant": {"variantId": f"xv{n}", "sceneId": scene}}])
        assert resp.status_code == 200, (scene, resp.text)
        head = resp.json()["draft_id"]
    refused = post_ops(api, head, [{"op": "insert_instance", "instanceId": "y", "orderKey": "c0",
                                    "newVariant": {"variantId": "yv", "sceneId": "sc_unknown"}}])
    assert refused.status_code == 422 and refused.json()["detail"]["error"] == "unknown_scene"


def test_a_track_without_a_stem_is_absent(api, fake_storage, db):
    manifest = make_manifest()
    sc_b = next(s for s in manifest["scenes"] if s["scene_id"] == "sc_b")
    lead = next(st for st in sc_b["stems"] if st["track_id"] == "t_lead_b")
    sc_b["stems"].remove(lead)
    manifest["files"] = [f for f in manifest["files"] if f["sha256"] != lead["content_hash"]]
    plan = push(api, fake_storage, db, manifest=manifest)
    root = create(api, plan["project_id"], seeded_doc("arr-1", ["sc_a", "sc_b"])).json()
    avail = _doc_body(api, root["draft_id"])["availability"]
    assert "t_lead_b" not in avail["track_ids_with_stems"]
    assert avail["track_ids_with_stems"] == ["t_kick_a", "t_bass_a", "t_pads_a", "t_kick_b"]
    refused = post_ops(api, root["draft_id"], [{"op": "set_layer_play", "variantId": "v1", "trackId": "t_lead_b",
                                                "play": "on"}])
    assert refused.status_code == 422 and refused.json()["detail"]["track_ids"] == ["t_lead_b"]


def test_a_cloud_draft_reports_the_bundle_it_was_made_from(api, fake_storage, db):
    plan = push(api, fake_storage, db)
    cloud = db.query(Draft).filter(Draft.origin == "cloud").first()
    contract = copy.deepcopy(cloud.contract)
    contract.setdefault("plan", {})["matrix"] = {"sections": [], "grid": {}}
    cloud.contract = contract
    db.commit()
    body = _doc_body(api, cloud.id)
    assert body["source"] == "converted"
    assert body["availability"]["bundle_id"] == plan["bundle_id"]
    assert body["availability"]["scene_ids"] == ["sc_a", "sc_b"]


def test_availability_is_null_without_a_bundle(api, fake_storage, db):
    _plan, root = desktop(api, fake_storage, db)
    draft = db.get(Draft, uuid.UUID(root["draft_id"]))
    draft.bundle_id = uuid.uuid4()  # the bundle row is gone (SQLite doesn't enforce the FK here)
    db.commit()
    body = _doc_body(api, root["draft_id"])
    assert body["availability"] is None and body["catalog"] is None
