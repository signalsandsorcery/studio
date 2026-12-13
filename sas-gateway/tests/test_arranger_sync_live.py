"""The sync API end to end on the REAL contract engine (vendor/contract.mjs):
a desktop doc and ops go through node's applyOps/lowerLiteral/toContract,
and the stored contract compiles in the render compiler — guest runs carry
source_offset_beats, stems carry their own meter. Skipped until the bundle is
built (contract_cli/build.sh) and S-053's engine is implemented.
"""
import copy
import os
import shutil
import uuid
from pathlib import Path

import pytest

from app.main import app
from app.models.arranger import Draft
from app.services.arranger.contract_bridge import (
    ContractEngineError,
    NodeContractEngine,
    get_contract_engine,
)
from app.worker.compiler import compile_render_plan, contract_blob_hashes
from tests.test_arranger_sync_api import api, fake_storage, push  # noqa: F401 — fixtures

# SAS_TEST_CONTRACT_JS: run these against another build of the engine (e.g.
# a scratch bundle of sas-arranger's working tree, before it is vendored).
BUNDLE = Path(os.environ.get("SAS_TEST_CONTRACT_JS")
              or Path(__file__).resolve().parents[1] / "vendor" / "contract.mjs")


@pytest.fixture
def engine():
    if shutil.which("node") is None or not BUNDLE.exists():
        pytest.skip("vendor/contract.mjs not built — run contract_cli/build.sh")
    real = NodeContractEngine(js_path=str(BUNDLE), node="node")
    try:
        real.apply(None, [{"op": "create_arrangement", "arrangementId": "probe",
                           "projectId": "p", "name": "n"}], {"scenes": [], "tracks": []})
    except ContractEngineError as exc:
        if "not implemented" in str(exc):
            pytest.skip("contract package applyOps not implemented yet (S-053)")
        raise
    return real


def _doc(engine, catalog):
    ops = [{"op": "create_arrangement", "arrangementId": "arr-live", "projectId": "local",
            "name": "Live mix"},
           {"op": "insert_instance", "instanceId": "i1", "orderKey": "a0",
            "newVariant": {"variantId": "v1", "sceneId": "sc_a", "lengthBars": 6}},
           {"op": "insert_instance", "instanceId": "i2", "orderKey": "a1",
            "newVariant": {"variantId": "v2", "sceneId": "sc_b"}}]
    return engine.apply(None, ops, catalog)["doc"]


def test_desktop_sync_on_the_real_engine(api, fake_storage, db, engine):
    app.dependency_overrides[get_contract_engine] = lambda: engine
    plan = push(api, fake_storage, db)
    from app.models.arranger import Bundle
    from app.services.arranger.desktop_catalog import catalog_from_manifest
    bundle = db.get(Bundle, uuid.UUID(plan["bundle_id"]))
    doc = _doc(engine, catalog_from_manifest(bundle.manifest))
    version = engine.version()

    first = api.post(f"/v1/arranger/projects/{plan['project_id']}/arrangements",
                     json={"doc": doc, "contract_version": version})
    assert first.status_code == 201, first.text
    root = first.json()

    # Paint scene a's kick as a guest under b: its run carries on from a.
    ops = [{"op": "set_layer_play", "variantId": "v2", "trackId": "t_kick_a", "play": "on"},
           {"op": "set_layer_gain", "variantId": "v2", "trackId": "t_kick_a", "gainDb": -3}]
    resp = api.post(f"/v1/arranger/drafts/{root['draft_id']}/ops",
                    json={"ops": ops, "contract_version": version})
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["changed"] and body["dropped"] == [] and len(body["applied"]) == 2

    child = db.get(Draft, uuid.UUID(body["draft_id"]))
    contract = child.contract
    assert contract["plan"]["source"] == "desktop"
    b_block = next(b for b in contract["blocks"] if b["block_id"] == "i2")
    guest = next(l for l in b_block["lanes"] if l["stem_ref"] == "t_kick_a")
    # a's 8-bar kick ran 6 bars (24 qn) in i1: the guest run continues at phase 24.
    assert guest["source_offset_beats"] == 24 and guest["gain_db"] == -3
    assert contract["stem_refs"]["t_kick_a"]["time_signature"] == "4/4"

    compiled = compile_render_plan(
        contract, {h: f"/blobs/{h}" for h in contract_blob_hashes(contract)}, "/tmp/live")
    assert compiled["total_frames"] == (6 + 8) * 4 * 24000

    # The head poll and ops-since agree with what landed.
    head = api.get(f"/v1/arranger/projects/{plan['project_id']}/head").json()
    desktop = next(a for a in head["arrangements"] if a["origin"] == "desktop")
    assert desktop["head_draft_id"] == body["draft_id"] and head["contract_version"] == version
    since = api.get(f"/v1/arranger/drafts/{body['draft_id']}/ops-since/{root['draft_id']}").json()
    assert since["ops"] == body["applied"]


