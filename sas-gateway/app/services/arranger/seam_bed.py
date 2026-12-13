"""Hybrid AI seam fulfillment (H2, Gate 0.75's scored recipe).

For each blend block carrying a `bed_request`, this step:
  1. builds the no-drum conditioning audio [left ctx][silent gap][right ctx]
     from the NEIGHBOR SECTIONS' own lanes (bed_request.exclude_refs — the
     brain's bucket-0 classification — keeps role logic out of Python),
  2. POSTs it to the sas-sa3 inpainting service (GCP Cloud Run),
  3. splice-extracts the generated gap (gain-matched to the context — the
     splice_fix recipe; the ear killed long fades),
  4. gates it on detect-key vs the target key (one retry with seed+1;
     still distant → drop the bed, advisory only),
  5. uploads the bed blob and pins it into the contract
     (block.bed + generated_refs).

EVERY failure path returns the contract UN-BEDDED — the blend then renders
exactly as today (matrix_llm's fail-soft posture). Runs pre-render under the
job heartbeat, so slow GPU calls cannot get the job reaped. Skips seams whose
edge bars are near-silent (a bed conditioned on silence swells from nothing —
Gate 0.75's lesson).
"""
import hashlib
import json
import logging
import os
import subprocess
import wave
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
import requests

from app.config import settings
from app.services.arranger.contract import PICKUP_BLOCK_ID
from app.services.arranger.storage import TigrisStorage, blob_key
from app.worker.compiler import fs_name, lane_inset, lane_segments, source_offset, stem_qpb

logger = logging.getLogger(__name__)

XFADE_MS = 12.0
SILENCE_RMS_FLOOR = 1e-3  # edge-bar RMS below this → skip the seam
# Circle-of-fifths pitch classes for the advisory key gate.
_PC = {"C": 0, "C#": 1, "DB": 1, "D": 2, "D#": 3, "EB": 3, "E": 4, "F": 5,
       "F#": 6, "GB": 6, "G": 7, "G#": 8, "AB": 8, "A": 9, "A#": 10,
       "BB": 10, "B": 11}


class BedSkip(Exception):
    """Per-seam skip (never fails the draft)."""


def warm_inference() -> None:
    """Fire-and-forget wake ping at the scale-to-zero GPU service (Steve,
    2026-08-08: "wake up the render server the moment a render request
    arrives at the gateway"). A /health GET forces Cloud Run to boot an
    instance, whose lifespan thread starts loading weights immediately — by
    the time the worker's LLM phase (2-3 min) finishes and seam_bed calls
    /inpaint, the model is warm. Never blocks, never raises, never logs
    above debug on failure; no-op when AI seams are off."""
    if not (settings.arranger_ai_seams and settings.sas_inference_url):
        return

    def _ping() -> None:
        try:
            requests.get(
                settings.sas_inference_url.rstrip("/") + "/health",
                headers=_inference_headers(),
                timeout=15,
            )
            logger.info("seam_bed: inference warm ping sent")
        except Exception:  # noqa: BLE001 — waking is best-effort by definition
            logger.debug("seam_bed: warm ping failed", exc_info=True)

    import threading

    threading.Thread(target=_ping, daemon=True).start()


def _root_pc(key: Optional[str]) -> Optional[int]:
    if not key:
        return None
    token = str(key).strip().split()[0].split(":")[0].upper()
    return _PC.get(token)


def _keys_close(a: Optional[str], b: Optional[str]) -> bool:
    """Advisory: same/relative/neighbor-on-the-circle roots count as close.
    Unknown keys never block a bed."""
    pa, pb = _root_pc(a), _root_pc(b)
    if pa is None or pb is None:
        return True
    cof = lambda pc: (pc * 7) % 12  # noqa: E731
    d = abs(cof(pa) - cof(pb)) % 12
    return min(d, 12 - d) <= 2


# Subprocess ceilings. A hung child used to wedge the render thread forever:
# the heartbeat thread kept stamping, reap_stale never fired, and the single
# shared render queue starved until a manual restart. Timeouts convert a hang
# into the designed fail-soft path (BedSkip → seam renders un-bedded).
_TOOL_TIMEOUT_S = 120
_KEY_TIMEOUT_S = 60
_FFMPEG_TIMEOUT_S = 120


