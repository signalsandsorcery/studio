"""Mix-asset lowering (brain-0.11.0): asset_hit/asset_shot start-anchored
trims, asset_riser end-anchored on blends (resolving at the arrival
downbeat), gain_db staging, never-carve semantics, manifest validation of
asset_kind tagging, and plan determinism."""
import copy
import json

import pytest

from app.services.arranger.contract import GENERATOR_VERSION, validate_manifest
from app.services.arranger.flat_generator import build_flat_contract
from app.worker.compiler import _carved_bars, compile_render_plan, js_round
from tests.arranger_fixtures import fake_sha, make_manifest

WORK = "/tmp/work"
SR = 48000
BPM = 120.0
FRAMES_PER_QN = SR * 60.0 / BPM  # 24000
RAMP = js_round(0.005 * SR)  # 240


def _flat_contract():
    manifest = make_manifest()
    validate_manifest(manifest)
    return build_flat_contract(manifest, "cd" * 32, 0, GENERATOR_VERSION)


def _with_assets(contract):
    """Attach a hit + riser asset stem ref (8-bar scene freezes)."""
    contract = copy.deepcopy(contract)
    hit_sha = fake_sha("asset/hit")
    riser_sha = fake_sha("asset/riser")
    contract["stem_refs"]["s_sc_a_90"] = {
        "content_hash": hit_sha, "scene_id": "sc_a", "track_id": "t_hit",
        "role": "fx", "family": None, "name": "hit1", "bars": 8,
        "asset_kind": "hit",
    }
    contract["stem_refs"]["s_sc_a_91"] = {
        "content_hash": riser_sha, "scene_id": "sc_a", "track_id": "t_riser",
        "role": "fx", "family": None, "name": "riser1", "bars": 8,
        "asset_kind": "riser",
    }
    contract["mix"]["stem_gain_db"]["s_sc_a_90"] = 0
    contract["mix"]["stem_gain_db"]["s_sc_a_91"] = 0
    return contract, hit_sha, riser_sha


def _plan(contract):
    blob_paths = {
        ref["content_hash"]: f"/blobs/{ref['content_hash']}"
        for ref in contract["stem_refs"].values()
    }
    return compile_render_plan(contract, blob_paths, WORK)


def _mix_inputs(plan, block_id):
    for step in plan["steps"]:
        if step["op"] == "mix" and step["output"].endswith(f"{block_id}.wav"):
            return step["spec"]["inputs"]
    raise AssertionError(f"no mix for {block_id}")


def test_asset_types_never_carve():
    block = {
        "treatments": [
            {"stem_ref": "r", "bar": 1, "type": "asset_hit", "params": {}},
            {"stem_ref": "r", "bar": 4, "type": "asset_riser", "params": {}},
            {"stem_ref": "r2", "bar": 2, "type": "asset_shot", "params": {}},
            # Defensive whitelist: an UNKNOWN future type must not carve either.
            {"stem_ref": "r2", "bar": 3, "type": "future_thing", "params": {}},
            {"stem_ref": "r3", "bar": 5, "type": "gap", "params": {}},
        ]
    }
    carved = _carved_bars(block)
    assert "r" not in carved
    assert "r2" not in carved
    assert carved["r3"] == {5}


def test_asset_hit_is_start_anchored_with_gain_db():
    contract, hit_sha, _ = _with_assets(_flat_contract())
    section = next(b for b in contract["blocks"] if b["kind"] == "section")
    section["treatments"] = [
        {"stem_ref": "s_sc_a_90", "bar": 1, "type": "asset_hit",
         "params": {"hit_beats": 8, "gain_db": -6}},
    ]
    plan = _plan(contract)
    trim = next(
        s for s in plan["steps"]
        if s["op"] == "trim-range" and s["input"] == f"/blobs/{hit_sha}"
    )
    # Hit audio lives at the stem's HEAD.
    assert trim["start_beat"] == 0.0
    assert trim["duration_beats"] == 8.0
    inp = next(
        i for i in _mix_inputs(plan, section["block_id"]) if i["path"] == trim["output"]
    )
    assert inp["offset_frames"] == 0  # bar 1 downbeat
    assert inp["gain"] == pytest.approx(10 ** (-6 / 20), abs=1e-4)
    # Tail-only de-click: the transient attack is NEVER softened.
    env = inp["envelope"]
    assert env[0]["gain"] == 1.0
    assert env[-1]["gain"] == 0.0
    assert env[-1]["frame"] == js_round(8 * FRAMES_PER_QN)


