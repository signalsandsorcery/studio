"""Regenerate the compiler golden plans (S-056).

Each golden pins an INPUT contract and the render plan the compiler produced
for it BEFORE `source_offset_beats` existed, so test_arranger_compiler_golden
proves contracts without the field still compile byte-identically. The
exception is run-edges.json (J14 sidecars), pinned when the rule landed. Inputs are
snapshotted here (not read from sas-arranger's fixtures) so a later brain
regen can't move the goal posts.

Only regenerate after an INTENTIONAL change to legacy (offset-free) geometry:

    cd sas-gateway && .venv/bin/python -m tests.fixtures.compiler_golden.generate [name …]

It re-plans each golden from the input contract PINNED in its file, so only a
compiler change moves a plan; name the goldens you mean to move. Add
`--rebuild-inputs` to re-read inputs from their sources (loop-cycle and
rhythm-cycle come from sas-arranger and drift with the brain).

Moved on purpose:
- 2026-09-29 (S-077, D-045): kitchen-sink — blk_02's held 1-bar hat (h1) in a
  2-bar blend with a gap fill now LOOPS its 6-beat body (4 + 2 beats) instead
  of trimming 6 beats from a 4-beat stem (2 beats of silence).
- 2026-09-29 (S-078, D-045): kitchen-sink — three fades that used to be
  clamped to their lane's first pass now run their full length across the
  loop wrap: blk_01 h1 (1-bar hat, 8-beat fade-in: 4 → 8 beats, now on both
  passes), blk_01 b2 (2-bar bass entering bar 4, 6-beat fade-in: 4 → 6 beats,
  onto the bar-5 piece), blk_04 l3 (3-bar lead in 7/8, 10-beat fade-in: 7 →
  10 beats). No stutter slice moved (k4's 12.0 was already inside its loop).
- 2026-09-30 (S-103 (c), D-045, mgmt): a FADED lane with a treatment inside
  its run now takes the run model — one continuous run fade, clipped per
  read, and every treatment in the run multiplied by it (treatments follow
  the run's fades). ENVELOPES ONLY: no step, offset, gain or path moved.
  kitchen-sink blk_01 (b2: 6-beat fade-in with stutter@6 / reverse_bar@9 /
  gap@11; p8: 2-in / 12-out with hp_sweep@5 / loop@9; h1: 8-in / 2-out with
  tape_stop@7 — 25 inputs); loop-cycle blk_06 (s_sc_groove_0: 4-beat
  fade-out with loop@3 — 3 inputs); rhythm-cycle blk_03 (s_sc_verse_0:
  4-beat fade-out with loop@3 — 4 inputs).
"""
import copy
import json
from pathlib import Path

from app.services.arranger.contract import GENERATOR_VERSION
from app.services.arranger.flat_generator import build_flat_contract
from app.worker.compiler import compile_render_plan, contract_blob_hashes
from tests.arranger_fixtures import fake_sha, make_manifest

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[3]
CONTRACT_FIXTURES = ROOT / "sas-arranger" / "packages" / "contract" / "fixtures"
WORK = "/tmp/golden-work"


def _blob_paths(contract):
    return {h: f"/blobs/{h}" for h in contract_blob_hashes(contract)}


def _ref(scene, track, bars, role="kicks"):
    return {
        "content_hash": fake_sha(f"{scene}/{track}"),
        "scene_id": scene,
        "track_id": track,
        "role": role,
        "family": "neutral",
        "bars": bars,
    }


