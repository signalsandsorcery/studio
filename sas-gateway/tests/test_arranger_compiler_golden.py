"""Compiler golden regression (S-056): contracts WITHOUT `source_offset_beats`
compile byte-identically to the plans the pre-S-056 compiler produced.

The goldens (tests/fixtures/compiler_golden/*.json) pin input AND output:
the loop-cycle and rhythm-cycle brain fixtures, the flat generator, and a
hand-built kitchen sink that walks every legacy lowering branch — plus
run-edges, the J14 sidecar rules, pinned when they landed. Comparison is
on the serialised plan, key order included — the worker writes each mix spec
with json.dump, so key order is part of the bytes it hands sas-audio-tool.
"""
import copy
import json
from pathlib import Path

import pytest

from app.worker.compiler import compile_render_plan

GOLDEN = Path(__file__).resolve().parent / "fixtures" / "compiler_golden"
NAMES = sorted(p.stem for p in GOLDEN.glob("*.json"))
# Pinned by the pre-S-056 compiler: no source_offset_beats, no sidecars.
LEGACY = ["flat-seed0", "flat-seed7", "kitchen-sink", "loop-cycle", "rhythm-cycle"]


def _load(name):
    return json.loads((GOLDEN / f"{name}.json").read_text())


def test_goldens_are_present():
    # run-edges.json pins the J14 sidecar rules (generated when they landed).
    assert NAMES == sorted(LEGACY + ["run-edges"])


@pytest.mark.parametrize("name", NAMES)
def test_offset_free_contract_compiles_byte_identically(name):
    doc = _load(name)
    plan = compile_render_plan(copy.deepcopy(doc["contract"]), doc["blob_paths"], doc["work_dir"])
    assert json.dumps(plan) == json.dumps(doc["plan"])


@pytest.mark.parametrize("name", LEGACY)
def test_explicit_null_offset_is_absent(name):
    """JSON null is the same as leaving the field out."""
    doc = _load(name)
    contract = copy.deepcopy(doc["contract"])
    for block in contract["blocks"]:
        if block["kind"] == "section":
            for lane in block["lanes"]:
                lane["source_offset_beats"] = None
    plan = compile_render_plan(contract, doc["blob_paths"], doc["work_dir"])
    assert json.dumps(plan) == json.dumps(doc["plan"])