def test_asset_riser_end_anchors_on_the_blend():
    contract, _, riser_sha = _with_assets(_flat_contract())
    blend = next(b for b in contract["blocks"] if b["kind"] == "blend")
    blend_qn = blend["length_bars"] * 4.0
    blend["treatments"] = [
        {"stem_ref": "s_sc_a_91", "bar": blend["length_bars"],
         "type": "asset_riser", "params": {"beats": 8}},
    ]
    plan = _plan(contract)
    trim = next(
        s for s in plan["steps"]
        if s["op"] == "trim-range" and s["input"] == f"/blobs/{riser_sha}"
    )
    # Riser audio lives at the stem's TAIL (8-bar stem = 32 qn).
    assert trim["start_beat"] == 32.0 - 8.0
    assert trim["duration_beats"] == 8.0
    inp = next(
        i for i in _mix_inputs(plan, blend["block_id"]) if i["path"] == trim["output"]
    )
    length_frames = js_round(blend_qn * FRAMES_PER_QN)
    # Ends EXACTLY at the blend's end = the arrival downbeat.
    assert inp["offset_frames"] == length_frames - js_round(8 * FRAMES_PER_QN)
    env = inp["envelope"]
    # Head de-click, natural tail (never fade the resolve).
    assert env[0]["gain"] == 0.0
    assert env[1]["frame"] == inp["offset_frames"] + RAMP
    assert env[-1]["gain"] == 1.0
    assert env[-1]["frame"] == length_frames


def test_asset_riser_clamps_to_tight_blends():
    contract, _, riser_sha = _with_assets(_flat_contract())
    blend = next(b for b in contract["blocks"] if b["kind"] == "blend")
    blend["length_bars"] = 2  # tight reroll
    blend["treatments"] = [
        {"stem_ref": "s_sc_a_91", "bar": 2, "type": "asset_riser",
         "params": {"beats": 32}},
    ]
    plan = _plan(contract)
    trim = next(
        s for s in plan["steps"]
        if s["op"] == "trim-range" and s["input"] == f"/blobs/{riser_sha}"
    )
    # K clamps to the blend's 8 qn; head-truncating the riser cuts its
    # quiet onset — correct.
    assert trim["duration_beats"] == 8.0
    inp = next(
        i for i in _mix_inputs(plan, blend["block_id"]) if i["path"] == trim["output"]
    )
    assert inp["offset_frames"] == 0


def test_asset_plan_is_deterministic_and_plain_plans_stay_asset_free():
    contract, _, _ = _with_assets(_flat_contract())
    section = next(b for b in contract["blocks"] if b["kind"] == "section")
    section["treatments"] = [
        {"stem_ref": "s_sc_a_90", "bar": 1, "type": "asset_hit", "params": {}},
    ]
    assert json.dumps(_plan(contract), sort_keys=True) == json.dumps(
        _plan(copy.deepcopy(contract)), sort_keys=True
    )
    plain_plan = _plan(_flat_contract())
    assert "asset" not in json.dumps(plain_plan)


def test_validate_manifest_accepts_and_rejects_asset_tagging():
    manifest = make_manifest()
    stem = manifest["scenes"][0]["stems"][0]
    stem["asset_kind"] = "hit"
    stem["asset"] = {"sample_name": "impact-a.wav"}
    validate_manifest(manifest)  # tagged manifests are valid

    bad_kind = make_manifest()
    bad_kind["scenes"][0]["stems"][0]["asset_kind"] = "boom"
    with pytest.raises(Exception, match="asset_kind"):
        validate_manifest(bad_kind)

    bad_meta = make_manifest()
    bad_meta["scenes"][0]["stems"][0]["asset"] = "not-an-object"
    with pytest.raises(Exception, match="asset"):
        validate_manifest(bad_meta)
