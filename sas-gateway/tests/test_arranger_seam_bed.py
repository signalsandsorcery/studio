"""Seam-bed fulfillment (H2): the whole pipeline against the REAL audio tool
with a fake sas-inference service (echoes the conditioning audio back — so
gain-match ≈ 1 and the splice math is exercised on real WAVs). Fail-soft is
the contract: a dead service or missing material NEVER fails the draft."""
import hashlib
import math
import platform
import shutil
import struct
import sys
import wave
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest

from app.services.arranger import seam_bed


def _audio_tool_path() -> Path:
    """The staged sas-audio-tool for THIS machine (mirrors sas-app's
    resources/<archdir>/ convention), not a hardcoded developer path."""
    base = Path(__file__).resolve().parents[2] / "sas-app" / "resources" / "audio-tool"
    if sys.platform == "win32":
        return base / "win32-x64" / "sas-audio-tool.exe"
    arch = "arm64" if platform.machine() in ("arm64", "aarch64") else "x86_64"
    return base / arch / "sas-audio-tool"


_TOOL_PATH = _audio_tool_path()
TOOL = str(_TOOL_PATH)

pytestmark = [
    pytest.mark.skipif(
        not _TOOL_PATH.exists(),
        reason=f"staged sas-audio-tool not found at {_TOOL_PATH} — "
        "run `npm run build:native:tool` in sas-app first",
    ),
    # Every fulfillment path ffmpeg-conforms the service WAV (_splice_gap) —
    # without ffmpeg the whole real-pipeline module can only fail-soft to red.
    pytest.mark.skipif(
        shutil.which("ffmpeg") is None,
        reason="ffmpeg not on PATH (the worker image ships it; install locally to run this module)",
    ),
]

SR = 48000
BPM = 120.0