def kitchen_sink():
    """Every legacy lowering branch in one contract: partial passes, exits,
    fades (incl. a fade longer than its edge segment — the clamp), carves,
    every treatment type, pan, odd meters, blends with fills, an AI bed."""
    stem_refs = {
        "k4": _ref("sc_a", "kick", 4),
        "b2": _ref("sc_a", "bass", 2, "bass"),
        "p8": _ref("sc_a", "pad", 8, "pads"),
        "h1": _ref("sc_a", "hat", 1, "hats"),
        "c6": _ref("sc_b", "chord", 6, "chords"),
        "l3": _ref("sc_b", "lead", 3, "lead"),
        "cy": _ref("sc_b", "cymbal", 4, "cymbals"),
        "ah": {**_ref("sc_fx", "hit", 2, "fx"), "asset_kind": "hit"},
        "ar": {**_ref("sc_fx", "riser", 4, "fx"), "asset_kind": "riser"},
    }
    blocks = [
        {
            "block_id": "blk_01", "kind": "section", "scene_id": "sc_a",
            "length_bars": 12, "time_signature": "4/4",
            "lanes": [
                {"stem_ref": "k4", "enter_bar": 1, "fade_in_beats": 0},
                {"stem_ref": "b2", "enter_bar": 4, "fade_in_beats": 6.0},
                {"stem_ref": "p8", "enter_bar": 3, "fade_in_beats": 2.0,
                 "exit_bar": 11, "fade_out_beats": 12.0},
                {"stem_ref": "h1", "enter_bar": 2, "fade_in_beats": 8.0,
                 "exit_bar": 9, "fade_out_beats": 2.0},
            ],
            "treatments": [
                {"stem_ref": "k4", "bar": 4, "type": "fill_roll8"},
                {"stem_ref": "k4", "bar": 8, "type": "fill_roll16"},
                {"stem_ref": "k4", "bar": 12, "type": "fill_accel"},
                {"stem_ref": "b2", "bar": 6, "type": "stutter", "params": {"repeats": 6}},
                {"stem_ref": "b2", "bar": 9, "type": "reverse_bar"},
                {"stem_ref": "b2", "bar": 11, "type": "gap", "params": {"beats": 1.5}},
                {"stem_ref": "p8", "bar": 5, "type": "hp_sweep",
                 "params": {"bars": 3, "start_hz": 40, "end_hz": 900}},
                {"stem_ref": "h1", "bar": 7, "type": "tape_stop", "params": {"beats": 1.0}},
                {"stem_ref": "p8", "bar": 9, "type": "loop",
                 "params": {"bars": 2, "window_bars": 1, "src_bar": 3}},
                {"stem_ref": "ah", "bar": 1, "type": "asset_hit", "params": {"gain_db": -3}},
                {"stem_ref": "ar", "bar": 12, "type": "asset_riser", "params": {"beats": 6}},
            ],
        },
        {
            "block_id": "blk_02", "kind": "blend", "from_scene": "sc_a", "to_scene": "sc_b",
            "length_bars": 2, "time_signature": "4/4",
            "lanes": [
                {"stem_ref": "k4", "direction": "hold", "fill": "stutter_roll"},
                {"stem_ref": "h1", "direction": "hold", "fill": "gap"},
                {"stem_ref": "p8", "direction": "out"},
                {"stem_ref": "c6", "direction": "in"},
            ],
            "treatments": [{"stem_ref": "ar", "bar": 2, "type": "asset_riser"}],
            "bed": {"ref": "g_bed"},
            "bed_request": {"context_bars": 2, "prompt": "x", "seed": 1, "fade_ms": 20,
                            "target_key": None},
        },
        {
            "block_id": "blk_03", "kind": "section", "scene_id": "sc_b",
            "length_bars": 9, "time_signature": "6/8",
            "lanes": [
                {"stem_ref": "c6", "enter_bar": 1, "fade_in_beats": 0},
                {"stem_ref": "l3", "enter_bar": 5, "fade_in_beats": 3.0,
                 "exit_bar": 9, "fade_out_beats": 1.5},
                {"stem_ref": "cy", "enter_bar": 2, "fade_in_beats": 0},
            ],
            "treatments": [
                {"stem_ref": "cy", "bar": 7, "type": "crash_wash"},
                {"stem_ref": "cy", "bar": 3, "type": "impact_hit", "params": {"taps": 2}},
                {"stem_ref": "c6", "bar": 4, "type": "lp_sweep", "params": {"bars": 4}},
                {"stem_ref": "ah", "bar": 9, "type": "asset_shot"},
            ],
        },
        {
            "block_id": "blk_04", "kind": "section", "scene_id": "sc_b",
            "length_bars": 5, "time_signature": "7/8",
            "lanes": [
                {"stem_ref": "l3", "enter_bar": 2, "fade_in_beats": 10.0},
                {"stem_ref": "c6", "enter_bar": 1, "fade_in_beats": 0, "exit_bar": 4,
                 "fade_out_beats": 20.0},
            ],
        },
        {  # a lane-less section: the silent-carrier path
            "block_id": "blk_05", "kind": "section", "scene_id": "sc_b",
            "length_bars": 1, "time_signature": "4/4", "lanes": [],
        },
    ]
    return {
        "contract_version": "arrangement/0",
        "bundle_hash": "ab" * 32,
        "project_bpm": 127.0,
        "sample_rate": 44100,
        "stem_refs": stem_refs,
        "generated_refs": {"g_bed": {"content_hash": fake_sha("bed")}},
        "blocks": blocks,
        "mix": {
            "stem_gain_db": {"k4": -1.5, "b2": 0.75, "c6": -2.0},
            "stem_pan": {"b2": -0.3, "l3": 0.45, "cy": 0.2, "ar": -0.1},
            "master": {"target_lufs_i": -12.0, "limiter_ceiling_dbfs": -0.8},
        },
    }


