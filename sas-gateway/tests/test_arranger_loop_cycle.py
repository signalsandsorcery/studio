"""Loop cycle — the CLOUD stages of the bar-loop golden fixture
(sas-arranger/packages/contract/fixtures/loop-cycle, see its README).

Bounce → push → brain → render → Ableton, all pinned to the same files:

- the push-shaped manifest passes the gateway's bundle validation;
- the vendored brain bundle (vendor/generator.mjs, what the worker runs)
  lowers manifest + matrix to the golden contract.json byte for byte;
- the render compiler's plan reads the same source bar at every timeline bar
  as the Ableton clip plan (clips.json, written by sas-app's exporter) for
  every section block, outside the bars the exporter itself flags as
  reference-only;
- with a staged sas-audio-tool, the rendered audio of every section lane
  equals the Live clip layout sample for sample (± rounding).
"""
import json
import platform
import shutil
import subprocess
import sys
import wave
from pathlib import Path

import pytest

from app.config import settings
from app.services.arranger.contract import validate_manifest
from app.worker import render
from app.worker.compiler import BLOCK_HEADROOM_DB, _lin_gain, compile_render_plan, js_round, qn_per_bar

ROOT = Path(__file__).resolve().parents[2]
FIXTURE = ROOT / "sas-arranger" / "packages" / "contract" / "fixtures" / "loop-cycle"
BUNDLE_JS = Path(__file__).resolve().parents[1] / "vendor" / "generator.mjs"
WORK = "/tmp/loop-cycle-work"


def _tool_path() -> Path:
    """The staged sas-audio-tool for THIS machine (test_arranger_seam_bed convention)."""
    base = ROOT / "sas-app" / "resources" / "audio-tool"
    if sys.platform == "win32":
        return base / "win32-x64" / "sas-audio-tool.exe"
    arch = "arm64" if platform.machine() in ("arm64", "aarch64") else "x86_64"
    return base / arch / "sas-audio-tool"


def _load(name):
    return json.loads((FIXTURE / name).read_text())


@pytest.fixture(scope="module")
def manifest():
    return _load("manifest.json")


@pytest.fixture(scope="module")
def matrix():
    return _load("matrix.json")


@pytest.fixture(scope="module")
def contract():
    return _load("contract.json")


@pytest.fixture(scope="module")
def clip_plan():
    return _load("clips.json")


def _section_spans(contract):
    """(block, first absolute bar, start qn, qn per bar) for every section block."""
    spans = []
    bar = 1
    qn = 0.0
    for block in contract["blocks"]:
        qpb = qn_per_bar(block.get("time_signature", "4/4"))
        if block["kind"] == "section":
            spans.append((block, bar, qn, qpb))
        bar += int(block["length_bars"])
        qn += block["length_bars"] * qpb
    return spans


def _rendered_only_bars(clip_plan):
    return {
        (span["stemRef"], bar)
        for span in clip_plan["renderedOnly"]
        for bar in range(span["barStart"], span["barEnd"] + 1)
    }


