"""Regenerate the render-compiler goldens that pin planGeometry's frames
(contract src/arrangement/__tests__/geometry.test.ts, 'compiler' convention).

For each case, the fixture contract is re-tempo'd, compiled by sas-gateway's
compile_render_plan (pure: no I/O), and every mix input is written out per
block: which stem it reads, from which beat, for how long, where it lands
(block-local frame), its gain and envelope. Work-file names classify the
input: lane pass, bar-loop repeat, blend body, stutter-roll slice, or another
treatment (the lane-read test skips those).

Treatments (S-063): every contract treatment that makes its own audio (not a
bar loop) is also written out under "treatments" — the tool steps it runs
(paths as job-local names: 'stem' = its stem, 'out' = <tag>.wav, 'x' =
<tag>_x.wav) and the mix inputs it adds (source name, block-local offset,
gain, envelope) — which the contract's render jobs must reproduce exactly.

Usage (any python ≥ 3.10; the compiler only needs the stdlib):
    python3 compile_goldens.py [path/to/compiler.py]            # the cycle fixtures
    python3 compile_goldens.py --literal [path/to/compiler.py]  # fixtures/literal/*/compiler.json
    ... --only=NAME[,NAME…]   regenerate only these goldens (e.g. kitchen-sink.113bpm-48000, literal/treatments)
    ... --check               write nothing; list the goldens the current compiler would change

Regenerate only the goldens a compiler change is MEANT to move, and say why.
"""
import importlib.util
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
FIXTURES = os.path.dirname(HERE)
DEFAULT_COMPILER = os.path.normpath(
    os.path.join(FIXTURES, "..", "..", "..", "..", "sas-gateway", "app", "worker", "compiler.py")
)

# Literal-lowering fixtures (fixtures/literal/<name>/contract.json, made by
# the contract tests): they use source_offset_beats, SectionLane.gain_db and
# StemRef.time_signature, so they need a compiler with S-056 (2026-09-29) —
# an older one silently ignores those fields. Written next to each contract as
# compiler.json, at the contract's own tempo.
LITERAL = ["paint", "guest-run", "copies", "resize", "mixed-meters", "missing-scene",
           "long-113-one", "long-113-many", "treatments", "edges", "entry-passes", "one-pass", "span", "exit-only", "phase-segments", "wave-edits",
           "scene-gains",
           # S-373: beat-resolution regions (lanes with enter / exit insets) — needs a compiler with S-373 inset support.
           "beats", "beats-6-8",
           # S-381: per-clip fades and gain (faded / gain edges inside the audio: butt-joined lanes, phase carried on).
           "clip-fades", "clip-gains",
           # S-385: pickup bars (a block before the first section's, lanes carried on into it).
           "pickup"]

# (fixture, bpm, sample_rate): the fixture's own tempo plus a tempo whose
# frames per quarter note is NOT an integer, so every rounding is exercised.
CASES = [
    ("loop-cycle", 120, 48000),
    ("loop-cycle", 93, 44100),
    ("rhythm-cycle", 120, 48000),
    ("rhythm-cycle", 113, 48000),
    # A snapshot of sas-gateway's kitchen-sink golden input (every treatment
    # type, stem gains + pans, 6/8 and 7/8 blocks, a riser on a blend).
    ("kitchen-sink", 127, 44100),
    ("kitchen-sink", 113, 48000),
    # S-078 (D-045): offset-free lane fades that run across loop passes (the J13
    # clamp is gone), incl. a 3/4 one, and a blend's stutter roll on a 1-bar
    # stem whose slice wraps to the loop's start (it used to read past the end).
    ("s078-edges", 120, 48000),
    ("s078-edges", 113, 44100),
]

# The compiler's treatment types that render their own audio (bar loops are lane reads).
JOB_TYPES = {"fill_roll8", "fill_roll16", "fill_accel", "stutter", "reverse_bar", "gap",
             "hp_sweep", "lp_sweep", "tape_stop", "crash_wash", "impact_hit",
             "asset_hit", "asset_shot", "asset_riser"}
ASSET_TYPES = {"asset_hit", "asset_shot", "asset_riser"}