def run_edges():
    """J14 sidecars (cold + tail) with offsets, a butt join, a seam tail that
    spills across a short block, a mid-block seam exit, a blend reset and a
    fade-out — the run-edge rules in one contract."""
    def edged(scene, track, bars, tail_qn):
        ref = _ref(scene, track, bars)
        ref["cold"] = {"content_hash": fake_sha(f"{scene}/{track}/cold"), "frames": bars * 4 * 22050}
        ref["tail"] = {"content_hash": fake_sha(f"{scene}/{track}/tail"), "frames": int(tail_qn * 22050)}
        return ref
    stem_refs = {"k": edged("sc_a", "kick", 4, 6), "p": edged("sc_a", "pad", 2, 3),
                 "l": _ref("sc_b", "lead", 4, "lead")}
    blocks = [
        {"block_id": "b1", "kind": "section", "scene_id": "sc_a", "length_bars": 4,
         "time_signature": "4/4", "lanes": [
             {"stem_ref": "k", "enter_bar": 1, "fade_in_beats": 0},
             {"stem_ref": "p", "enter_bar": 1, "fade_in_beats": 2.0, "exit_bar": 3}]},
        {"block_id": "b2", "kind": "section", "scene_id": "sc_a", "length_bars": 8,
         "time_signature": "4/4", "lanes": [
             {"stem_ref": "k", "enter_bar": 1, "fade_in_beats": 0},
             {"stem_ref": "p", "enter_bar": 1, "fade_in_beats": 0, "source_offset_beats": 3.5,
              "fade_out_beats": 4.0},
             {"stem_ref": "l", "enter_bar": 3, "fade_in_beats": 0}]},
        {"block_id": "b3", "kind": "section", "scene_id": "sc_b", "length_bars": 1,
         "time_signature": "4/4", "lanes": [{"stem_ref": "l", "enter_bar": 1, "fade_in_beats": 0}]},
        {"block_id": "b4", "kind": "blend", "from_scene": "sc_b", "to_scene": "sc_a",
         "length_bars": 1, "time_signature": "4/4",
         "lanes": [{"stem_ref": "l", "direction": "out"}, {"stem_ref": "k", "direction": "in"}]},
        {"block_id": "b5", "kind": "section", "scene_id": "sc_a", "length_bars": 4,
         "time_signature": "4/4", "lanes": [{"stem_ref": "k", "enter_bar": 1, "fade_in_beats": 0}]},
    ]
    return {"contract_version": "arrangement/0", "bundle_hash": "ef" * 32, "project_bpm": 120.0,
            "sample_rate": 44100, "stem_refs": stem_refs, "blocks": blocks,
            "mix": {"stem_gain_db": {"k": -2.0}, "stem_pan": {"p": 0.3}}}


def cases():
    out = {}
    for name in ("loop-cycle", "rhythm-cycle"):
        out[name] = json.loads((CONTRACT_FIXTURES / name / "contract.json").read_text())
    manifest = make_manifest()
    for seed in (0, 7):
        out[f"flat-seed{seed}"] = build_flat_contract(
            copy.deepcopy(manifest), "cd" * 32, seed, GENERATOR_VERSION
        )
    out["kitchen-sink"] = kitchen_sink()
    out["run-edges"] = run_edges()  # J14 (S-064): generated by the post-J14 compiler
    return out


def main():
    """Re-plan the named goldens (all when none are named) FROM THEIR PINNED
    INPUT CONTRACTS — the contract stored in each golden file — so only a
    compiler change can move a plan. `--rebuild-inputs` re-reads inputs from
    their sources instead (loop-cycle/rhythm-cycle come from sas-arranger and
    drift with the brain): only do that on purpose."""
    import sys

    args = sys.argv[1:]
    rebuild = "--rebuild-inputs" in args
    wanted = {a for a in args if not a.startswith("--")}
    sources = cases()
    for name in sorted(set(sources) | {p.stem for p in HERE.glob("*.json")}):
        if wanted and name not in wanted:
            continue
        path = HERE / f"{name}.json"
        if path.exists() and not rebuild:
            doc = json.loads(path.read_text())
            contract, blob_paths = doc["contract"], doc["blob_paths"]
        else:
            contract = sources[name]
            blob_paths = _blob_paths(contract)
        plan = compile_render_plan(copy.deepcopy(contract), blob_paths, WORK)
        doc = {"contract": contract, "blob_paths": blob_paths, "work_dir": WORK, "plan": plan}
        path.write_text(json.dumps(doc, indent=1) + "\n")
        print(f"{name}: {len(plan['steps'])} steps")


if __name__ == "__main__":
    main()