def test_a_phase_offset_reaches_the_render(api, fake_storage, db, engine):
    """Contract 0.4.0: a lane's phaseOffsetBeats (set by set_layer_phase
    offsetBeats, e.g. a phase-exact paste) lowers into source_offset_beats and
    the compiler reads the loop from there."""
    app.dependency_overrides[get_contract_engine] = lambda: engine
    plan = push(api, fake_storage, db)
    from app.models.arranger import Bundle
    from app.services.arranger.desktop_catalog import catalog_from_manifest
    bundle = db.get(Bundle, uuid.UUID(plan["bundle_id"]))
    doc = _doc(engine, catalog_from_manifest(bundle.manifest))
    version = engine.version()
    root = api.post(f"/v1/arranger/projects/{plan['project_id']}/arrangements",
                    json={"doc": doc, "contract_version": version}).json()
    resp = api.post(f"/v1/arranger/drafts/{root['draft_id']}/ops", json={
        "contract_version": version,
        "ops": [{"op": "set_layer_phase", "variantId": "v1", "trackId": "t_kick_a",
                 "phase": None, "offsetBeats": 6}]})
    assert resp.status_code == 200, resp.text
    contract = db.get(Draft, uuid.UUID(resp.json()["draft_id"])).contract
    lane = next(l for l in contract["blocks"][0]["lanes"] if l["stem_ref"] == "t_kick_a")
    assert lane["source_offset_beats"] == 6  # home 'host' anchor 0, + 6 beats
    compiled = compile_render_plan(
        contract, {h: f"/blobs/{h}" for h in contract_blob_hashes(contract)}, "/tmp/live")
    trims = {s["output"]: s for s in compiled["steps"] if s["op"] == "trim-range"}
    mix = next(s for s in compiled["steps"] if s["op"] == "mix")
    kick = contract["stem_refs"]["t_kick_a"]["content_hash"]
    first = next(trims[i["path"]] for i in mix["spec"]["inputs"]
                 if i["path"] in trims and trims[i["path"]]["input"].endswith(kick))
    assert first["start_beat"] == 6.0  # the loop is read from beat 6, as the desktop plays it