def treatment_reads(contract, plan):
    """Per treatment: the steps whose outputs carry its work-file tag and the
    mix inputs that play them, with paths as job-local names."""
    steps = [s for s in plan["steps"] if s["op"] not in ("mix", "normalize", "limit")]
    mixes = {os.path.basename(s["output"])[:-4]: s["spec"] for s in plan["steps"] if s["op"] == "mix"}
    out = []
    for block in contract["blocks"]:
        for t in block.get("treatments") or []:
            if t["type"] not in JOB_TYPES or (block["kind"] == "blend" and t["type"] not in ASSET_TYPES):
                continue
            if t["stem_ref"] not in contract["stem_refs"]:
                continue
            tag = f"/work/{block['block_id']}_{t['stem_ref']}_t{int(t['bar'])}_{t['type']}"

            def name(path):
                if path.startswith("/blobs/"):
                    return "stem"
                if path == f"{tag}.wav":
                    return "out"
                assert path.startswith(f"{tag}_") and path.endswith(".wav"), path
                return path[len(tag) + 1:-4]

            mine = lambda path: path == f"{tag}.wav" or path.startswith(f"{tag}_")
            own_steps = []
            for s in steps:
                if not mine(s.get("output", "")):
                    continue
                step = dict(s)
                if "input" in step:
                    step["input"] = name(step["input"])
                if "inputs" in step:
                    step["inputs"] = [name(p) for p in step["inputs"]]
                step["output"] = name(step["output"])
                own_steps.append(step)
            inputs = []
            for inp in mixes[block["block_id"]]["inputs"]:
                if not mine(inp["path"]):
                    continue
                entry = {"source": name(inp["path"]), "offset_frames": inp["offset_frames"], "gain": inp["gain"]}
                if "envelope" in inp:
                    entry["envelope"] = inp["envelope"]
                inputs.append(entry)
            out.append({"block_id": block["block_id"], "stem_ref": t["stem_ref"], "bar": int(t["bar"]),
                        "type": t["type"], "steps": own_steps, "inputs": inputs})
    return out


def load_compiler(path):
    spec = importlib.util.spec_from_file_location("sas_compiler", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def classify(path):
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


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    compiler_path = args[0] if args else DEFAULT_COMPILER
    compiler = load_compiler(compiler_path)
    if "--literal" in sys.argv:
        jobs = [(f"literal/{name}", None, None, os.path.join(FIXTURES, "literal", name, "compiler.json"))
                for name in LITERAL]
    else:
        jobs = [(fixture, bpm, sr, os.path.join(HERE, f"{fixture}.{bpm}bpm-{sr}.compiler.json"))
                for fixture, bpm, sr in CASES]
    only = next((a.split("=", 1)[1].split(",") for a in sys.argv if a.startswith("--only=")), None)
    check = "--check" in sys.argv
    for fixture, bpm, sample_rate, out_path in jobs:
        golden_name = os.path.relpath(out_path, FIXTURES)[:-len(".compiler.json")].replace("geometry/", "")
        golden_name = golden_name[:-len("/compiler")] if golden_name.endswith("/compiler") else golden_name
        if only is not None and golden_name not in only:
            continue
        with open(os.path.join(FIXTURES, fixture, "contract.json")) as f:
            contract = json.load(f)
        if bpm is not None:
            contract["project_bpm"] = bpm
            contract["sample_rate"] = sample_rate
        bpm = contract["project_bpm"]
        sample_rate = contract["sample_rate"]
        blob_paths = {
            ref["content_hash"]: f"/blobs/{key}.wav" for key, ref in contract["stem_refs"].items()
        }
        plan = compiler.compile_render_plan(contract, blob_paths, "/work")
        trims = {s["output"]: s for s in plan["steps"] if s["op"] == "trim-range"}
        blocks = []
        cursor = 0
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
                    # Produced by a treatment op (wash, sweep, tape stop…): render-only.
                    entry = {"kind": "treatment", "stem_ref": None,
                             "start_beat": None, "duration_beats": None}
                else:
                    trim = trims[path]
                    entry = {"kind": classify(path), "stem_ref": trim["input"][len("/blobs/"):-4],
                             "start_beat": trim["start_beat"], "duration_beats": trim["duration_beats"]}
                entry["offset_frames"] = inp["offset_frames"]
                entry["gain"] = inp["gain"]
                if "envelope" in inp:
                    entry["envelope"] = inp["envelope"]
                inputs.append(entry)
            block_id = os.path.basename(step["output"])[:-4]
            if block_id in plan.get("silent_blocks", []):
                # A lane-less block renders from one gain-0 carrier: not a read.
                inputs = []
            blocks.append({
                "block_id": block_id,
                "start_frame": cursor,
                "length_frames": spec["length_frames"],
                "inputs": inputs,
            })
            cursor += spec["length_frames"]
        out = {
            "fixture": fixture,
            "bpm": bpm,
            "sample_rate": sample_rate,
            "total_frames": plan["total_frames"],
            "blocks": blocks,
            "treatments": treatment_reads(contract, plan),
        }
        name = os.path.relpath(out_path, FIXTURES)
        if check:
            try:
                with open(out_path) as f:
                    same = json.load(f) == out
            except FileNotFoundError:
                same = False
            print(f"{'unchanged' if same else 'WOULD CHANGE'}: {name}")
            continue
        with open(out_path, "w") as f:
            json.dump(out, f, indent=2)
            f.write("\n")
        print(f"wrote {name}: {len(blocks)} blocks, {sum(len(b['inputs']) for b in blocks)} inputs, "
              f"{len(out['treatments'])} treatments")


if __name__ == "__main__":
    main()