def _tool(*args: str) -> None:
    try:
        r = subprocess.run(
            [settings.arranger_audio_tool_path] + list(args),
            capture_output=True, text=True, timeout=_TOOL_TIMEOUT_S,
        )
    except subprocess.TimeoutExpired:
        raise BedSkip("audio-tool timed out after %ss: %s" % (_TOOL_TIMEOUT_S, args[0]))
    if r.returncode != 0:
        raise BedSkip("audio-tool failed: %s: %s" % (args[0], (r.stderr or r.stdout)[:300]))


def _detect_key(path: str) -> Optional[str]:
    try:
        r = subprocess.run(
            [settings.arranger_audio_tool_path, "detect-key", "--input", path, "--json"],
            capture_output=True, text=True, timeout=_KEY_TIMEOUT_S,
        )
    except subprocess.TimeoutExpired:
        return None  # unknown key — same fail-soft as an unparseable result
    try:
        for line in r.stdout.splitlines():
            if line.strip().startswith("{"):
                doc = json.loads(line)
                return doc.get("key") or (doc.get("result") or {}).get("key")
    except ValueError:
        pass
    return None


def _read_wav(path: str) -> Tuple[np.ndarray, int]:
    with wave.open(path, "rb") as w:
        sr, ch, sw, n = w.getframerate(), w.getnchannels(), w.getsampwidth(), w.getnframes()
        raw = w.readframes(n)
    if sw == 2:
        a = np.frombuffer(raw, dtype="<i2").astype(np.float64) / 32768.0
    elif sw == 3:
        b = np.frombuffer(raw, dtype=np.uint8).reshape(-1, 3).astype(np.int32)
        v = b[:, 0] | (b[:, 1] << 8) | (b[:, 2] << 16)
        v = np.where(v & 0x800000, v - 0x1000000, v)
        a = v.astype(np.float64) / 8388608.0
    else:
        a = np.frombuffer(raw, dtype="<i4").astype(np.float64) / 2147483648.0
    return a.reshape(-1, ch), sr


def _write_wav24(path: str, data: np.ndarray, sr: int) -> None:
    clipped = np.clip(data, -1.0, 1.0)
    ints = np.round(clipped * 8388607.0).astype(np.int32).reshape(-1)
    packed = np.empty((len(ints), 3), dtype=np.uint8)
    packed[:, 0] = ints & 0xFF
    packed[:, 1] = (ints >> 8) & 0xFF
    packed[:, 2] = (ints >> 16) & 0xFF
    with wave.open(path, "wb") as w:
        w.setnchannels(data.shape[1])
        w.setsampwidth(3)
        w.setframerate(sr)
        w.writeframes(packed.tobytes())


def _qpb(time_signature: str) -> float:
    try:
        num, den = str(time_signature).split("/")
        return float(num) * 4.0 / float(den)
    except Exception:  # noqa: BLE001
        return 4.0