def test_wave_edits_reach_the_render(api, fake_storage, db, engine):
    """Contract 0.6.0 (S-102/S-103): a fade curve and a gain envelope, sent as
    ops through the real engine, lower onto the lane (fade_in_curve,
    gain_points spanning the lane) and the compiler plays them as ONE run
    envelope: linear fade × the dB ramp."""
    from app.worker.compiler import _eval_env

    app.dependency_overrides[get_contract_engine] = lambda: engine
    plan = push(api, fake_storage, db)
    from app.models.arranger import Bundle
    from app.services.arranger.desktop_catalog import catalog_from_manifest
    bundle = db.get(Bundle, uuid.UUID(plan["bundle_id"]))
    doc = _doc(engine, catalog_from_manifest(bundle.manifest))
    version = engine.version()
    root = api.post(f"/v1/arranger/projects/{plan['project_id']}/arrangements",
                    json={"doc": doc, "contract_version": version}).json()
    resp = api.post(f"/v1/arranger/drafts/{root['draft_id']}/ops", json={
        "contract_version": version,
        "ops": [{"op": "set_layer_fade", "variantId": "v1", "trackId": "t_kick_a",
                 "fadeInBeats": 4, "fadeInCurve": "linear"},
                {"op": "set_layer_gain_envelope", "variantId": "v1", "trackId": "t_kick_a",
                 "points": [{"beat": 0, "db": 0}, {"beat": 8, "db": -12}]}]})
    assert resp.status_code == 200, resp.text
    assert resp.json()["dropped"] == []
    contract = db.get(Draft, uuid.UUID(resp.json()["draft_id"])).contract
    lane = next(l for l in contract["blocks"][0]["lanes"] if l["stem_ref"] == "t_kick_a")
    assert lane["fade_in_curve"] == "linear" and "fade_out_curve" not in lane
    points = lane["gain_points"]
    assert points[0] == {"beat": 0, "db": 0} and points[-1]["db"] == -12  # held to the lane's end
    compiled = compile_render_plan(
        contract, {h: f"/blobs/{h}" for h in contract_blob_hashes(contract)}, "/tmp/live")
    mix = next(s for s in compiled["steps"] if s["op"] == "mix")
    kick = contract["stem_refs"]["t_kick_a"]["content_hash"]
    first = next(i for i in mix["spec"]["inputs"] if kick in i["path"] or "t_kick_a" in i["path"])
    fpq = contract["sample_rate"] * 60 / contract["project_bpm"]
    env = first["envelope"]
    assert _eval_env(env, 0) == 0.0                                         # the fade opens it
    assert _eval_env(env, round(2 * fpq)) == round(0.5 * 10 ** (-3 / 20), 6)  # half fade × −3 dB
    assert _eval_env(env, round(4 * fpq)) == round(10 ** (-6 / 20), 6)        # fade done, −6 dB


def test_lane_splits_are_carried_and_never_heard(api, fake_storage, db, engine):
    """S-119 (D-054): a lane's `splits` (clip boundaries) ride the stored doc —
    through first sync, an unrelated op and GET …/doc — and lowering ignores
    them: the contract is the same with or without."""
    app.dependency_overrides[get_contract_engine] = lambda: engine
    plan = push(api, fake_storage, db)
    from app.models.arranger import Bundle
    from app.services.arranger.desktop_catalog import (
        catalog_from_manifest,
        contract_opts_from_manifest,
    )
    bundle = db.get(Bundle, uuid.UUID(plan["bundle_id"]))
    catalog = catalog_from_manifest(bundle.manifest)
    plain = _doc(engine, catalog)
    plain["variants"]["v1"].setdefault("layers", {})["t_kick_a"] = {"play": "on"}
    doc = copy.deepcopy(plain)
    doc["variants"]["v1"]["layers"]["t_kick_a"]["splits"] = [1, 3]

    opts = contract_opts_from_manifest(bundle.manifest, bundle.bundle_hash)
    with_splits, without = engine.lower(doc, catalog, opts), engine.lower(plain, catalog, opts)
    assert with_splits["problems"] == [] and with_splits["contract"] == without["contract"]

    version = engine.version()
    root = api.post(f"/v1/arranger/projects/{plan['project_id']}/arrangements",
                    json={"doc": doc, "contract_version": version})
    assert root.status_code == 201, root.text
    resp = api.post(f"/v1/arranger/drafts/{root.json()['draft_id']}/ops", json={
        "contract_version": version,
        "ops": [{"op": "set_layer_gain", "variantId": "v1", "trackId": "t_kick_a", "gainDb": -3}]})
    assert resp.status_code == 200, resp.text
    head = resp.json()["draft_id"]
    stored = db.get(Draft, uuid.UUID(head)).doc
    assert stored["variants"]["v1"]["layers"]["t_kick_a"]["splits"] == [1, 3]
    served = api.get(f"/v1/arranger/drafts/{head}/doc").json()
    assert served["source"] == "stored"
    assert served["doc"]["variants"]["v1"]["layers"]["t_kick_a"]["splits"] == [1, 3]


