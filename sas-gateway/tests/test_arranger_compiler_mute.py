"""S-170 (D-071, contract 0.8.0): the desktop's track mute / solo reach the
cloud render as contract.mix.stem_muted — gain 0 on EVERY input of each named
stem (section lanes and their J14 tails, blend lanes, treatments, asset
placements), exactly as the desktop silences them live. The plan is otherwise
untouched (same steps, paths, offsets, envelopes), and a contract without the
field compiles byte-identically (tests/fixtures/compiler_golden)."""
import copy
import json
from pathlib import Path

import pytest

from app.worker.compiler import compile_render_plan

GOLDEN = Path(__file__).resolve().parent / "fixtures" / "compiler_golden"
NAMES = sorted(p.stem for p in GOLDEN.glob("*.json"))


def _compile(golden, muted=None):
    contract = copy.deepcopy(golden["contract"])
    if muted is not None:
        contract.setdefault("mix", {})["stem_muted"] = muted
    return compile_render_plan(contract, golden["blob_paths"], golden["work_dir"])


def _inputs(plan):
    return [i for s in plan["steps"] if s["op"] == "mix" for i in s["spec"]["inputs"]]


@pytest.mark.parametrize("name", NAMES)
def test_muting_a_stem_zeroes_exactly_its_inputs(name):
    golden = json.loads((GOLDEN / f"{name}.json").read_text())
    plain = _compile(golden)
    assert plain == golden["plan"]  # the fixture is current
    base = _inputs(plain)
    zeroed_by = [[] for _ in base]
    for ref in sorted(golden["contract"]["stem_refs"]):
        muted = _compile(golden, [ref])
        # Only mix-input gains may move: every other step is identical.
        assert [s for s in muted["steps"] if s["op"] != "mix"] == [s for s in plain["steps"] if s["op"] != "mix"]
        got = _inputs(muted)
        assert len(got) == len(base)
        for k, (a, b) in enumerate(zip(base, got)):
            assert {**a, "gain": None} == {**b, "gain": None}, (ref, k)
            if a["gain"] != b["gain"]:
                assert b["gain"] == 0.0, (ref, k, b["gain"])
                zeroed_by[k].append(ref)
    assert all(len(refs) <= 1 for refs in zeroed_by), "an input belongs to one stem"
    audible = [k for k, a in enumerate(base) if a["gain"] > 0]
    # AI seam beds (generated_refs) belong to no stem; a stem's J14 cold/tail
    # sidecars DO — they go silent with it.
    bed = {golden["blob_paths"][g["content_hash"]]
           for g in (golden["contract"].get("generated_refs") or {}).values()
           if g.get("content_hash") in golden["blob_paths"]}
    for k in audible:
        if base[k]["path"] in bed:
            assert zeroed_by[k] == [], "a generated bed is no stem"
        else:
            assert len(zeroed_by[k]) == 1, (k, base[k]["path"])


@pytest.mark.parametrize("name", NAMES)
def test_muting_everything_renders_silence_not_an_error(name):
    golden = json.loads((GOLDEN / f"{name}.json").read_text())
    plan = _compile(golden, sorted(golden["contract"]["stem_refs"]))
    stems = {golden["blob_paths"][r["content_hash"]] for r in golden["contract"]["stem_refs"].values()
             if r["content_hash"] in golden["blob_paths"]}
    for inp in _inputs(plan):
        if inp["path"] in stems or inp["path"].startswith(golden["work_dir"]):
            assert inp["gain"] == 0.0, inp["path"]
    assert plan["steps"][-2]["op"] == "normalize"  # sas-audio-tool: silent input → no gain


def test_unknown_or_empty_mutes_change_nothing():
    golden = json.loads((GOLDEN / "kitchen-sink.json").read_text())
    assert _compile(golden, []) == golden["plan"]
    assert _compile(golden, ["no_such_stem"]) == golden["plan"]