def _section_window_inputs(
    section: Dict[str, Any],
    *,
    tail: bool,
    window_bars: int,
    exclude: set,
    stem_refs: Dict[str, Any],
    blob_paths: Dict[str, str],
    stem_gain_db: Dict[str, Any],
    stem_pan: Dict[str, Any],
    bpm: float,
    sr: int,
    work_dir: str,
    tag: str,
) -> Tuple[List[Dict[str, Any]], int]:
    """Mix inputs for the section's first/last `window_bars`, excluding the
    brain's bucket-0 refs. Lanes source IN-PHASE from their loops exactly like
    the compiler (source bar == block bar mod loop length; a lane carrying
    source_offset_beats plays its own run phase via compiler.lane_segments).
    A lane's sub-bar insets (S-373) apply where its own edge falls inside the
    window: it starts / stops inside that bar, on the compiler's offset path."""
    qpb = _qpb(section.get("time_signature") or "4/4")
    frames_per_qn = 60.0 / bpm * sr
    length_bars = int(section["length_bars"])
    w = min(window_bars, length_bars)
    w0 = (length_bars - w) if tail else 0  # 0-based block bar of window start
    window_frames = int(round(w * qpb * frames_per_qn))
    inputs: List[Dict[str, Any]] = []
    n = 0
    for lane in section.get("lanes") or []:
        ref_id = lane["stem_ref"]
        if ref_id in exclude:
            continue
        ref = stem_refs.get(ref_id)
        if ref is None:
            continue
        enter = int(lane.get("enter_bar") or 1)
        exit_bar = lane.get("exit_bar")  # EXCLUSIVE
        audible_end = int(exit_bar) - 1 if exit_bar is not None else length_bars
        lane_start = max(enter, w0 + 1)
        lane_end = min(audible_end, length_bars, w0 + w)
        if lane_end < lane_start:
            continue
        # S-373: insets ride only on the lane's own edge bars (an exit_bar past
        # the block's end is clipped there: no exit inset), as in the compiler.
        start_inset = lane_inset(lane.get("enter_inset_beats")) if lane_start == enter else 0.0
        end_inset = (lane_inset(lane.get("exit_inset_beats"))
                     if lane_end == audible_end and audible_end <= length_bars else 0.0)
        if (lane_end - lane_start + 1) * qpb - start_inset - end_inset <= 1e-9:
            continue
        bars = int(ref["bars"])
        gain = 10 ** (float(stem_gain_db.get(ref_id, 0.0)) / 20.0)
        # In-phase source reads (window-relative qn, source qn, length qn).
        offset_beats = source_offset(lane)
        loop_qpb = stem_qpb(ref, qpb)
        reads: List[Tuple[float, float, float]] = []
        if offset_beats is None and loop_qpb == qpb and not start_inset and not end_inset:
            # Block-anchored; loop wrap handled bar-run by bar-run.
            b = lane_start
            while b <= lane_end:
                src_bar = (b - 1) % bars
                run = min(lane_end - b + 1, bars - src_bar)
                reads.append(((b - 1 - w0) * qpb, src_bar * qpb, run * qpb))
                b += run
        else:
            # The lane's own run phase / the stem's own meter (S-056),
            # wrapping wherever its loop ends.
            reads = [
                (seg.start_qn - w0 * qpb, seg.src_qn, seg.dur_qn)
                for seg in lane_segments(
                    lane_start, lane_end, enter_bar=max(1, enter), loop_bars=bars,
                    qpb=qpb, source_offset_beats=offset_beats, loop_qpb=loop_qpb,
                    start_inset=start_inset, end_inset=end_inset,
                )
            ]
        for at_qn, src_qn, dur_qn in reads:
            n += 1
            piece = os.path.join(work_dir, "%s_%02d.wav" % (tag, n))
            _tool(
                "trim-range", "-i", blob_paths[ref["content_hash"]], "-o", piece,
                "--bpm", str(bpm),
                "--start-beat", str(round(src_qn, 6)),
                "--duration-beats", str(round(dur_qn, 6)),
            )
            entry = {
                "path": piece,
                "offset_frames": int(round(at_qn * frames_per_qn)),
                "gain": gain,
            }
            pan = float(stem_pan.get(ref_id, 0.0))
            if pan:
                entry["pan"] = pan  # conditioning matches the mix's stereo field
            inputs.append(entry)
    return inputs, window_frames


def _mix(path: str, length_frames: int, inputs: List[Dict[str, Any]], work_dir: str) -> None:
    spec = {"mode": "sum", "headroom_db": -6.0, "length_frames": length_frames,
            "inputs": inputs}
    sp = path + ".spec.json"
    with open(sp, "w") as f:
        json.dump(spec, f)
    _tool("mix", "--spec", sp, "-o", path)


def _rms_tail(path: str, seconds: float, sr: int) -> float:
    data, _ = _read_wav(path)
    n = int(seconds * sr)
    tail = data[-n:] if len(data) >= n else data
    if len(tail) == 0:
        return 0.0
    return float(np.sqrt((tail ** 2).mean()))