def test_set_layer_splits_through_the_real_engine(api, fake_storage, db, engine):
    """S-119: an UNSORTED splits list passes the gateway's guard and the
    engine sorts it (the guard is never stricter); the render is untouched."""
    app.dependency_overrides[get_contract_engine] = lambda: engine
    plan = push(api, fake_storage, db)
    from app.models.arranger import Bundle
    from app.services.arranger.desktop_catalog import catalog_from_manifest
    bundle = db.get(Bundle, uuid.UUID(plan["bundle_id"]))
    doc = _doc(engine, catalog_from_manifest(bundle.manifest))
    version = engine.version()
    root = api.post(f"/v1/arranger/projects/{plan['project_id']}/arrangements",
                    json={"doc": doc, "contract_version": version}).json()
    resp = api.post(f"/v1/arranger/drafts/{root['draft_id']}/ops", json={
        "contract_version": version,
        "ops": [{"op": "set_layer_splits", "variantId": "v1", "trackId": "t_kick_a", "splits": [5, 1, 3]}]})
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["dropped"] == [] and body["applied"][0]["splits"] == [1, 3, 5]
    child = db.get(Draft, uuid.UUID(body["draft_id"]))
    assert child.doc["variants"]["v1"]["layers"]["t_kick_a"]["splits"] == [1, 3, 5]
    assert child.contract["blocks"] == db.get(Draft, uuid.UUID(root["draft_id"])).contract["blocks"]
    dup = api.post(f"/v1/arranger/drafts/{body['draft_id']}/ops", json={
        "contract_version": version,
        "ops": [{"op": "set_layer_splits", "variantId": "v1", "trackId": "t_kick_a", "splits": [2, 2]}]})
    assert dup.status_code == 422 and dup.json()["detail"]["error"] == "invalid_ops"


def test_track_mute_and_solo_reach_the_render(api, fake_storage, db, engine):
    """S-170 (D-071, contract 0.8.0): set_track_mute / set_track_solo ops land
    as doc.trackStates, lower to contract.mix.stem_muted (mute wins; a solo
    silences every other row) and the cloud render plays those stems at gain 0."""
    probe = engine.apply(None, [{"op": "create_arrangement", "arrangementId": "probe", "projectId": "p",
                                 "name": "n"}], {"scenes": [], "tracks": []})
    tried = engine.apply(probe["doc"], [{"op": "set_track_mute", "trackId": "t", "muted": False}],
                         {"scenes": [], "tracks": []})
    if tried.get("dropped"):  # an engine before 0.8.0 drops it: 'unknown op'
        pytest.skip(f"the contract engine predates mute / solo (S-166): {tried['dropped'][0]['detail']}")
    app.dependency_overrides[get_contract_engine] = lambda: engine
    plan = push(api, fake_storage, db)
    from app.models.arranger import Bundle
    from app.services.arranger.desktop_catalog import catalog_from_manifest
    bundle = db.get(Bundle, uuid.UUID(plan["bundle_id"]))
    catalog = catalog_from_manifest(bundle.manifest)
    doc = _doc(engine, catalog)
    version = engine.version()
    root = api.post(f"/v1/arranger/projects/{plan['project_id']}/arrangements",
                    json={"doc": doc, "contract_version": version}).json()

    def ops(draft_id, batch):
        resp = api.post(f"/v1/arranger/drafts/{draft_id}/ops",
                        json={"contract_version": version, "ops": batch})
        assert resp.status_code == 200, resp.text
        assert resp.json()["dropped"] == [], resp.json()["dropped"]
        return resp.json()["draft_id"]

    muted = ops(root["draft_id"], [{"op": "set_track_mute", "trackId": "t_kick_a", "muted": True}])
    draft = db.get(Draft, uuid.UUID(muted))
    assert draft.doc["trackStates"] == {"t_kick_a": {"muted": True}}
    assert draft.contract["mix"]["stem_muted"] == ["t_kick_a"]
    compiled = compile_render_plan(
        draft.contract, {h: f"/blobs/{h}" for h in contract_blob_hashes(draft.contract)}, "/tmp/live")
    kick = draft.contract["stem_refs"]["t_kick_a"]["content_hash"]
    inputs = [i for s in compiled["steps"] if s["op"] == "mix" for i in s["spec"]["inputs"]]
    kick_inputs = [i for i in inputs if kick in i["path"] or "t_kick_a" in i["path"]]
    assert kick_inputs and all(i["gain"] == 0.0 for i in kick_inputs)
    assert any(i["gain"] > 0 for i in inputs if i not in kick_inputs)

    soloed = ops(muted, [{"op": "set_track_solo", "trackId": "t_bass_a", "soloed": True}])
    silent = db.get(Draft, uuid.UUID(soloed)).contract["mix"]["stem_muted"]
    assert "t_bass_a" not in silent and "t_kick_a" in silent
    assert set(silent) == {t["id"] for t in catalog["tracks"]} - {"t_bass_a"}

    cleared = ops(soloed, [{"op": "set_track_solo", "trackId": "t_bass_a", "soloed": False},
                           {"op": "set_track_mute", "trackId": "t_kick_a", "muted": False}])
    final = db.get(Draft, uuid.UUID(cleared))
    assert "trackStates" not in final.doc and "stem_muted" not in final.contract["mix"]