def _sine_wav(path: Path, seconds: float, freq: float = 220.0) -> str:
    n = int(seconds * SR)
    with wave.open(str(path), "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(SR)
        frames = bytearray()
        for i in range(n):
            v = int(12000 * math.sin(2 * math.pi * freq * i / SR))
            frames += struct.pack("<hh", v, v)
        w.writeframes(bytes(frames))
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _contract(sha_a: str, sha_b: str):
    return {
        "contract_version": "arrangement/0",
        "project_bpm": BPM,
        "sample_rate": SR,
        "stem_refs": {
            "s_a_0": {"content_hash": sha_a, "bars": 2},
            "s_b_0": {"content_hash": sha_b, "bars": 2},
        },
        "mix": {"stem_gain_db": {"s_a_0": 0.0, "s_b_0": 0.0}},
        "blocks": [
            {"block_id": "blk_01", "kind": "section", "length_bars": 2,
             "time_signature": "4/4",
             "lanes": [{"stem_ref": "s_a_0", "enter_bar": 1}]},
            {"block_id": "blk_02", "kind": "blend", "length_bars": 1,
             "time_signature": "4/4", "lanes": [],
             "bed_request": {"context_bars": 2, "prompt": "test bed", "seed": 5,
                              "fade_ms": 12, "target_key": None, "exclude_refs": []}},
            {"block_id": "blk_03", "kind": "section", "length_bars": 2,
             "time_signature": "4/4",
             "lanes": [{"stem_ref": "s_b_0", "enter_bar": 1}]},
        ],
    }


def _settings(url="http://fake-inference"):
    return patch.multiple(
        seam_bed.settings,
        arranger_ai_seams=True,
        sas_inference_url=url,
        sas_inference_shared_secret="sekrit",
        sas_inference_sa_key_b64=None,
        arranger_audio_tool_path=TOOL,
    )


def _echo_post(url, files=None, data=None, headers=None, timeout=None):
    resp = MagicMock()
    resp.status_code = 200
    resp.content = files["audio"][1].read()  # echo the conditioning audio
    resp.headers = {"X-Model": "sa3-medium+same-l/cuda-fp16/test"}
    assert headers.get("X-SAS-Auth") == "sekrit"
    return resp


def test_fulfills_bed_end_to_end(tmp_path):
    blobs = tmp_path / "blobs"
    blobs.mkdir()
    sha_a = _sine_wav(blobs / "a.wav", 4.0, 220.0)   # 2 bars @120
    sha_b = _sine_wav(blobs / "b.wav", 4.0, 330.0)
    paths = {sha_a: str(blobs / "a.wav"), sha_b: str(blobs / "b.wav")}
    contract = _contract(sha_a, sha_b)
    storage = MagicMock()
    with _settings(), patch.object(seam_bed.requests, "post", side_effect=_echo_post):
        out = seam_bed.fulfill_beds(
            contract, storage=storage, user_id="u", project_id="p",
            blob_cache_dir=str(blobs), work_dir=str(tmp_path / "work"),
            ensure=lambda *_a, **_k: paths,
        )
    blend = out["blocks"][1]
    assert blend["bed"] == {"ref": "bed:blk_02"}
    gen = out["generated_refs"]["bed:blk_02"]
    assert len(gen["content_hash"]) == 64
    assert abs(gen["seconds"] - 2.0) < 0.01  # 1 bar @ 120
    assert gen["seed"] == 5
    assert gen["model"] == "sa3-medium+same-l/cuda-fp16/test"  # echoed X-Model
    storage.upload_file.assert_called_once()
    assert gen["content_hash"] in storage.upload_file.call_args.args[1]


def test_bad_seam_salts_seed_per_remix_epoch(tmp_path):
    """A thumbed-down seam must NEVER reuse its old bed: locked splices
    restore the baseline bed_request (seed included), so the salt — derived
    from contract.remix only, keeping render() deterministic — is what
    guarantees a different generation each remix."""
    blobs = tmp_path / "blobs"
    blobs.mkdir()
    sha_a = _sine_wav(blobs / "a.wav", 4.0, 220.0)
    sha_b = _sine_wav(blobs / "b.wav", 4.0, 330.0)
    paths = {sha_a: str(blobs / "a.wav"), sha_b: str(blobs / "b.wav")}
    contract = _contract(sha_a, sha_b)
    contract["remix"] = {"parent_draft_id": "d0", "epoch": 2,
                         "dispositions": {"seam_01": "reroll"}}
    seen_seeds = []

    def _capture_post(url, files=None, data=None, headers=None, timeout=None):
        seen_seeds.append(int(data["seed"]))
        return _echo_post(url, files=files, data=data, headers=headers,
                          timeout=timeout)

    with _settings(), patch.object(seam_bed.requests, "post",
                                   side_effect=_capture_post):
        out = seam_bed.fulfill_beds(
            contract, storage=MagicMock(), user_id="u", project_id="p",
            blob_cache_dir=str(blobs), work_dir=str(tmp_path / "work"),
            ensure=lambda *_a, **_k: paths,
        )
    assert seen_seeds[0] == 5 + 2 * 104729
    assert out["generated_refs"]["bed:blk_02"]["seed"] == 5 + 2 * 104729


def test_good_seam_keeps_original_seed(tmp_path):
    """GOOD (or unrated) seams keep bed_request.seed verbatim — remixing
    unrelated sections must not churn beds the user liked."""
    blobs = tmp_path / "blobs"
    blobs.mkdir()
    sha_a = _sine_wav(blobs / "a.wav", 4.0, 220.0)
    sha_b = _sine_wav(blobs / "b.wav", 4.0, 330.0)
    paths = {sha_a: str(blobs / "a.wav"), sha_b: str(blobs / "b.wav")}
    contract = _contract(sha_a, sha_b)
    contract["remix"] = {"parent_draft_id": "d0", "epoch": 3,
                         "dispositions": {"seam_01": "keep", "blk_01": "reroll"}}
    with _settings(), patch.object(seam_bed.requests, "post",
                                   side_effect=_echo_post):
        out = seam_bed.fulfill_beds(
            contract, storage=MagicMock(), user_id="u", project_id="p",
            blob_cache_dir=str(blobs), work_dir=str(tmp_path / "work"),
            ensure=lambda *_a, **_k: paths,
        )
    assert out["generated_refs"]["bed:blk_02"]["seed"] == 5


def test_zone_verdict_does_not_salt_the_bed(tmp_path):
    """A BAD section EDGE (seam_01:tail) is a complaint about the neighbour's
    last bars, not about the bed — the salt exact-matches plain seam_NN, so
    the bed the user did not thumb down must keep its seed."""
    blobs = tmp_path / "blobs"
    blobs.mkdir()
    sha_a = _sine_wav(blobs / "a.wav", 4.0, 220.0)
    sha_b = _sine_wav(blobs / "b.wav", 4.0, 330.0)
    paths = {sha_a: str(blobs / "a.wav"), sha_b: str(blobs / "b.wav")}
    contract = _contract(sha_a, sha_b)
    contract["remix"] = {"parent_draft_id": "d0", "epoch": 2,
                         "dispositions": {"seam_01:tail": "reroll",
                                          "seam_01:head": "reroll"}}
    with _settings(), patch.object(seam_bed.requests, "post",
                                   side_effect=_echo_post):
        out = seam_bed.fulfill_beds(
            contract, storage=MagicMock(), user_id="u", project_id="p",
            blob_cache_dir=str(blobs), work_dir=str(tmp_path / "work"),
            ensure=lambda *_a, **_k: paths,
        )
    assert out["generated_refs"]["bed:blk_02"]["seed"] == 5


def test_service_failure_leaves_contract_unbedded(tmp_path):
    blobs = tmp_path / "blobs"
    blobs.mkdir()
    sha_a = _sine_wav(blobs / "a.wav", 4.0)
    sha_b = _sine_wav(blobs / "b.wav", 4.0)
    paths = {sha_a: str(blobs / "a.wav"), sha_b: str(blobs / "b.wav")}
    contract = _contract(sha_a, sha_b)
    boom = MagicMock()
    boom.status_code = 500
    boom.text = "generation exploded"
    boom.headers = {}
    storage = MagicMock()
    with _settings(), patch.object(seam_bed.requests, "post", return_value=boom):
        out = seam_bed.fulfill_beds(
            contract, storage=storage, user_id="u", project_id="p",
            blob_cache_dir=str(blobs), work_dir=str(tmp_path / "work"),
            ensure=lambda *_a, **_k: paths,
        )
    assert "bed" not in out["blocks"][1]
    assert "generated_refs" not in out
    storage.upload_file.assert_not_called()


def test_disabled_flag_is_inert():
    contract = {"blocks": [{"kind": "blend", "bed_request": {}}]}
    with patch.multiple(seam_bed.settings, arranger_ai_seams=False, sas_inference_url=None):
        out = seam_bed.fulfill_beds(
            contract, storage=MagicMock(), user_id="u", project_id="p",
            blob_cache_dir="/nope", work_dir="/nope", ensure=None,
        )
    assert out is contract


def test_silent_edge_skips_bed(tmp_path):
    blobs = tmp_path / "blobs"
    blobs.mkdir()
    sha_a = _sine_wav(blobs / "a.wav", 4.0, 220.0)
    sha_b = _sine_wav(blobs / "b.wav", 4.0, 330.0)
    # Silence the outgoing stem entirely.
    silent = blobs / "a.wav"
    with wave.open(str(silent), "wb") as w:
        w.setnchannels(2); w.setsampwidth(2); w.setframerate(SR)
        w.writeframes(b"\x00" * int(4.0 * SR) * 4)
    paths = {sha_a: str(silent), sha_b: str(blobs / "b.wav")}
    contract = _contract(sha_a, sha_b)
    with _settings(), patch.object(seam_bed.requests, "post", side_effect=_echo_post) as post:
        out = seam_bed.fulfill_beds(
            contract, storage=MagicMock(), user_id="u", project_id="p",
            blob_cache_dir=str(blobs), work_dir=str(tmp_path / "work"),
            ensure=lambda *_a, **_k: paths,
        )
    assert "bed" not in out["blocks"][1]
    post.assert_not_called()  # skipped BEFORE spending GPU money


def test_cold_start_503_retries_then_succeeds(tmp_path, monkeypatch):
    """503 'model loading' is the one retryable error — the worker waits out
    the cold start inside its budget instead of skipping the seam."""
    blobs = tmp_path / "blobs"
    blobs.mkdir()
    sha_a = _sine_wav(blobs / "a.wav", 4.0, 220.0)
    sha_b = _sine_wav(blobs / "b.wav", 4.0, 330.0)
    paths = {sha_a: str(blobs / "a.wav"), sha_b: str(blobs / "b.wav")}
    contract = _contract(sha_a, sha_b)
    calls = {"n": 0}

    def cold_then_ok(url, files=None, data=None, headers=None, timeout=None):
        calls["n"] += 1
        if calls["n"] < 3:
            resp = MagicMock()
            resp.status_code = 503
            resp.text = '{"detail":"model loading"}'
            resp.headers = {}
            return resp
        return _echo_post(url, files=files, data=data, headers=headers, timeout=timeout)

    import time as _time
    monkeypatch.setattr(_time, "sleep", lambda *_a: None)
    storage = MagicMock()
    with _settings(), patch.object(seam_bed.requests, "post", side_effect=cold_then_ok):
        out = seam_bed.fulfill_beds(
            contract, storage=storage, user_id="u", project_id="p",
            blob_cache_dir=str(blobs), work_dir=str(tmp_path / "work"),
            ensure=lambda *_a, **_k: paths,
        )
    assert calls["n"] == 3
    assert out["blocks"][1]["bed"] == {"ref": "bed:blk_02"}


def test_float32_service_response_is_ingested(tmp_path):
    """The real service returns float32 WAVs (format 3) — the worker must
    ffmpeg-conform them before frame math (the 2026-08-08 triple-fail)."""
    import subprocess as sp
    blobs = tmp_path / "blobs"
    blobs.mkdir()
    sha_a = _sine_wav(blobs / "a.wav", 4.0, 220.0)
    sha_b = _sine_wav(blobs / "b.wav", 4.0, 330.0)
    paths = {sha_a: str(blobs / "a.wav"), sha_b: str(blobs / "b.wav")}
    contract = _contract(sha_a, sha_b)

    def float32_echo(url, files=None, data=None, headers=None, timeout=None):
        raw = tmp_path / "echo_in.wav"
        raw.write_bytes(files["audio"][1].read())
        f32 = tmp_path / "echo_f32.wav"
        sp.run(["ffmpeg", "-y", "-i", str(raw), "-ar", "44100",
                "-c:a", "pcm_f32le", str(f32)], check=True, capture_output=True)
        resp = MagicMock()
        resp.status_code = 200
        resp.content = f32.read_bytes()
        resp.headers = {"X-Model": "sa3-medium+same-l/cuda-fp16"}
        return resp

    storage = MagicMock()
    with _settings(), patch.object(seam_bed.requests, "post", side_effect=float32_echo):
        out = seam_bed.fulfill_beds(
            contract, storage=storage, user_id="u", project_id="p",
            blob_cache_dir=str(blobs), work_dir=str(tmp_path / "work"),
            ensure=lambda *_a, **_k: paths,
        )
    assert out["blocks"][1]["bed"] == {"ref": "bed:blk_02"}
    assert out["generated_refs"]["bed:blk_02"]["model"] == "sa3-medium+same-l/cuda-fp16"


def test_warm_inference_pings_health_async(monkeypatch):
    """The wake ping: fire-and-forget GET /health with auth headers; no-op
    when the feature is off; never raises."""
    calls = []

    def fake_get(url, headers=None, timeout=None):
        calls.append(url)
        return MagicMock(status_code=200)

    import threading
    joined = []
    real_thread = threading.Thread

    class SyncThread(real_thread):
        def start(self):  # run inline so the test can assert
            joined.append(True)
            self.run()

    monkeypatch.setattr(threading, "Thread", SyncThread)
    with _settings(), patch.object(seam_bed.requests, "get", side_effect=fake_get):
        seam_bed.warm_inference()
    assert calls == ["http://fake-inference/health"]

    with patch.multiple(seam_bed.settings, arranger_ai_seams=False, sas_inference_url=None):
        seam_bed.warm_inference()  # no-op, no error
    assert len(calls) == 1