def _inference_headers() -> Dict[str, str]:
    """Two auth layers for the Cloud Run service (Steve's scheme):
    Google ID token minted from the invoker SA key (Cloud Run IAM) +
    X-SAS-Auth app-level shared secret. Either may be absent in dev."""
    headers: Dict[str, str] = {}
    if settings.sas_inference_shared_secret:
        headers["X-SAS-Auth"] = settings.sas_inference_shared_secret
    if settings.sas_inference_sa_key_b64:
        try:
            import base64

            from google.auth.transport.requests import Request as GARequest
            from google.oauth2 import service_account

            info = json.loads(base64.b64decode(settings.sas_inference_sa_key_b64))
            creds = service_account.IDTokenCredentials.from_service_account_info(
                info, target_audience=settings.sas_inference_url
            )
            creds.refresh(GARequest())
            headers["Authorization"] = "Bearer %s" % creds.token
        except Exception:  # noqa: BLE001
            logger.warning("seam_bed: ID-token mint failed — sending without IAM auth",
                           exc_info=True)
    return headers


def _call_sa3(
    model_input: str, mask_start_s: float, mask_end_s: float,
    prompt: str, seed: int, out_path: str,
) -> None:
    with open(model_input, "rb") as f:
        files = {"audio": ("input.wav", f, "audio/wav")}
        data = {
            "mask_start_s": str(mask_start_s),
            "mask_end_s": str(mask_end_s),
            "prompt": prompt,
            "seed": str(seed),
            "cfg": "3.0",
        }
        # 503 = "model loading" (scale-to-zero cold start, 30-90 s typical) —
        # the ONE retryable error per INTERFACE.md. Wait it out inside the
        # request budget; the job heartbeat runs on its own thread.
        import time as _time

        deadline = _time.monotonic() + settings.sas_inference_timeout_seconds
        while True:
            f.seek(0)
            resp = requests.post(
                settings.sas_inference_url.rstrip("/") + "/inpaint",
                files=files, data=data, headers=_inference_headers(),
                timeout=settings.sas_inference_timeout_seconds,
            )
            if resp.status_code == 503 and _time.monotonic() + 20 < deadline:
                logger.info("sas-inference cold start (503) — retrying in 20s")
                _time.sleep(20)
                continue
            break
    if resp.status_code != 200:
        raise BedSkip("sas-inference returned %d: %s" % (resp.status_code, resp.text[:200]))
    with open(out_path, "wb") as f:
        f.write(resp.content)
    return resp.headers.get("X-Model") or "sa3-medium"


def _splice_gap(
    sa3_out: str, model_input: str, dst: str, m0: int, m1: int, sr: int, work_dir: str
) -> float:
    """Gain-match the model output to the conditioning context, extract the
    generated span with 12 ms equal-power splices baked into its edges."""
    # The service returns float32 WAVs at its native rate (44.1 kHz) —
    # python's wave module cannot read format 3, and the audio tool speaks
    # integer PCM only. Conform via ffmpeg (in the worker image; the
    # interface doc prescribed exactly this ingest path) BEFORE any read.
    conv = os.path.join(work_dir, "sa3_pcm.wav")
    try:
        r = subprocess.run(
            [settings.arranger_ffmpeg_path, "-y", "-i", sa3_out,
             "-ar", str(sr), "-ac", "2", "-c:a", "pcm_s16le", conv],  # fmt 1: 24-bit goes EXTENSIBLE (65534), unreadable
            capture_output=True, text=True, timeout=_FFMPEG_TIMEOUT_S,
        )
    except subprocess.TimeoutExpired:
        raise BedSkip("ffmpeg ingest timed out after %ss" % _FFMPEG_TIMEOUT_S)
    if r.returncode != 0:
        raise BedSkip("ffmpeg ingest failed: %s" % (r.stderr or "")[-200:])
    gen, sr_g = _read_wav(conv)
    if sr_g != sr:
        raise BedSkip("resample failed (%d != %d)" % (sr_g, sr))
    src, _ = _read_wav(model_input)
    gen = gen[: len(src)]
    if len(gen) < len(src):
        gen = np.vstack([gen, np.zeros((len(src) - len(gen), src.shape[1]))])
    a = src[:m0].reshape(-1)
    b = gen[:m0].reshape(-1)
    scale = float(np.dot(a, b) / max(np.dot(b, b), 1e-12))
    # The bed is the generated gap span only, gain-matched to the context.
    # Edge click-safety is the COMPILER's job (the fade_ms envelope on the
    # bed mix input) — no long fades here; continuity is the conditioning.
    bed = gen[m0:m1] * scale
    _write_wav24(dst, bed, sr)
    return scale