def test_scene_gains_reach_the_render(api, fake_storage, db, engine):
    """S-270 (contract 0.9.0): set_scene_gain lands as doc.sceneGains and
    lowering folds it into every lane gain of the scene's home tracks, so the
    cloud render plays them that much quieter/louder — other scenes untouched;
    clearing it restores the exact contract."""
    probe = engine.apply(None, [{"op": "create_arrangement", "arrangementId": "probe", "projectId": "p",
                                 "name": "n"}], {"scenes": [], "tracks": []})
    tried = engine.apply(probe["doc"], [{"op": "set_scene_gain", "sceneId": "s", "gain": None}],
                         {"scenes": [], "tracks": []})
    if tried.get("dropped"):  # an engine before 0.9.0 drops it: 'unknown op'
        pytest.skip(f"the contract engine predates scene gains (S-270): {tried['dropped'][0]['detail']}")
    app.dependency_overrides[get_contract_engine] = lambda: engine
    plan = push(api, fake_storage, db)
    from app.models.arranger import Bundle
    from app.services.arranger.desktop_catalog import catalog_from_manifest
    catalog = catalog_from_manifest(db.get(Bundle, uuid.UUID(plan["bundle_id"])).manifest)
    version = engine.version()
    root = api.post(f"/v1/arranger/projects/{plan['project_id']}/arrangements",
                    json={"doc": _doc(engine, catalog), "contract_version": version}).json()

    def ops(draft_id, batch):
        resp = api.post(f"/v1/arranger/drafts/{draft_id}/ops", json={"contract_version": version, "ops": batch})
        assert resp.status_code == 200, resp.text
        assert resp.json()["dropped"] == [], resp.json()["dropped"]
        return resp.json()["draft_id"]

    def gains(contract, track_id):
        compiled = compile_render_plan(contract, {h: f"/blobs/{h}" for h in contract_blob_hashes(contract)}, "/tmp/live")
        sha = contract["stem_refs"][track_id]["content_hash"]
        return [i["gain"] for s in compiled["steps"] if s["op"] == "mix" for i in s["spec"]["inputs"]
                if sha in i["path"] or track_id in i["path"]]

    before = db.get(Draft, uuid.UUID(root["draft_id"])).contract
    gained = ops(root["draft_id"], [{"op": "set_scene_gain", "sceneId": "sc_a",
                                     "gain": {"gainDb": -6, "source": "kick-match",
                                              "match": {"basis": "kick", "measuredLufs": -8.0, "targetLufs": -14.0}}}])
    draft = db.get(Draft, uuid.UUID(gained))
    assert draft.doc["sceneGains"]["sc_a"]["gainDb"] == -6
    assert draft.doc["sceneGains"]["sc_a"]["match"]["basis"] == "kick"  # carried for Details, never lowered
    home, other = gains(before, "t_kick_a"), gains(draft.contract, "t_kick_a")
    assert home and len(home) == len(other)
    assert all(abs(a / b - 10 ** (-6 / 20)) < 1e-3 for a, b in zip(other, home) if b > 0)
    if "t_kick_b" in before["stem_refs"]:  # a track homed in another scene keeps its level
        assert gains(draft.contract, "t_kick_b") == gains(before, "t_kick_b")

    cleared = ops(gained, [{"op": "set_scene_gain", "sceneId": "sc_a", "gain": None}])
    final = db.get(Draft, uuid.UUID(cleared))
    assert "sceneGains" not in final.doc
    assert gains(final.contract, "t_kick_a") == gains(before, "t_kick_a")


