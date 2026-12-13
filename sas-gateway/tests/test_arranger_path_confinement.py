"""S-172 (P1): user-controlled ids must never steer where the render worker
writes. Ids are validated at the edge (manifest + sync: see
test_arranger_id_charset.py); BEHIND that, two independent guards:

- the compiler names work files only from ids that are filesystem-safe
  ([A-Za-z0-9_.:-], ≤ 100, no '..') and hashes anything else, so real ids
  keep their names (goldens byte-identical) and a crafted one can't escape;
- render.execute_plan refuses a whole plan (before running ANY step) when a
  step's output or work file resolves outside its work dir, or an input is
  neither a declared blob nor a work file.
"""
import copy
import json
import os
from pathlib import Path
from unittest.mock import patch

import pytest

from app.worker import compiler, render
from app.worker.compiler import compile_render_plan

GOLDEN = Path(__file__).resolve().parent / "fixtures" / "compiler_golden"
NAMES = sorted(p.stem for p in GOLDEN.glob("*.json"))
EVIL = "x/../../../../../tmp/sas-escape"


def _paths(plan):
    """(kind, path) for every file a plan reads or writes."""
    for step in plan["steps"]:
        if "output" in step:
            yield "output", step["output"]
        if "input" in step:
            yield "input", step["input"]
        for p in step.get("inputs") or []:
            yield "input", p
        for inp in (step.get("spec") or {}).get("inputs") or []:
            yield "input", inp["path"]


def _under(path, root):
    real, base = os.path.realpath(path), os.path.realpath(root)
    return os.path.commonpath([real, base]) == base and real != base


@pytest.mark.parametrize("value, safe", [
    ("t_kick_a", True), ("s_sc_a_0", True), ("arr-1:i1", True), ("blk_01", True),
    ("3f2b8c1e-0d4a-4c8e-9b1a-7e6f5d4c3b2a", True), ("a.b", True),
    ("..", False), ("a..b", False), ("a/b", False), ("/abs", False), ("", False),
    ("x y", False), ("ü", False), ("a\\b", False), ("a" * 101, False),
])
def test_fs_names(value, safe):
    name = compiler.fs_name(value)
    assert (name == value) is safe
    assert "/" not in name and ".." not in name and 0 < len(name) <= 100


def test_unsafe_names_hash_apart():
    assert compiler.fs_name("a/b") != compiler.fs_name("a/c")
    assert compiler.fs_name("a/b") == compiler.fs_name("a/b")


@pytest.mark.parametrize("name", NAMES)
def test_crafted_ids_cannot_steer_work_files(name, tmp_path):
    """A contract that bypassed validation: every stem ref and block id
    replaced by a traversal string. Every file the plan writes stays in the
    work dir, and the plan passes the worker's confinement check."""
    golden = json.loads((GOLDEN / f"{name}.json").read_text())
    text = json.dumps(golden["contract"])
    refs = sorted(golden["contract"]["stem_refs"], key=len, reverse=True)
    for n, ref in enumerate(refs):
        text = text.replace(json.dumps(ref), json.dumps(f"{EVIL}/r{n}"))
    for n, block in enumerate(golden["contract"]["blocks"]):
        text = text.replace(json.dumps(block["block_id"]), json.dumps(f"{EVIL}/b{n}"))
    contract = json.loads(text)
    work = tmp_path / "work"
    work.mkdir()  # the worker creates it before execute_plan
    plan = compile_render_plan(contract, golden["blob_paths"], str(work))
    blobs = set(golden["blob_paths"].values())
    for kind, path in _paths(plan):
        if kind == "output" or path not in blobs:
            assert _under(path, work), (kind, path)
    with patch.object(render, "_run", return_value=""):
        render.execute_plan(plan, str(work), blob_paths=golden["blob_paths"])


@pytest.mark.parametrize("name", NAMES)
def test_every_golden_plan_passes_confinement(name, tmp_path):
    golden = json.loads((GOLDEN / f"{name}.json").read_text())
    plan = compile_render_plan(copy.deepcopy(golden["contract"]), golden["blob_paths"], str(tmp_path))
    calls = []
    with patch.object(render, "_run", side_effect=lambda cmd, label: calls.append(label) or ""):
        render.execute_plan(plan, str(tmp_path), blob_paths=golden["blob_paths"])
    assert len(calls) == len(plan["steps"])


def _refused(plan, work, blob_paths=None):
    calls = []
    with patch.object(render, "_run", side_effect=lambda cmd, label: calls.append(label) or ""):
        with pytest.raises(render.RenderError) as err:
            render.execute_plan(plan, str(work), blob_paths=blob_paths)
    assert calls == [], "nothing runs once any step escapes"
    assert err.value.retryable is False
    return str(err.value)


def _trim(src, out):
    return {"op": "trim-range", "input": src, "output": out, "bpm": 120,
            "start_beat": 0.0, "duration_beats": 4.0}


def test_an_escaping_output_refuses_the_whole_plan(tmp_path):
    work = tmp_path / "w"
    blob = str(tmp_path / "blobs" / ("a" * 64))
    ok = _trim(blob, f"{work}/fine.wav")
    for bad in (f"{work}/../evil.wav", "/tmp/sas-evil.wav", f"{work}/x/../../evil.wav", "evil.wav"):
        assert "outside" in _refused({"steps": [ok, _trim(blob, bad)]}, work, {"a" * 64: blob})


def test_an_undeclared_input_is_refused(tmp_path):
    work = tmp_path / "w"
    assert "input" in _refused({"steps": [_trim("/etc/passwd", f"{work}/x.wav")]}, work, {})
    mix = {"op": "mix", "output": f"{work}/m.wav",
           "spec": {"sample_rate": 48000, "length_frames": 10,
                    "inputs": [{"path": f"{work}/../../secret.wav", "offset_frames": 0, "gain": 1.0}]}}
    assert "input" in _refused({"steps": [mix]}, work, {})
    concat = {"op": "concat", "inputs": [f"{work}/a.wav", "/tmp/b.wav"], "output": f"{work}/c.wav"}
    assert "input" in _refused({"steps": [concat]}, work, {})


def test_a_symlink_out_of_the_work_dir_is_refused(tmp_path):
    work = tmp_path / "w"
    work.mkdir()
    (tmp_path / "outside").mkdir()
    os.symlink(tmp_path / "outside", work / "link")
    assert "outside" in _refused({"steps": [_trim(f"{work}/a.wav", f"{work}/link/x.wav")]}, work)