def fulfill_beds(
    contract: Dict[str, Any],
    *,
    storage: TigrisStorage,
    user_id: str,
    project_id: str,
    blob_cache_dir: str,
    work_dir: str,
    ensure: Any,  # ensure_blobs(storage, user_id, project_id, hashes, cache_dir)
) -> Dict[str, Any]:
    """Fulfill every bed_request in the contract. Returns the (possibly
    mutated) contract; NEVER raises — failures log and leave seams un-bedded."""
    if not (settings.arranger_ai_seams and settings.sas_inference_url):
        return contract
    blends = [
        b for b in contract.get("blocks") or []
        if b.get("kind") == "blend" and b.get("bed_request") and not b.get("bed")
    ]
    if not blends:
        return contract
    logger.info("seam_bed: %d bed_request(s) to fulfill", len(blends))

    blocks = contract.get("blocks") or []
    stem_refs = contract.get("stem_refs") or {}
    stem_gain_db = (contract.get("mix") or {}).get("stem_gain_db") or {}
    stem_pan = (contract.get("mix") or {}).get("stem_pan") or {}
    bpm = float(contract.get("project_bpm") or 120)
    sr = int(contract.get("sample_rate") or 48000)

    # Thumbed-down seams must never reuse their old bed: a locked splice
    # restores the baseline bed_request (seed included), so without a salt a
    # BAD seam between two locked sections regenerates the identical bed on
    # every remix. The worker stamps seam verdicts + a per-generation epoch
    # into contract.remix — both contract content, so determinism holds.
    remix_node = contract.get("remix") or {}
    remix_epoch = int(remix_node.get("epoch") or 0)
    seam_verdicts = remix_node.get("dispositions") or {}
    seam_id_of_blend: Dict[str, str] = {}
    ordinal = 0
    for b in blocks:
        if b.get("kind") == "section" and b.get("block_id") != PICKUP_BLOCK_ID:  # S-385: no seam
            ordinal += 1
        elif b.get("kind") == "blend":
            seam_id_of_blend[b.get("block_id")] = "seam_%02d" % ordinal

    # Blobs needed for conditioning: every non-excluded lane of the sections
    # adjacent to a bedded blend.
    needed = set()
    for bi, block in enumerate(blocks):
        if block not in blends:
            continue
        exclude = set((block.get("bed_request") or {}).get("exclude_refs") or [])
        for adj in (blocks[bi - 1] if bi > 0 else None,
                    blocks[bi + 1] if bi + 1 < len(blocks) else None):
            for lane in (adj or {}).get("lanes") or []:
                if lane["stem_ref"] not in exclude and lane["stem_ref"] in stem_refs:
                    needed.add(stem_refs[lane["stem_ref"]]["content_hash"])
    try:
        blob_paths = ensure(storage, user_id, project_id, sorted(needed), blob_cache_dir)
    except Exception:  # noqa: BLE001
        logger.warning("seam_bed: conditioning blob download failed", exc_info=True)
        return contract

    os.makedirs(work_dir, exist_ok=True)
    fulfilled = 0
    for bi, block in enumerate(blocks):
        if block not in blends:
            continue
        req = block["bed_request"]
        try:
            left = blocks[bi - 1] if bi > 0 else None
            right = blocks[bi + 1] if bi + 1 < len(blocks) else None
            if not left or not right or left.get("kind") != "section" or right.get("kind") != "section":
                raise BedSkip("blend without section neighbors")
            exclude = set(req.get("exclude_refs") or [])
            ctx_bars = int(req.get("context_bars") or 8)
            qpb = _qpb(block.get("time_signature") or "4/4")
            frames_per_qn = 60.0 / bpm * sr
            gap_frames = int(round(block["length_bars"] * qpb * frames_per_qn))
            tag = "bed_%s" % fs_name(block["block_id"])  # S-172: never a raw id in a path
            wd = os.path.join(work_dir, tag)
            os.makedirs(wd, exist_ok=True)

            l_in, l_frames = _section_window_inputs(
                left, tail=True, window_bars=ctx_bars, exclude=exclude,
                stem_refs=stem_refs, blob_paths=blob_paths,
                stem_gain_db=stem_gain_db, stem_pan=stem_pan, bpm=bpm, sr=sr, work_dir=wd, tag="L")
            r_in, r_frames = _section_window_inputs(
                right, tail=False, window_bars=ctx_bars, exclude=exclude,
                stem_refs=stem_refs, blob_paths=blob_paths,
                stem_gain_db=stem_gain_db, stem_pan=stem_pan, bpm=bpm, sr=sr, work_dir=wd, tag="R")
            if not l_in or not r_in:
                raise BedSkip("no non-drum conditioning material")
            l_wav = os.path.join(wd, "L.wav")
            r_wav = os.path.join(wd, "R.wav")
            _mix(l_wav, l_frames, l_in, wd)
            _mix(r_wav, r_frames, r_in, wd)
            if _rms_tail(l_wav, 60.0 / bpm * qpb, sr) < SILENCE_RMS_FLOOR:
                raise BedSkip("outgoing edge bar is silent — bed would swell from nothing")

            gap_wav = os.path.join(wd, "gap.wav")
            _mix(gap_wav, gap_frames, [{"path": l_wav, "offset_frames": 0, "gain": 0.0}], wd)
            model_input = os.path.join(wd, "model_input.wav")
            _tool("concat", "-o", model_input, "-i", l_wav, "-i", gap_wav, "-i", r_wav)

            m0 = l_frames
            m1 = l_frames + gap_frames
            mask_start_s = m0 / float(sr)
            mask_end_s = m1 / float(sr)
            bed_wav = os.path.join(wd, "bed.wav")
            target_key = req.get("target_key")
            seed = int(req.get("seed") or 0)
            seam_id = seam_id_of_blend.get(block["block_id"])
            if remix_epoch and seam_id and seam_verdicts.get(seam_id) == "reroll":
                seed += remix_epoch * 104729  # new bed every remix while BAD
                logger.info("seam_bed %s: BAD seam — seed salted (epoch %d)",
                            block["block_id"], remix_epoch)
            accepted = False
            model_id = "sa3-medium"
            for attempt, use_seed in enumerate((seed, seed + 1), start=1):
                sa3_out = os.path.join(wd, "sa3_%d.wav" % attempt)
                model_id = _call_sa3(model_input, mask_start_s, mask_end_s,
                                     str(req.get("prompt") or ""), use_seed, sa3_out)
                _splice_gap(sa3_out, model_input, bed_wav, m0, m1, sr, wd)
                detected = _detect_key(bed_wav)
                if _keys_close(detected, target_key):
                    accepted = True
                    seed = use_seed
                    break
                logger.info("seam_bed %s: key %s vs target %s — retry",
                            block["block_id"], detected, target_key)
            if not accepted:
                raise BedSkip("bed key distant from target after retry")

            sha = hashlib.sha256(open(bed_wav, "rb").read()).hexdigest()
            storage.upload_file(bed_wav, blob_key(user_id, project_id, sha),
                                content_type="audio/wav")
            ref = "bed:%s" % block["block_id"]  # INTERFACE.md §4 naming
            block["bed"] = {"ref": ref}
            contract.setdefault("generated_refs", {})[ref] = {
                "content_hash": sha,
                "seconds": round(gap_frames / float(sr), 6),
                "seed": seed,
                "model": model_id,
                "seam_block_id": block["block_id"],
            }
            fulfilled += 1
            logger.info("seam_bed %s: bed fulfilled (%s)", block["block_id"], sha[:12])
        except BedSkip as skip:
            logger.info("seam_bed %s: skipped — %s", block.get("block_id"), skip)
        except Exception:  # noqa: BLE001
            logger.warning("seam_bed %s: failed — seam renders as today",
                           block.get("block_id"), exc_info=True)
    if fulfilled:
        logger.info("seam_bed: %d/%d beds fulfilled", fulfilled, len(blends))
    return contract