def test_reordering_never_changes_the_render(api, fake_storage, db, engine):
    """S-284 / S-285 (contract 0.10.0): set_scene_order / set_track_order land
    as doc.layout — the Arrange view's row order — and never reach lowering:
    the stored contract and the compiled render are identical before, during
    and after a reorder; resetting clears the layout."""
    probe = engine.apply(None, [{"op": "create_arrangement", "arrangementId": "probe", "projectId": "p",
                                 "name": "n"}], {"scenes": [], "tracks": []})
    tried = engine.apply(probe["doc"], [{"op": "set_scene_order", "order": None}], {"scenes": [], "tracks": []})
    if tried.get("dropped"):  # an engine before 0.10.0 drops it: 'unknown op'
        pytest.skip(f"the contract engine predates reordering (S-284): {tried['dropped'][0]['detail']}")
    app.dependency_overrides[get_contract_engine] = lambda: engine
    plan = push(api, fake_storage, db)
    from app.models.arranger import Bundle
    from app.services.arranger.desktop_catalog import catalog_from_manifest
    catalog = catalog_from_manifest(db.get(Bundle, uuid.UUID(plan["bundle_id"])).manifest)
    version = engine.version()
    root = api.post(f"/v1/arranger/projects/{plan['project_id']}/arrangements",
                    json={"doc": _doc(engine, catalog), "contract_version": version}).json()

    def ops(draft_id, batch):
        resp = api.post(f"/v1/arranger/drafts/{draft_id}/ops", json={"contract_version": version, "ops": batch})
        assert resp.status_code == 200, resp.text
        assert resp.json()["dropped"] == [], resp.json()["dropped"]
        return resp.json()["draft_id"]

    def render(contract):
        return compile_render_plan(contract, {h: f"/blobs/{h}" for h in contract_blob_hashes(contract)}, "/tmp/live")

    before = db.get(Draft, uuid.UUID(root["draft_id"]))
    scenes = [s["id"] for s in catalog["scenes"]]
    tracks_a = [t["id"] for t in catalog["tracks"] if t.get("sceneId", t.get("homeSceneId")) == scenes[0]] or \
               [t["id"] for t in catalog["tracks"]][:3]
    reordered = ops(root["draft_id"], [{"op": "set_scene_order", "order": list(reversed(scenes))},
                                       {"op": "set_track_order", "sceneId": scenes[0], "order": list(reversed(tracks_a))}])
    draft = db.get(Draft, uuid.UUID(reordered))
    assert draft.doc["layout"]["sceneOrder"] == list(reversed(scenes))
    assert draft.doc["layout"]["trackOrder"][scenes[0]] == list(reversed(tracks_a))
    assert draft.contract == before.contract  # view state only: nothing lowered changes
    assert render(draft.contract) == render(before.contract)

    reset = ops(reordered, [{"op": "set_scene_order", "order": None},
                            {"op": "set_track_order", "sceneId": scenes[0], "order": []}])
    final = db.get(Draft, uuid.UUID(reset))
    assert "layout" not in final.doc
    assert final.contract == before.contract


