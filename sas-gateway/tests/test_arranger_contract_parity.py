"""The render compiler against the contract package's geometry goldens.

sas-arranger/packages/contract/fixtures/{geometry,literal}/*compiler.json pin
what this compiler makes of each fixture contract — every mix input's read,
landing frame, gain and envelope — and the package asserts that planGeometry
(frames: 'compiler') reproduces them (S-053). This is the consuming side: the
compiler as it stands must still produce exactly those goldens, so the cloud
render and the desktop's geometry can't drift apart unnoticed.

The summary below mirrors fixtures/geometry/compile_goldens.py (read-only:
nothing is written into the package).
"""
import json
import os
import re
from pathlib import Path

import pytest

from app.worker.compiler import compile_render_plan

FIXTURES = Path(__file__).resolve().parents[2] / "sas-arranger" / "packages" / "contract" / "fixtures"
_CASE = re.compile(r"^(?P<fixture>.+)\.(?P<bpm>\d+)bpm-(?P<rate>\d+)\.compiler\.json$")


def _discover():
    """Every golden the package pins — so a new one (e.g. S-078's s078-edges)
    is checked here the moment the arranger commits it."""
    if not FIXTURES.exists():
        return [], []
    literal = sorted(p.parent.name for p in (FIXTURES / "literal").glob("*/compiler.json"))
    cases = sorted(
        (m["fixture"], int(m["bpm"]), int(m["rate"]))
        for m in (_CASE.match(p.name) for p in (FIXTURES / "geometry").glob("*.compiler.json"))
        if m
    )
    return literal, cases


LITERAL, CASES = _discover()

pytestmark = pytest.mark.skipif(not FIXTURES.exists(), reason="sas-arranger fixtures not checked out")


def _classify(path):
    name = os.path.basename(path)
    if name.endswith("_fillsrc.wav"):
        return "fill"
    if re.search(r"_(hold|in|out)\.wav$", name):
        return "blend"
    if re.search(r"_t\d+_loop_w\d+\.wav$", name):
        return "loop"
    if re.search(r"_t\d+_", name):
        return "treatment"
    return "lane"


def _summary(contract):
    blob_paths = {ref["content_hash"]: f"/blobs/{key}.wav" for key, ref in contract["stem_refs"].items()}
    plan = compile_render_plan(contract, blob_paths, "/work")
    trims = {s["output"]: s for s in plan["steps"] if s["op"] == "trim-range"}
    blocks, cursor = [], 0
    for step in plan["steps"]:
        if step["op"] != "mix":
            continue
        spec = step["spec"]
        inputs = []
        for inp in spec["inputs"]:
            path = inp["path"]
            if path.startswith("/blobs/"):
                entry = {"kind": "lane", "stem_ref": path[len("/blobs/"):-4],
                         "start_beat": 0.0, "duration_beats": None}
            elif path not in trims:
                entry = {"kind": "treatment", "stem_ref": None, "start_beat": None,
                         "duration_beats": None}
            else:
                trim = trims[path]
                entry = {"kind": _classify(path), "stem_ref": trim["input"][len("/blobs/"):-4],
                         "start_beat": trim["start_beat"], "duration_beats": trim["duration_beats"]}
            entry["offset_frames"] = inp["offset_frames"]
            entry["gain"] = inp["gain"]
            if "envelope" in inp:
                entry["envelope"] = inp["envelope"]
            inputs.append(entry)
        block_id = os.path.basename(step["output"])[:-4]
        if block_id in plan.get("silent_blocks", []):
            inputs = []
        blocks.append({"block_id": block_id, "start_frame": cursor,
                       "length_frames": spec["length_frames"], "inputs": inputs})
        cursor += spec["length_frames"]
    return plan["total_frames"], blocks


def test_the_package_pins_the_expected_goldens():
    """Discovery sanity: the known cases are all there (a rename upstream
    must not silently empty this suite)."""
    assert {"paint", "guest-run", "treatments"} <= set(LITERAL)
    assert {("loop-cycle", 120, 48000), ("rhythm-cycle", 113, 48000),
            ("kitchen-sink", 127, 44100), ("s078-edges", 120, 48000),
            ("s078-edges", 113, 44100)} <= set(CASES)


@pytest.mark.parametrize("name", LITERAL)
def test_literal_fixture_compiles_to_its_golden(name):
    golden = json.loads((FIXTURES / "literal" / name / "compiler.json").read_text())
    contract = json.loads((FIXTURES / "literal" / name / "contract.json").read_text())
    total, blocks = _summary(contract)
    assert total == golden["total_frames"]
    assert blocks == golden["blocks"]


@pytest.mark.parametrize("fixture, bpm, rate", CASES)
def test_cycle_fixture_compiles_to_its_golden(fixture, bpm, rate):
    golden = json.loads((FIXTURES / "geometry" / f"{fixture}.{bpm}bpm-{rate}.compiler.json").read_text())
    contract = json.loads((FIXTURES / fixture / "contract.json").read_text())
    contract["project_bpm"], contract["sample_rate"] = bpm, rate
    total, blocks = _summary(contract)
    assert total == golden["total_frames"]
    assert blocks == golden["blocks"]
