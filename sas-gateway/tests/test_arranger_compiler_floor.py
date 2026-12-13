"""Compiler floor: a block with no mix inputs compiles to deterministic
silence, never to an empty spec (brostep 2026-08-28: lane-less hybrid blend
+ refused bed → step[42] mix SPEC_ERROR "inputs must be a non-empty array"
→ the whole draft failed)."""
import copy

from app.services.arranger.contract import GENERATOR_VERSION, validate_manifest
from app.services.arranger.flat_generator import build_flat_contract
from app.worker.compiler import compile_render_plan
from tests.arranger_fixtures import make_manifest

WORK = "/tmp/work"


def contract_and_blobs():
    manifest = make_manifest()
    validate_manifest(manifest)
    contract = build_flat_contract(manifest, "cd" * 32, 0, GENERATOR_VERSION)
    blob_paths = {
        ref["content_hash"]: f"/blobs/{ref['content_hash']}"
        for ref in contract["stem_refs"].values()
    }
    return contract, blob_paths


def blend_of(contract):
    return next(b for b in contract["blocks"] if b["kind"] == "blend")


def test_normal_contract_reports_no_silent_blocks():
    contract, blobs = contract_and_blobs()
    plan = compile_render_plan(contract, blobs, WORK)
    assert plan["silent_blocks"] == []
    assert all(len(s["spec"]["inputs"]) > 0 for s in plan["steps"] if s["op"] == "mix")


def test_lane_less_blend_without_bed_becomes_silence_not_an_empty_spec():
    contract, blobs = contract_and_blobs()
    blend = blend_of(contract)
    blend["lanes"] = []
    blend.pop("bed", None)
    blend["bed_request"] = {"prompt": "x", "seed": 1, "fade_ms": 12}  # requested, never fulfilled
    plan = compile_render_plan(contract, blobs, WORK)
    assert plan["silent_blocks"] == [blend["block_id"]]
    mix = next(s for s in plan["steps"] if s["op"] == "mix" and s["output"].endswith(f"/{blend['block_id']}.wav"))
    assert len(mix["spec"]["inputs"]) == 1
    carrier = mix["spec"]["inputs"][0]
    assert carrier["gain"] == 0.0 and carrier["offset_frames"] == 0
    assert carrier["path"] in blobs.values()
    # block length is untouched — the seam still takes its bars in the timeline
    qpb, frames_per_qn = 4.0, 48000 * 60.0 / 120.0
    assert mix["spec"]["length_frames"] == int(blend["length_bars"] * qpb * frames_per_qn)


def test_silent_carrier_is_deterministic_across_stem_ref_ordering():
    contract, blobs = contract_and_blobs()
    blend_of(contract)["lanes"] = []
    a = compile_render_plan(contract, blobs, WORK)
    shuffled = copy.deepcopy(contract)
    shuffled["stem_refs"] = dict(reversed(list(contract["stem_refs"].items())))
    b = compile_render_plan(shuffled, blobs, WORK)
    carrier = lambda plan: next(  # noqa: E731
        s for s in plan["steps"] if s["op"] == "mix" and len(s["spec"]["inputs"]) == 1
        and s["spec"]["inputs"][0]["gain"] == 0.0)["spec"]["inputs"][0]["path"]
    assert carrier(a) == carrier(b)