def test_take_rotation_and_picks_reach_the_render(api, fake_storage, db, engine):
    """S-319 (contract 0.11.0): two takes of one part (alt_group_id g_lead,
    alt_group_order 0 / 1) reach the engine's catalog as altGroupId / altOrder,
    so exactly ONE take sounds in an instance (its rotation unit) — never both.
    set_instance_alt_pick pins the other take there; clearing it restores the
    rotation. The doc carrying altPicks passes the gateway's doc guard."""
    from app.services.arranger import sync_validation as sv
    from tests.test_arranger_alt_picks import _manifest_with_takes

    probe = engine.apply(None, [{"op": "create_arrangement", "arrangementId": "probe", "projectId": "p",
                                 "name": "n"}], {"scenes": [], "tracks": []})
    tried = engine.apply(probe["doc"], [{"op": "set_instance_alt_pick", "instanceId": "x", "groupId": "g",
                                         "order": None}], {"scenes": [], "tracks": []})
    if any("unknown op" in str(d.get("detail", "")) for d in tried.get("dropped") or []):
        pytest.skip("the contract engine predates take rotation (S-319)")
    app.dependency_overrides[get_contract_engine] = lambda: engine
    manifest = _manifest_with_takes()
    plan = push(api, fake_storage, db, manifest=manifest)
    from app.models.arranger import Bundle
    from app.services.arranger.desktop_catalog import catalog_from_manifest
    catalog = catalog_from_manifest(db.get(Bundle, uuid.UUID(plan["bundle_id"])).manifest)
    version = engine.version()
    root = api.post(f"/v1/arranger/projects/{plan['project_id']}/arrangements",
                    json={"doc": _doc(engine, catalog), "contract_version": version}).json()

    def ops(draft_id, batch):
        resp = api.post(f"/v1/arranger/drafts/{draft_id}/ops", json={"contract_version": version, "ops": batch})
        assert resp.status_code == 200, resp.text
        assert resp.json()["dropped"] == [], resp.json()["dropped"]
        return resp.json()["draft_id"]

    def sounding(contract):
        compiled = compile_render_plan(contract, {h: f"/blobs/{h}" for h in contract_blob_hashes(contract)}, "/tmp/live")
        paths = [i["path"] for s in compiled["steps"] if s["op"] == "mix" for i in s["spec"]["inputs"] if i["gain"] > 0]
        out = set()
        for t in ("t_take_a", "t_take_b"):
            ref = contract["stem_refs"].get(t)
            if ref and any(ref["content_hash"] in p or t in p for p in paths):
                out.add(t)
        return out

    before = db.get(Draft, uuid.UUID(root["draft_id"]))
    assert sounding(before.contract) == {"t_take_a"}  # unit 0 in the scene's first instance; never both

    picked = ops(root["draft_id"], [{"op": "set_instance_alt_pick", "instanceId": "i1", "groupId": "g_lead",
                                     "order": 1}])
    draft = db.get(Draft, uuid.UUID(picked))
    assert draft.doc["instances"]["i1"]["altPicks"] == {"g_lead": 1}
    assert sounding(draft.contract) == {"t_take_b"}
    sv.validate_doc_input(copy.deepcopy(draft.doc))  # the engine's doc round-trips the gateway's guard

    cleared = ops(picked, [{"op": "set_instance_alt_pick", "instanceId": "i1", "groupId": "g_lead", "order": None}])
    final = db.get(Draft, uuid.UUID(cleared))
    assert "altPicks" not in final.doc["instances"]["i1"]
    assert sounding(final.contract) == {"t_take_a"}