def _render_bar_sources(contract, plan):
    """(stem_ref, absolute bar) → [source qn at that bar's downbeat] from the
    render plan's section mixes. Sub-bar inputs (fill slices, gap heads) mark
    their bars 'sub-bar'; processed audio (reverb/sweep/tape-stop products)
    is not a stem read and is skipped."""
    fpq = contract["sample_rate"] * 60.0 / contract["project_bpm"]
    stem_refs = contract["stem_refs"]
    ref_by_blob = {f"/blobs/{e['content_hash']}": ref for ref, e in stem_refs.items()}
    trims = {s["output"]: s for s in plan["steps"] if s["op"] == "trim-range"}
    mixes = {s["output"]: s for s in plan["steps"] if s["op"] == "mix"}
    out = {}
    for block, first_bar, _start_qn, qpb in _section_spans(contract):
        for inp in mixes[f"{WORK}/{block['block_id']}.wav"]["spec"]["inputs"]:
            path = inp["path"]
            if path in ref_by_blob:
                ref = ref_by_blob[path]
                src_qn, dur_qn = 0.0, stem_refs[ref]["bars"] * qpb
            elif path in trims and trims[path]["input"] in ref_by_blob and not trims[path].get("reverse"):
                ref = ref_by_blob[trims[path]["input"]]
                src_qn, dur_qn = trims[path]["start_beat"], trims[path]["duration_beats"]
            else:
                continue
            offset_qn = inp["offset_frames"] / fpq
            local = offset_qn / qpb
            if abs(local - round(local)) > 1e-9 or abs(dur_qn / qpb - round(dur_qn / qpb)) > 1e-9:
                for k in range(int(local), int(-(-(offset_qn + dur_qn) // qpb))):
                    out.setdefault((ref, first_bar + k), []).append("sub-bar")
                continue
            for k in range(int(round(dur_qn / qpb))):
                out.setdefault((ref, first_bar + int(round(local)) + k), []).append(src_qn + k * qpb)
    return out


def _clip_bar_sources(contract, clip_plan):
    """(stem_ref, absolute bar) → [source qn at that bar's downbeat] from the
    Ableton clip plan's section clips (looped clips wrap at their loop end)."""
    out = {}
    for block, first_bar, start_qn, qpb in _section_spans(contract):
        for clip in clip_plan["clips"]:
            if clip["trackRef"] == "master" or not clip["label"].startswith(block["block_id"] + " "):
                continue
            for k in range(int(round(clip["durationQn"] / qpb))):
                src = clip["startMarkerQn"] + k * qpb
                if clip["looped"] and src >= clip["loopEndQn"]:
                    span = clip["loopEndQn"] - clip["loopStartQn"]
                    src = clip["loopStartQn"] + (src - clip["loopEndQn"]) % span
                bar = first_bar + int(round((clip["startQn"] - start_qn) / qpb)) + k
                out.setdefault((clip["trackRef"], bar), []).append(src)
    return out


def test_push_manifest_passes_bundle_validation(manifest):
    validate_manifest(manifest)


def _bundle_is_current(contract) -> bool:
    return BUNDLE_JS.is_file() and contract["generator"]["version"] in BUNDLE_JS.read_text(errors="ignore")


@pytest.mark.skipif(shutil.which("node") is None, reason="node not on PATH")
def test_vendored_brain_lowers_the_fixture_to_the_golden_contract(manifest, matrix, contract):
    if not _bundle_is_current(contract):
        pytest.skip("vendor/generator.mjs is missing or stale — `npm run bundle` in sas-arranger/packages/generator")
    payload = {
        "mode": "lower-matrix",
        "manifest": manifest,
        "matrix": matrix,
        "bundle_hash": contract["bundle_hash"],
        "seed": contract["generator"]["seed"],
    }
    proc = subprocess.run(
        ["node", str(BUNDLE_JS)], input=json.dumps(payload), capture_output=True, text=True, timeout=120
    )
    assert proc.returncode == 0, proc.stderr
    assert json.loads(proc.stdout) == contract


def test_render_plan_reads_the_same_source_bars_as_the_ableton_clips(contract, clip_plan):
    blob_paths = {e["content_hash"]: f"/blobs/{e['content_hash']}" for e in contract["stem_refs"].values()}
    plan = compile_render_plan(contract, blob_paths, WORK)
    excluded = _rendered_only_bars(clip_plan)
    render_map = {k: v for k, v in _render_bar_sources(contract, plan).items() if k not in excluded}
    clip_map = {k: v for k, v in _clip_bar_sources(contract, clip_plan).items() if k not in excluded}
    assert render_map == clip_map
    assert all(len(v) == 1 and v[0] != "sub-bar" for v in render_map.values())

    # The comparison genuinely covers loops: bars whose source is NOT the
    # in-phase bar of a plain playthrough.
    looped = 0
    for block, first_bar, _qn, qpb in _section_spans(contract):
        for (ref, bar), (src,) in render_map.items():
            if not first_bar <= bar < first_bar + block["length_bars"]:
                continue
            in_phase = ((bar - first_bar) % contract["stem_refs"][ref]["bars"]) * qpb
            looped += src != in_phase
    assert looped >= 10


numpy = pytest.importorskip("numpy")


@pytest.mark.skipif(not _tool_path().exists(), reason="staged sas-audio-tool not found — `npm run build:native:tool` in sas-app")
def test_rendered_audio_equals_the_live_clip_layout_sample_for_sample(contract, clip_plan, tmp_path, monkeypatch):
    np = numpy
    monkeypatch.setattr(settings, "arranger_audio_tool_path", str(_tool_path()))
    sr = contract["sample_rate"]
    fpq = sr * 60.0 / contract["project_bpm"]
    stem_refs = contract["stem_refs"]

    # Synthetic bit-exact stems (exactly one loop long, as the push bundles
    # them): prime-period saws, so ANY misplaced source frame shows up.
    stems, blob_paths, ref_by_path = {}, {}, {}
    for i, (ref, entry) in enumerate(sorted(stem_refs.items())):
        frames = js_round(entry["bars"] * 4 * fpq)
        idx = np.arange(frames, dtype=np.int64)
        data = np.stack(
            [((idx + 97 * i) % 4001 - 2000) * 3, ((idx + 89 * i) % 3989 - 1994) * 3], axis=1
        ).astype(np.int16)
        path = tmp_path / f"{ref}.wav"
        with wave.open(str(path), "wb") as w:
            w.setnchannels(2)
            w.setsampwidth(2)
            w.setframerate(sr)
            w.writeframes(data.tobytes())
        stems[ref] = data.astype(np.float64)
        blob_paths[entry["content_hash"]] = str(path)
        ref_by_path[str(path)] = ref

    work = tmp_path / "work"
    work.mkdir()
    plan = compile_render_plan(contract, blob_paths, str(work))
    trims = {s["output"]: s for s in plan["steps"] if s["op"] == "trim-range"}
    mixes = {s["output"]: s for s in plan["steps"] if s["op"] == "mix"}
    excluded = _rendered_only_bars(clip_plan)
    headroom = 10.0 ** (BLOCK_HEADROOM_DB / 20.0)

    compared = 0
    for block, first_bar, start_qn, qpb in _section_spans(contract):
        spec = mixes[f"{work}/{block['block_id']}.wav"]["spec"]
        length = spec["length_frames"]
        bar_frames = js_round(qpb * fpq)
        block_start = js_round(start_qn * fpq)
        for ref in sorted({lane["stem_ref"] for lane in block["lanes"]}):
            def reads_stem(inp):
                p = inp["path"]
                return ref_by_path.get(p) == ref or (p in trims and ref_by_path.get(trims[p]["input"]) == ref)

            inputs = [inp for inp in spec["inputs"] if reads_stem(inp)]
            steps = list({trims[i["path"]]["output"]: trims[i["path"]] for i in inputs if i["path"] in trims}.values())
            out_wav = work / f"iso_{block['block_id']}_{ref}.wav"
            render.execute_plan(
                {"steps": steps + [{"op": "mix", "spec": {**spec, "inputs": inputs}, "output": str(out_wav)}]},
                str(work), blob_paths=blob_paths,
            )
            with wave.open(str(out_wav), "rb") as w:
                got = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).reshape(-1, 2).astype(np.float64)
            assert got.shape[0] == length

            expected = np.zeros((length, 2), dtype=np.float64)
            for clip in clip_plan["clips"]:
                if clip["trackRef"] != ref or not clip["label"].startswith(block["block_id"] + " "):
                    continue
                at = js_round(clip["startQn"] * fpq) - block_start
                n = js_round(clip["durationQn"] * fpq)
                pos = js_round(clip["startMarkerQn"] * fpq) + np.arange(n)
                if clip["looped"]:
                    loop_start = js_round(clip["loopStartQn"] * fpq)
                    loop_end = js_round(clip["loopEndQn"] * fpq)
                    wrap = pos >= loop_end
                    pos[wrap] = loop_start + (pos[wrap] - loop_end) % (loop_end - loop_start)
                expected[at:at + n] += stems[ref][pos]
            gain = _lin_gain(float(contract["mix"]["stem_gain_db"].get(ref, 0.0)))
            expected = np.floor(expected * gain * headroom + 0.5)

            # Compare everywhere the exporter promises exactness: not the bars
            # it flags reference-only, not under a render-side fade envelope.
            mask = np.ones(length, dtype=bool)
            for bar in range(block["length_bars"]):
                if (ref, first_bar + bar) in excluded:
                    mask[bar * bar_frames:(bar + 1) * bar_frames] = False
            for inp in inputs:
                envelope = inp.get("envelope")
                if envelope:
                    mask[envelope[0]["frame"]:envelope[-1]["frame"] + 1] = False
            diff = np.abs(got - expected)[mask]
            assert diff.size > 0, (block["block_id"], ref)
            worst = float(diff.max())
            assert worst <= 2.0, f"{block['block_id']} {ref}: render differs from the Live clips by {worst} LSB"
            compared += int(mask.sum())
    assert compared > 1_000_000
