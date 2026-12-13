"""
Contract compiler: pure lowering of an arrangement/0 contract to an ordered
list of sas-audio-tool invocations. No I/O, no subprocess — fully unit-testable
and deterministic (versioned with the gateway as orchestrator_version).

Musical time convention: all beat quantities are QUARTER NOTES (the engine's
qnPerBar convention: qn_per_bar = N * 4 / D), matching sas-audio-tool
trim-range's --bpm beat math. Frame boundaries use js_round (floor(x + 0.5))
— the same rounding the C++ mix command and the TS reference use.

Plan step shapes:
  {"op": "trim-range", "input", "output", "bpm", "start_beat", "duration_beats"[, "reverse"]}
  {"op": "mix", "spec": {...}, "output"}          # spec per cmd_mix.cpp
  {"op": "concat", "inputs": [...], "output"}
  {"op": "filter-sweep", "input", "output", "type", "start_hz", "end_hz", "curve"}
  {"op": "tape-stop", "input", "output", "span_seconds", "curve"}
  {"op": "normalize", "input", "output", "target_lufs"}
  {"op": "limit", "input", "output", "threshold_db"}

Empty blocks: a block whose lowering produces NO mix inputs (a lane-less
blend whose AI bed was refused — brostep 2026-08-28) compiles to a
deterministic SILENT block (one gain-0 input, the trick seam_bed uses for
its gap) instead of an empty spec that sas-audio-tool rejects with
SPEC_ERROR and fails the whole draft. The plan lists them in
"silent_blocks" so the worker can say so out loud.

Treatments (brain-0.6.0): section blocks may carry
  treatments: [{stem_ref, bar (1-based block-local), type, params}]
Each treatment REPLACES that lane's plain audio for its bar (sweeps: bar
range) — the lane's untreated audio is emitted as spans around the carved
bars, and the treatment's own steps fill the hole. Contracts WITHOUT
treatments compile to byte-identical plans (re-render determinism).

Bar loops (2026-09-13): type "loop" carves params.bars bars (default
window_bars) and replays the stem's SOURCE window [src_bar, src_bar +
window_bars) from each repeat's downbeat — hard cuts, no render-only
envelopes, so the Ableton export's one-clip-per-repeat plays the identical
samples. Geometry: _loop_range / _loop_window, mirrored EXACTLY by sas-app's
loopRange / loopWindow (ableton-mix-export-service.ts).

Lane source offset (S-056, the Local Arranger): a section lane may carry
source_offset_beats — its loop phase in quarter notes (taken modulo the
loop) at the downbeat of its enter_bar. Absent, the phase is block-anchored
as it always was (bar n plays loop bar ((n-1) mod bars)+1); present, it
replaces that anchor and the passes continue in phase from there, wrapping
wherever the loop ends (mid-bar when the offset is off the bar grid). That is
how a guest run, or a run that carries on across a block boundary, keeps its
phase. A lane's fades are the run's own curve and span loop wraps (S-078,
D-045, for offset-free lanes too; they used to clamp to the edge pass).
Contracts without the field otherwise compile as before
(tests/fixtures/compiler_golden).
A stem's loop is its bars in its OWN meter (StemRef.time_signature, absent =
the block's), so a cross-meter guest wraps by its own length; a lane's gain_db
rides on top of mix.stem_gain_db, as a treatment's own gain_db (contract
0.3.0) does. Treatments and blends still read the stem in the block's meter
at the block-anchored phase.

Wave edits (contract 0.6.0, S-103): a lane's fade_in_curve / fade_out_curve
choose the fade shape (equalPower default, linear, exponential, sCurve; 17
breakpoints as ever), and gain_points [{beat, db}] (block-relative) add a dB
envelope — linear in dB between points, the ends held, on top of gain_db. A
lane run with gain_points has ONE product envelope (fade × envelope,
_run_envelope) whose breakpoints are the run's start/end, the run's fade
breakpoints, the gain points and k/16 of each changing dB segment (so it
plays linear in dB); each plain read carries its slice (_clip_env), each
treatment inside the run multiplies in the slice over its bars (D-050), and
a J14 tail rings on at the end level. A FADED lane with a treatment inside
its run takes the same run model (fades only, 0 dB) — treatments follow the
run's fades, and the plain reads keep one continuous fade around them
(D-045 moved those renders). Every other lane compiles exactly as before.

Mute / solo (S-170, D-071, contract 0.8.0): mix.stem_muted names the stems
the desktop's track mute / solo silence. Every input of those stems — section
lanes and their J14 tails, blend lanes, treatments, asset placements — gets
gain 0; the plan is otherwise identical (no step, path, offset or envelope
moves). Absent or empty = byte-identical plans.

Run edges (J14): a StemRef may carry sidecars `cold` / `tail`
({content_hash, frames}); its own file is then the CYCLIC render (its tail
wrapped into bar 1, as live looping sounds). A section lane RUN (a span)
plays COLD from its start to its first pass seam, then cyclic — unless it
butt-joins the same stem's run that reached the previous section's end with
no fades at the join, which it carries on. A run ending exactly on a pass
seam that nothing carries on rings its TAIL from its end (lane gain + pan, no
envelope), summed over whatever follows and spilling across blocks; a lane
fade-out silences it, a blend block resets carrying, the song's end cuts it.
Mirrors the contract package's planGeometry (entry/exit/continues). Stems
without sidecars compile exactly as before.

Beat-resolution regions (S-373, contract 0.12.0): a section lane may carry
enter_inset_beats / exit_inset_beats — it starts that many quarter notes
after enter_bar's downbeat and stops that many before its exclusive end
(exit_bar's downbeat, or the block's end). enter_bar / exit_bar stay the
COVERING whole bars and source_offset_beats the phase at enter_bar's
downbeat, so the span is [(enter_bar − 1)·qpb + enter_inset, end·qpb −
exit_inset) and its first read starts at phase offset + enter_inset. Any
inset takes the offset path of lane_segments. Around carved bars the enter
inset rides only on the span starting at enter_bar and the exit inset only
on the one ending at the audible end; a J14 carry-on needs no enter inset on
the next lane and no exit inset on the previous; a run envelope spans the
inset edges. Treatments keep their whole bars. Inset-free lanes (every
lowering before 0.12.0) compile byte-identically.
"""
import hashlib
import math
import re
from typing import Any, Dict, List, NamedTuple, Optional, Sequence, Set, Tuple

ENV_POINTS = 16  # segments per fade curve (17 breakpoints)
BLOCK_HEADROOM_DB = -6.0

# Treatments whose range spans multiple bars (params.bars).
_SWEEP_TYPES = ("hp_sweep", "lp_sweep")

# Mix-asset placements (brain-0.11.0): ADDITIVE one-shot palette stems.
# asset_hit / asset_shot are start-anchored at their bar; asset_riser is
# END-anchored (it resolves exactly at the end of its bar — on blends, at
# the arrival downbeat by block geometry).
_ASSET_TYPES = ("asset_hit", "asset_riser", "asset_shot")

# Bar loops (2026-09-13): the lane replays a short SOURCE window — one or two
# bars from a downbeat — across a bar range instead of playing through.
_LOOP_TYPE = "loop"

# Treatments that REPLACE their lane's plain audio for their bar(s). A
# WHITELIST on purpose: anything else (additive overlays, asset placements,
# and any future type an old compiler doesn't know) must never punch a hole
# in the lane it references.
_CARVING_TYPES = (
    "fill_roll8", "fill_roll16", "fill_accel", "stutter", "reverse_bar",
    "gap", "hp_sweep", "lp_sweep", "tape_stop", _LOOP_TYPE,
)


# S-172: work-file names are built from ids a user controls (stem refs, block
# ids, treatment types). Only a filesystem-safe id is used verbatim; anything
# else — a '/', '..', whitespace, non-ASCII, or > 100 chars (keeping every
# file name well under the 255-byte limit) — becomes a stable hash. Real ids
# are safe, so their plans are byte-identical.
_FS_SAFE = re.compile(r"^[A-Za-z0-9_.:-]{1,100}$")


def fs_name(value: Any) -> str:
    text = str(value)
    if _FS_SAFE.match(text) and ".." not in text:
        return text
    return "h" + hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]


def js_round(x: float) -> int:
    return int(math.floor(x + 0.5))


def qn_per_bar(time_signature: str) -> float:
    try:
        num_s, den_s = time_signature.split("/")
        num, den = int(num_s), int(den_s)
    except (ValueError, AttributeError):
        return 4.0
    if num <= 0 or den <= 0:
        return 4.0
    return num * 4.0 / den


# Fade shapes (contract 0.6.0, S-103): the gain at t ∈ [0, 1], in and out.
FADE_CURVES = ("equalPower", "linear", "exponential", "sCurve")


def _fade_gain(t: float, shape: str, curve: str) -> float:
    rising = shape == "in"
    if curve == "linear":
        return t if rising else 1.0 - t
    if curve == "exponential":
        return t ** 3 if rising else (1.0 - t) ** 3
    if curve == "sCurve":
        return (1.0 - math.cos(t * math.pi)) / 2.0 if rising else (1.0 + math.cos(t * math.pi)) / 2.0
    # equalPower — today's, and the fallback for a name a newer contract adds
    return math.sin(t * math.pi / 2.0) if rising else math.cos(t * math.pi / 2.0)


def _env(start_frame: int, end_frame: int, shape: str,
         curve: str = "equalPower") -> List[Dict[str, Any]]:
    """A fade sampled into 17 linear breakpoints (k/16) on the mix timeline.
    shape: 'in' rising / 'out' falling; curve: equalPower (sin/cos of tπ/2,
    the default), linear, exponential (t³), sCurve ((1∓cos tπ)/2)."""
    points = []
    for k in range(ENV_POINTS + 1):
        t = k / ENV_POINTS
        gain = _fade_gain(t, shape, curve)
        points.append(
            {
                "frame": js_round(start_frame + t * (end_frame - start_frame)),
                "gain": round(gain, 6),
            }
        )
    return points


def _declick_env(offset: int, frames: int, ramp: int) -> List[Dict[str, Any]]:
    """4-point de-click envelope (the proven stutter_roll shape)."""
    return [
        {"frame": offset, "gain": 0.0},
        {"frame": offset + ramp, "gain": 1.0},
        {"frame": offset + frames - ramp, "gain": 1.0},
        {"frame": offset + frames, "gain": 0.0},
    ]


def _lin_gain(db: float) -> float:
    return round(10.0 ** (db / 20.0), 6)


def _loop_range(t: Dict[str, Any], length_bars: int) -> Optional[Tuple[int, int]]:
    """Block-local bars a loop REPLACES: [bar, bar + bars - 1] clamped to the
    block (params.bars defaults to window_bars, then 1); None when the loop
    starts outside the block."""
    params = t.get("params") or {}
    start = int(t["bar"])
    count = max(1, int(params.get("bars", params.get("window_bars", 1))))
    end = min(start + count - 1, int(length_bars))
    if start < 1 or start > end:
        return None
    return start, end


def _loop_window(t: Dict[str, Any], stem_bars: int) -> Tuple[int, int]:
    """(window_bars, src_bar) a loop replays: window_bars (default 1) clamped
    to the stem's loop; src_bar (default: the in-phase source bar of `bar`)
    clamped so the window never runs past the stem's end."""
    params = t.get("params") or {}
    window = max(1, min(int(params.get("window_bars", 1)), stem_bars))
    in_phase = (int(t["bar"]) - 1) % stem_bars + 1
    src = max(1, min(int(params.get("src_bar", in_phase)), stem_bars - window + 1))
    return window, src


def _carved_bars(block: Dict[str, Any]) -> Dict[str, Set[int]]:
    """stem_ref → block-local bars whose plain audio is REPLACED by a
    treatment. Sweeps and loops carve their whole range; everything else
    one bar."""
    carved: Dict[str, Set[int]] = {}
    for t in block.get("treatments") or []:
        if t.get("type") not in _CARVING_TYPES:
            continue  # additive/unknown — the lane keeps its plain audio
        if t.get("type") == _LOOP_TYPE:
            span = _loop_range(t, int(block.get("length_bars") or 0))
            if span is None:
                continue  # outside the block — nothing plays, nothing carved
            start, end = span
        else:
            bars = 1
            if t.get("type") in _SWEEP_TYPES:
                bars = max(1, int((t.get("params") or {}).get("bars", 1)))
            start = int(t["bar"])
            end = start + bars - 1
        target = carved.setdefault(t["stem_ref"], set())
        for b in range(start, end + 1):
            target.add(b)
    return carved


def _spans(enter_bar: int, audible_end: int, carved: Sequence[int]) -> List[Tuple[int, int]]:
    """Maximal untreated runs of [enter_bar, audible_end] (inclusive).
    carved must be sorted and within range; empty → [(enter, end)]."""
    if not carved:
        return [(enter_bar, audible_end)]
    spans: List[Tuple[int, int]] = []
    cursor = enter_bar
    for b in carved:
        if b > cursor:
            spans.append((cursor, b - 1))
        cursor = b + 1
    if cursor <= audible_end:
        spans.append((cursor, audible_end))
    return spans


# Beat arithmetic below this is float noise, not music (a 1/960-qn tick is ~1e-3).
_PHASE_EPS = 1e-9


class Segment(NamedTuple):
    """One contiguous read of a lane's stem, in quarter notes: it plays source
    [src_qn, src_qn + dur_qn) at block time start_qn. full = the whole loop
    from its start, so the stem file plays untrimmed. tag names its work file."""
    start_qn: float
    src_qn: float
    dur_qn: float
    full: bool
    tag: str


def source_offset(lane: Dict[str, Any]) -> Optional[float]:
    """The lane's source_offset_beats, or None when absent (JSON null too)."""
    raw = lane.get("source_offset_beats")
    if raw is None:
        return None
    value = float(raw)
    if not math.isfinite(value):
        raise ValueError(f"lane {lane.get('stem_ref')}: source_offset_beats must be finite")
    return value


def lane_inset(raw: Any) -> float:
    """A lane's enter_inset_beats / exit_inset_beats (S-373): quarter notes,
    absent / null / negative / not a number = 0 — planGeometry's
    Math.max(0, Number(x ?? 0)) || 0."""
    if raw is None:
        return 0.0
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return 0.0
    return value if value > 0 else 0.0  # NaN compares False: 0


def stem_qpb(ref: Dict[str, Any], block_qpb: float) -> float:
    """Quarter notes per bar of the stem's OWN meter (StemRef.time_signature,
    its home scene's); absent = the block's, as every draft before it."""
    ts = ref.get("time_signature")
    return qn_per_bar(ts) if ts else block_qpb


def lane_segments(
    span_enter: int,
    span_end: int,
    *,
    enter_bar: int,
    loop_bars: int,
    qpb: float,
    source_offset_beats: Optional[float] = None,
    loop_qpb: Optional[float] = None,
    start_inset: float = 0.0,
    end_inset: float = 0.0,
) -> List[Segment]:
    """In-phase stem reads for block bars [span_enter, span_end] (inclusive)
    of a lane entering at enter_bar, split wherever the loop wraps. qpb is the
    block's quarter notes per bar; loop_qpb the stem's own (StemRef
    time_signature), when it differs.

    Without an offset (same meter) the phase is block-anchored and the reads
    are the legacy per-pass pieces (float expressions kept verbatim, so old
    plans stay byte-identical). With one, the phase at enter_bar's downbeat is
    the offset mod the loop, and time runs on from there through carves and
    wraps. A cross-meter stem without one takes the implicit block anchor,
    (enter_bar - 1) × qpb mod its loop, on that same beat path.

    start_inset / end_inset (S-373, contract 0.12.0): the span starts / ends
    that many quarter notes inside its first / last bar — a lane edited at
    beat resolution. Any inset takes the offset path (the phase at the span's
    first beat is the downbeat's plus the inset), as planGeometry's
    laneSegments does."""
    cross_meter = loop_qpb is not None and loop_qpb != qpb
    if source_offset_beats is None and not cross_meter and not start_inset and not end_inset:
        segments: List[Segment] = []
        for p in range((span_enter - 1) // loop_bars, (span_end - 1) // loop_bars + 1):
            pass_start = p * loop_bars + 1
            seg_start = max(pass_start, span_enter)
            seg_bars = min((p + 1) * loop_bars, span_end) - seg_start + 1
            src_bar_offset = seg_start - pass_start
            segments.append(Segment(
                start_qn=(seg_start - 1) * qpb,
                src_qn=src_bar_offset * qpb,
                dur_qn=seg_bars * qpb,
                full=seg_bars == loop_bars and src_bar_offset == 0,
                tag=f"p{p}",
            ))
        return segments

    loop_qn = loop_bars * (loop_qpb if cross_meter else qpb)
    if source_offset_beats is None:
        source_offset_beats = (enter_bar - 1) * qpb
    if not math.isfinite(source_offset_beats):
        raise ValueError("source_offset_beats must be finite")

    def _wrap(phase: float) -> float:
        phase %= loop_qn
        return 0.0 if phase < _PHASE_EPS or loop_qn - phase < _PHASE_EPS else phase

    start = (span_enter - 1) * qpb + start_inset
    end = span_end * qpb - end_inset
    phase = _wrap(source_offset_beats + (span_enter - enter_bar) * qpb + start_inset)
    # Every read after the first starts a fresh pass at a wrap; place each
    # from the first wrap rather than accumulating durations.
    first_wrap = start + (loop_qn - phase)
    segments = []
    k = 0
    while True:
        t = start if k == 0 else first_wrap + (k - 1) * loop_qn
        if end - t <= _PHASE_EPS:
            return segments
        src = phase if k == 0 else 0.0
        dur = min(loop_qn - src, end - t)
        segments.append(Segment(
            start_qn=t,
            src_qn=src,
            dur_qn=dur,
            full=src == 0.0 and abs(dur - loop_qn) < _PHASE_EPS,
            tag=f"o{k}",
        ))
        k += 1


class _Sidecars(NamedTuple):
    cold: Optional[str]                   # local path of the COLD render
    tail: Optional[Tuple[str, int]]       # (local path, frames) of the TAIL


def _sidecar_hash(ref: Dict[str, Any], edge: str) -> Optional[str]:
    side = ref.get(edge)
    sha = side.get("content_hash") if isinstance(side, dict) else None
    return sha if isinstance(sha, str) and sha else None


def contract_blob_hashes(contract: Dict[str, Any]) -> List[str]:
    """Every blob a contract renders from: stems, their J14 sidecars, and
    generated refs (AI beds). Sorted, for deterministic downloads."""
    hashes: Set[str] = set()
    for ref in (contract.get("stem_refs") or {}).values():
        hashes.add(ref["content_hash"])
        for edge in ("cold", "tail"):
            sha = _sidecar_hash(ref, edge)
            if sha:
                hashes.add(sha)
    for gen in (contract.get("generated_refs") or {}).values():
        hashes.add(gen["content_hash"])
    return sorted(hashes)


def _sidecars(ref: Dict[str, Any], blob_paths: Dict[str, str]) -> Optional[_Sidecars]:
    cold, tail = _sidecar_hash(ref, "cold"), _sidecar_hash(ref, "tail")
    if not cold and not tail:
        return None
    tail_frames = int((ref.get("tail") or {}).get("frames") or 0) if tail else 0
    return _Sidecars(
        cold=blob_paths[cold] if cold else None,
        tail=(blob_paths[tail], tail_frames) if tail and tail_frames > 0 else None,
    )


def _on_seam(src_qn: float, length_qn: float, loop_qn: float) -> bool:
    """A run from source phase src_qn lasting length_qn ends on a pass seam."""
    phase = (src_qn + length_qn) % loop_qn
    return phase < _PHASE_EPS or loop_qn - phase < _PHASE_EPS


class _RunEdges:
    """J14 state carried from one block to the next."""

    def __init__(self) -> None:
        # stem refs whose sidecar run reached the previous SECTION's end with
        # no fade-out: a butt join at the next section's bar 1 carries it on.
        self.carrying: Set[str] = set()
        # of those, the ones that ended on a seam: ring a tail unless carried on.
        self.end_tails: Dict[str, Dict[str, Any]] = {}
        # tails still ringing past the previous block's end.
        self.spills: List[Dict[str, Any]] = []


def _eval_env(points: List[Dict[str, Any]], frame: int) -> float:
    """An envelope's gain at `frame`, EXACTLY as sas-audio-tool's mix
    evaluates it (cmd_mix.cpp EnvCursor): piecewise linear, held before the
    first and after the last breakpoint; at repeated frames the later wins."""
    if not points:
        return 1.0
    if frame <= points[0]["frame"]:
        return points[0]["gain"]
    idx = 0
    while idx + 1 < len(points) and points[idx + 1]["frame"] <= frame:
        idx += 1
    if idx + 1 >= len(points):
        return points[-1]["gain"]
    a, b = points[idx], points[idx + 1]
    if b["frame"] == a["frame"]:
        return b["gain"]
    t = (frame - a["frame"]) / (b["frame"] - a["frame"])
    return a["gain"] + (b["gain"] - a["gain"]) * t


def _gain_curve(gain_points: Sequence[Dict[str, Any]], frames_per_qn: float) -> List[Tuple[int, float]]:
    """A lane's gain_points as (block frame, dB), in beat order."""
    return [(js_round(float(p["beat"]) * frames_per_qn), float(p["db"])) for p in gain_points]


def _db_at(curve: List[Tuple[int, float]], frame: int) -> float:
    """dB at a frame: linear between points, the first/last held beyond."""
    pts = [{"frame": f, "gain": db} for f, db in curve]
    return _eval_env(pts, frame)


def _run_envelope(
    run_start: int,
    run_end: int,
    fade_in_qn: float,
    fade_out_qn: float,
    frames_per_qn: float,
    fade_in_curve: str,
    fade_out_curve: str,
    gain_curve: List[Tuple[int, float]],
) -> List[Dict[str, Any]]:
    """A lane run's product envelope (S-103) on the block's mix timeline
    (gain_curve empty = fades only, 0 dB):
    breakpoints at the run's start and end, each fade breakpoint (the run's
    own fades, clamped to the run; fade-in points at or after the fade-out's
    start dropped, as ever), each gain point and k/16 of every CHANGING dB
    segment inside the run — the mix is linear in gain between breakpoints,
    so that plays linear in dB — valued fade(frame) × 10^(dB(frame)/20), 6 dp."""
    length = run_end - run_start
    in_pts: List[Dict[str, Any]] = []
    out_pts: List[Dict[str, Any]] = []
    if fade_in_qn > 0:
        in_pts = _env(run_start, run_start + min(js_round(fade_in_qn * frames_per_qn), length),
                      "in", fade_in_curve)
    if fade_out_qn > 0:
        out_pts = _env(run_end - min(js_round(fade_out_qn * frames_per_qn), length), run_end,
                       "out", fade_out_curve)
    fades = [pt for pt in in_pts if not out_pts or pt["frame"] < out_pts[0]["frame"]] + out_pts
    frames = {run_start, run_end} | {pt["frame"] for pt in fades} | {f for f, _db in gain_curve}
    for (f0, db0), (f1, db1) in zip(gain_curve, gain_curve[1:]):
        if db0 != db1 and f1 > f0:
            frames |= {js_round(f0 + k / ENV_POINTS * (f1 - f0)) for k in range(ENV_POINTS + 1)}

    def level(f: int) -> float:
        db = _db_at(gain_curve, f) if gain_curve else 0.0  # no gain points = 0 dB
        return round(_eval_env(fades, f) * 10.0 ** (db / 20.0), 6)

    return [{"frame": f, "gain": level(f)} for f in sorted(x for x in frames if run_start <= x <= run_end)]


def _clip_env(points: List[Dict[str, Any]], start: int, end: int) -> List[Dict[str, Any]]:
    """An envelope's slice over [start, end]: its value at both ends (6 dp)
    and every breakpoint strictly between. Outside, the mix holds the ends."""
    out = [{"frame": start, "gain": round(_eval_env(points, start), 6)}]
    out += [dict(p) for p in points if start < p["frame"] < end]
    if end > start:
        out.append({"frame": end, "gain": round(_eval_env(points, end), 6)})
    return out


def _mul_env(own: Optional[List[Dict[str, Any]]], lane: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """An input's own envelope (or none) × a lane envelope slice: sampled at
    the union of their breakpoints, 6 dp."""
    if not own:
        return lane
    frames = sorted({p["frame"] for p in own} | {p["frame"] for p in lane})
    return [{"frame": f, "gain": round(_eval_env(own, f) * _eval_env(lane, f), 6)} for f in frames]


def _treatment_bars(t: Dict[str, Any], length_bars: int) -> Optional[Tuple[int, int]]:
    """Block-local bars a treatment covers (whether or not it carves): a
    loop its range, a sweep params.bars, anything else its bar."""
    if t.get("type") == _LOOP_TYPE:
        return _loop_range(t, length_bars)
    start = int(t["bar"])
    count = 1
    if t.get("type") in _SWEEP_TYPES:
        count = max(1, int((t.get("params") or {}).get("bars", 1)))
    return start, start + count - 1


def _fade_pieces(
    placed: List[Tuple[Dict[str, Any], Segment, int, int]],
    fade_in_qn: float,
    fade_out_qn: float,
    frames_per_qn: float,
    fade_in_curve: str = "equalPower",
    fade_out_curve: str = "equalPower",
) -> None:
    """Attach a span's fade envelopes to its placed reads (input, segment,
    offset_frames, seg_frames), in play order. Each fade is the span's own
    curve (fade_*_curve, S-103), clamped to the span, on every read it
    touches — it runs across loop wraps (S-078). (A lane with gain_points
    takes _run_envelope instead.)"""
    if not placed:
        return
    _, first_seg, span_start, _first_frames = placed[0]
    _, last_seg, last_off, last_frames = placed[-1]
    span_end = last_off + last_frames
    in_pts: List[Dict[str, Any]] = []
    out_pts: List[Dict[str, Any]] = []
    if fade_in_qn > 0:
        fade = min(js_round(fade_in_qn * frames_per_qn), span_end - span_start)
        in_pts = _env(span_start, span_start + fade, "in", fade_in_curve)
    if fade_out_qn > 0:
        fade = min(js_round(fade_out_qn * frames_per_qn), span_end - span_start)
        out_pts = _env(span_end - fade, span_end, "out", fade_out_curve)
    span_start_qn = first_seg.start_qn
    span_end_qn = last_seg.start_qn + last_seg.dur_qn
    for inp, seg, _off, _frames in placed:
        takes_in = bool(in_pts) and seg.start_qn - span_start_qn < fade_in_qn
        takes_out = bool(out_pts) and span_end_qn - (seg.start_qn + seg.dur_qn) < fade_out_qn
        env_points: List[Dict[str, Any]] = list(in_pts) if takes_in else []
        if takes_out:
            if env_points:
                out_start = out_pts[0]["frame"]
                env_points = [pt for pt in env_points if pt["frame"] < out_start]
            env_points += out_pts
        if env_points:
            inp["envelope"] = env_points


def compile_render_plan(
    contract: Dict[str, Any], blob_paths: Dict[str, str], work_dir: str
) -> Dict[str, Any]:
    """contract + {content_hash: local wav path} → ordered step plan."""
    sr = int(contract["sample_rate"])
    bpm = float(contract["project_bpm"])
    stem_refs = contract["stem_refs"]
    stem_gain_db = contract.get("mix", {}).get("stem_gain_db", {})
    # The desktop's track mute / solo (S-170, contract 0.8.0): gain 0 on every
    # input of these stems — lanes and their tails, blends, treatments, assets.
    stem_muted = set(contract.get("mix", {}).get("stem_muted") or [])
    # Balance-law pan per layer (brain-0.9.1+): stems freeze pan-neutral;
    # the artist's pan re-applies here. Absent/zero → no "pan" key on the
    # input → old plans stay byte-identical.
    stem_pan = contract.get("mix", {}).get("stem_pan", {})

    def _with_pan(inp, ref_id):
        pan = float(stem_pan.get(ref_id, 0.0))
        if pan:
            inp["pan"] = pan
        return inp
    master_cfg = contract.get("mix", {}).get("master", {})
    frames_per_qn = sr * 60.0 / bpm

    steps: List[Dict[str, Any]] = []
    block_wavs: List[str] = []
    silent_blocks: List[str] = []
    total_frames = 0
    # Any real blob works as the silent carrier (gain 0); pick by sorted ref
    # id so the plan stays deterministic across dict orderings.
    silent_carrier = (
        blob_paths[stem_refs[sorted(stem_refs)[0]]["content_hash"]] if stem_refs else None
    )
    edges = _RunEdges()
    sidecars = {ref_id: _sidecars(ref, blob_paths) for ref_id, ref in stem_refs.items()}

    for block in contract["blocks"]:
        block_id = block["block_id"]
        block_tag = fs_name(block_id)  # S-172: the only form a path may use
        qpb = qn_per_bar(block.get("time_signature", "4/4"))
        length_frames = js_round(block["length_bars"] * qpb * frames_per_qn)
        inputs: List[Dict[str, Any]] = []
        # J14 bookkeeping for this block (all empty unless a stem has sidecars).
        carried: Set[str] = set()
        reaching_end: Dict[str, Optional[Dict[str, Any]]] = {}
        block_tails: List[Tuple[int, Dict[str, Any]]] = []

        if block["kind"] == "section":
            length_bars = int(block["length_bars"])
            carved_by_ref = _carved_bars(block)
            # Literal lowering (the Local Arranger) emits one lane per on-run,
            # so a stem can own several lanes of a block. Its first lane keeps
            # the original work-file names; later ones get _l<n>.
            lanes_seen: Dict[str, int] = {}
            # stem_ref → [(enter_bar, audible_end, run envelope)] of lanes on
            # the run model: their treatments follow the run (S-103).
            lane_envs: Dict[str, List[Tuple[int, int, List[Dict[str, Any]]]]] = {}
            for lane in block["lanes"]:
                ref = stem_refs[lane["stem_ref"]]
                stem_path = blob_paths[ref["content_hash"]]
                bars = int(ref["bars"])
                gain_db = float(stem_gain_db.get(lane["stem_ref"], 0.0))
                if lane.get("gain_db") is not None:
                    gain_db += float(lane["gain_db"])  # this lane only (a variant's layer gain)
                gain = 0.0 if lane["stem_ref"] in stem_muted else _lin_gain(gain_db)
                fade_in_qn = float(lane.get("fade_in_beats", 0.0))
                fade_out_qn = float(lane.get("fade_out_beats", 0.0))
                offset_beats = source_offset(lane)
                loop_qpb = stem_qpb(ref, qpb)
                # S-103: the lane's gain envelope (block-relative beats, dB).
                gain_curve = _gain_curve(lane["gain_points"], frames_per_qn) if lane.get("gain_points") else None
                nth = lanes_seen.get(lane["stem_ref"], 0)
                lanes_seen[lane["stem_ref"]] = nth + 1
                lane_tag = fs_name(lane["stem_ref"]) if nth == 0 else f"{fs_name(lane['stem_ref'])}_l{nth}"
                enter_bar = max(1, int(lane.get("enter_bar", 1)))
                exit_raw = lane.get("exit_bar")
                # Audible span [enter_bar, audible_end] inclusive; exit_bar is
                # the first bar NOT played. Partial passes chop the stem
                # IN-PHASE (block-anchored: source bar == timeline bar within
                # the loop; offset lanes: the lane's own phase), so mid-loop
                # entries/exits stay phase-continuous.
                audible_end = min(
                    length_bars, (int(exit_raw) - 1) if exit_raw else length_bars
                )
                if audible_end < enter_bar:
                    continue
                # Sub-bar edges (S-373, contract 0.12.0): the lane starts /
                # stops this many quarter notes inside its first / last
                # covering bar (an exit_bar past the block's end is clipped
                # there: no exit inset). Absent = 0: every older lane.
                enter_inset = lane_inset(lane.get("enter_inset_beats"))
                exit_inset = (lane_inset(lane.get("exit_inset_beats"))
                              if not exit_raw or int(exit_raw) - 1 <= length_bars else 0.0)
                if (audible_end * qpb - exit_inset
                        - ((enter_bar - 1) * qpb + enter_inset)) <= _PHASE_EPS:
                    continue
                # The RUN model (S-103): a lane with gain_points, or with a
                # fade and a treatment inside its run (mgmt, D-045 — the
                # treatment follows the run's fade, and the plain reads keep
                # one continuous fade around it). Otherwise the legacy
                # per-span fades, byte-identical.
                treated = any(
                    t.get("stem_ref") == lane["stem_ref"] and enter_bar <= int(t["bar"]) <= audible_end
                    for t in block.get("treatments") or []
                )
                run_env: Optional[List[Dict[str, Any]]] = None
                if gain_curve or (treated and (fade_in_qn > 0 or fade_out_qn > 0)):
                    run_env = _run_envelope(
                        js_round(((enter_bar - 1) * qpb + enter_inset) * frames_per_qn),
                        js_round((audible_end * qpb - exit_inset) * frames_per_qn),
                        fade_in_qn, fade_out_qn, frames_per_qn,
                        lane.get("fade_in_curve") or "equalPower",
                        lane.get("fade_out_curve") or "equalPower",
                        gain_curve or [],
                    )
                    lane_envs.setdefault(lane["stem_ref"], []).append((enter_bar, audible_end, run_env))
                lane_carved = sorted(
                    b
                    for b in carved_by_ref.get(lane["stem_ref"], ())
                    if enter_bar <= b <= audible_end
                )
                spans = _spans(enter_bar, audible_end, lane_carved)
                for si, (span_enter, span_end) in enumerate(spans):
                    # Insets ride on the span holding the lane's own edge: the
                    # enter inset on the span starting at enter_bar, the exit
                    # inset on the one ending at the audible end (a carved
                    # edge bar is the treatment's whole bar, D-163).
                    start_inset = enter_inset if span_enter == enter_bar else 0.0
                    end_inset = exit_inset if span_end == audible_end else 0.0
                    span_qn = (span_end - span_enter + 1) * qpb - start_inset - end_inset
                    if span_qn <= _PHASE_EPS:
                        continue
                    # Edge fades migrate: fade-in only on the span that starts
                    # at the lane's original entry; fade-out only on the span
                    # ending at its original audible end. Interior carve edges
                    # get no fades — the treatment's own de-click covers them.
                    span_fade_in = fade_in_qn if span_enter == enter_bar else 0.0
                    span_fade_out = fade_out_qn if span_end == audible_end else 0.0
                    # Untreated lanes take the ORIGINAL work-file names —
                    # byte-identical plans for treatment-free contracts.
                    suffix = "" if not lane_carved else f"_s{si}"
                    edge = sidecars.get(lane["stem_ref"])
                    cold_entry = False
                    if edge is not None:
                        # A butt join only: a lane entering off the downbeat
                        # (enter inset) starts cold.
                        if (span_enter == 1 and not start_inset and not span_fade_in > 0
                                and lane["stem_ref"] in edges.carrying):
                            edges.carrying.discard(lane["stem_ref"])
                            carried.add(lane["stem_ref"])  # carried on: steady state
                        else:
                            cold_entry = edge.cold is not None
                    placed: List[Tuple[Dict[str, Any], Segment, int, int]] = []
                    segments = lane_segments(
                        span_enter, span_end, enter_bar=enter_bar, loop_bars=bars,
                        qpb=qpb, source_offset_beats=offset_beats, loop_qpb=loop_qpb,
                        start_inset=start_inset, end_inset=end_inset,
                    )
                    for k, seg in enumerate(segments):
                        source = edge.cold if cold_entry and k == 0 else stem_path
                        if seg.full:
                            seg_path = source
                        else:
                            cold_tag = "_cold" if source != stem_path else ""
                            seg_path = (
                                f"{work_dir}/{block_tag}_{lane_tag}{suffix}_{seg.tag}{cold_tag}.wav"
                            )
                            steps.append(
                                {
                                    "op": "trim-range",
                                    "input": source,
                                    "output": seg_path,
                                    "bpm": bpm,
                                    "start_beat": round(seg.src_qn, 6),
                                    "duration_beats": round(seg.dur_qn, 6),
                                }
                            )
                        inp: Dict[str, Any] = {
                            "path": seg_path,
                            "offset_frames": js_round(seg.start_qn * frames_per_qn),
                            "gain": gain,
                        }
                        placed.append(
                            (inp, seg, inp["offset_frames"], js_round(seg.dur_qn * frames_per_qn))
                        )
                    if run_env is not None:
                        # Each read carries the run envelope's slice over its
                        # own extent: the plan grows with the envelope plus
                        # the reads, never their product.
                        for inp, _seg, off, n_frames in placed:
                            inp["envelope"] = _clip_env(run_env, off, off + n_frames)
                    else:
                        _fade_pieces(placed, span_fade_in, span_fade_out, frames_per_qn,
                                     lane.get("fade_in_curve") or "equalPower",
                                     lane.get("fade_out_curve") or "equalPower")
                    for inp, _seg, _off, _frames in placed:
                        inputs.append(_with_pan(inp, lane["stem_ref"]))
                    if edge is None or not segments:
                        continue
                    tail = None
                    if (edge.tail is not None and not span_fade_out > 0 and _on_seam(
                            segments[0].src_qn, span_qn, bars * loop_qpb)):
                        tail_gain = gain
                        if gain_curve:  # rings on at the gain envelope's level at the run's end
                            _l, _s, end_off, end_frames = placed[-1]
                            tail_gain = round(gain * 10.0 ** (_db_at(gain_curve, end_off + end_frames) / 20.0), 6)
                        tail = {"ref": lane["stem_ref"], "path": edge.tail[0],
                                "frames": edge.tail[1], "consumed": 0, "gain": tail_gain}
                    if span_end == length_bars and not end_inset and not span_fade_out > 0:
                        reaching_end[lane["stem_ref"]] = tail  # decided by the next block
                    elif tail is not None:
                        _last, _lseg, last_off, last_frames = placed[-1]
                        block_tails.append((last_off + last_frames, tail))
            _emit_treatments(
                steps=steps,
                inputs=inputs,
                block=block,
                stem_refs=stem_refs,
                blob_paths=blob_paths,
                stem_gain_db=stem_gain_db,
                stem_pan=stem_pan,
                bpm=bpm,
                sr=sr,
                qpb=qpb,
                frames_per_qn=frames_per_qn,
                work_dir=work_dir,
                lane_envs=lane_envs,
                stem_muted=stem_muted,
            )
        else:  # blend
            blend_qn = block["length_bars"] * qpb
            for lane in block["lanes"]:
                ref = stem_refs[lane["stem_ref"]]
                stem_path = blob_paths[ref["content_hash"]]
                bars = int(ref["bars"])
                # Both directions play the stem's TAIL bars: phase-continuous
                # for the outgoing loop, and the incoming loop lands on its
                # bar 1 exactly when the next section starts.
                start_qn = max(0.0, bars * qpb - blend_qn)
                gain = (0.0 if lane["stem_ref"] in stem_muted
                        else _lin_gain(float(stem_gain_db.get(lane["stem_ref"], 0.0))))
                direction = lane["direction"]
                fill = lane.get("fill") if direction == "hold" else None

                # Held lane with a seam announcement (brain-0.3.0): the body
                # plays straight but stops short of the bar line, then either
                # a stutter-roll fill (half-beat slice repeated with a
                # crescendo into the downbeat) or plain silence (gap) closes
                # the blend. blend_qn stays the same → old contracts without
                # `fill` are bit-identical.
                body_qn = blend_qn
                if fill == "stutter_roll":
                    body_qn = max(0.0, blend_qn - qpb)  # all but the last bar
                elif fill == "gap":
                    body_qn = max(0.0, blend_qn - qpb / 2.0)  # last half bar out

                chop_path = f"{work_dir}/{block_tag}_{fs_name(lane['stem_ref'])}_{fs_name(lane['direction'])}.wav"
                if body_qn > 0:
                    # A body longer than the stem LOOPS (a hold keeps playing):
                    # the tail read, then whole passes from the loop's start —
                    # planGeometry's blend passes. A body that fits is the one
                    # read it always was (same work file, same plan).
                    stem_qn = bars * qpb
                    reads: List[Tuple[float, float, float]] = []  # (at, src, dur) in qn
                    at, src = 0.0, start_qn
                    while body_qn - at > _PHASE_EPS:
                        take = min(body_qn - at, stem_qn - src)
                        reads.append((at, src, take))
                        at, src = at + take, 0.0
                    for k, (read_at, read_src, read_qn) in enumerate(reads):
                        piece = chop_path if k == 0 else (
                            f"{work_dir}/{block_tag}_{fs_name(lane['stem_ref'])}_w{k}_{fs_name(lane['direction'])}.wav"
                        )
                        steps.append(
                            {
                                "op": "trim-range",
                                "input": stem_path,
                                "output": piece,
                                "bpm": bpm,
                                "start_beat": round(read_src, 6),
                                "duration_beats": round(body_qn if len(reads) == 1 else read_qn, 6),
                            }
                        )
                        inp: Dict[str, Any] = {
                            "path": piece,
                            "offset_frames": js_round(read_at * frames_per_qn),
                            "gain": gain,
                        }
                        if direction != "hold":
                            shape = "out" if direction == "out" else "in"
                            inp["envelope"] = _env(0, length_frames, shape)
                        inputs.append(_with_pan(inp, lane["stem_ref"]))

                if fill == "stutter_roll":
                    # Half-beat slice from the downbeat of the lane's final
                    # bar, rolled across that bar into the seam. Tiny edge
                    # ramps de-click the repeats; gains rise 0.65 → 1.0.
                    slot_qn = 0.5
                    repeats = max(2, int(round(qpb / slot_qn)))
                    slice_path = f"{work_dir}/{block_tag}_{fs_name(lane['stem_ref'])}_fillsrc.wav"
                    steps.append(
                        {
                            "op": "trim-range",
                            "input": stem_path,
                            "output": slice_path,
                            "bpm": bpm,
                            # Wrapped into the loop (S-078): a stem no
                            # longer than the body would otherwise slice
                            # past its own end — a silent roll.
                            "start_beat": round((start_qn + body_qn) % (bars * qpb), 6),
                            "duration_beats": slot_qn,
                        }
                    )
                    fill_base = js_round(body_qn * frames_per_qn)
                    slot_frames = js_round(slot_qn * frames_per_qn)
                    ramp = js_round(0.005 * sr)  # 5ms de-click
                    for k in range(repeats):
                        offset = fill_base + k * slot_frames
                        crescendo = 0.65 + 0.35 * (k + 1) / repeats
                        inputs.append(_with_pan(
                            {
                                "path": slice_path,
                                "offset_frames": offset,
                                "gain": gain * crescendo,
                                "envelope": _declick_env(offset, slot_frames, ramp),
                            },
                            lane["stem_ref"],
                        ))

            # Mix-asset placements on the seam (brain-0.11.0): today only
            # asset_riser, end-anchored to the blend's end so it resolves
            # exactly at the arrival downbeat. Additive — lanes untouched.
            for t in block.get("treatments") or []:
                if t.get("type") not in _ASSET_TYPES:
                    continue
                a_ref_id = t["stem_ref"]
                a_ref = stem_refs.get(a_ref_id)
                if a_ref is None:
                    continue
                a_start = len(inputs)
                _emit_asset_treatment(
                    steps=steps,
                    inputs=inputs,
                    t=t,
                    ref=a_ref,
                    stem_path=blob_paths[a_ref["content_hash"]],
                    tag=f"{work_dir}/{block_tag}_{fs_name(a_ref_id)}_t{int(t['bar'])}_{fs_name(t['type'])}",
                    gain_base=(0.0 if a_ref_id in stem_muted
                               else _lin_gain(float(stem_gain_db.get(a_ref_id, 0.0)))),
                    block_end_qn=blend_qn,
                    bpm=bpm,
                    sr=sr,
                    qpb=qpb,
                    frames_per_qn=frames_per_qn,
                )
                a_pan = float(stem_pan.get(a_ref_id, 0.0))
                if a_pan:
                    for extra in inputs[a_start:]:
                        extra["pan"] = a_pan

            # Hybrid AI seam (Gate 0.75): the fulfilled bed blob is one plain
            # mix input spanning the whole blend — the ONLY non-percussion
            # voice. fade_ms edges are click-safety (12 ms default), never
            # musical fades; continuity comes from the inpaint conditioning.
            bed_ref = (block.get("bed") or {}).get("ref")
            if bed_ref:
                gen = (contract.get("generated_refs") or {}).get(bed_ref) or {}
                bed_sha = gen.get("content_hash")
                if bed_sha and bed_sha in blob_paths:
                    fade_ms = float((block.get("bed_request") or {}).get("fade_ms") or 12.0)
                    fade = max(1, js_round(fade_ms / 1000.0 * sr))
                    inputs.append(
                        {
                            "path": blob_paths[bed_sha],
                            "offset_frames": 0,
                            "gain": 1.0,
                            "envelope": [
                                {"frame": 0, "gain": 0.0},
                                {"frame": fade, "gain": 1.0},
                                {"frame": max(fade, length_frames - fade), "gain": 1.0},
                                {"frame": length_frames, "gain": 0.0},
                            ],
                        }
                    )

        # J14 tails: spills from earlier blocks, the previous block's end
        # tails nothing carried on, then this block's own mid-block exits.
        spills: List[Dict[str, Any]] = []
        pending = [(0, t) for t in edges.spills]
        pending += [(0, t) for r, t in sorted(edges.end_tails.items()) if r not in carried]
        pending += block_tails
        for n, (at, tail) in enumerate(pending):
            spill = _place_tail(steps, inputs, tail, at, length_frames, frames_per_qn, bpm,
                                f"{work_dir}/{block_tag}_{fs_name(tail['ref'])}_tail{n}.wav",
                                float(stem_pan.get(tail["ref"], 0.0)))
            if spill is not None:
                spills.append(spill)
        edges.spills = spills
        if block["kind"] == "section":
            edges.carrying = set(reaching_end)
            edges.end_tails = {r: t for r, t in reaching_end.items() if t is not None}
        else:  # a blend resets carrying (the section's runs already got their tails)
            edges.carrying = set()
            edges.end_tails = {}

        block_wav = f"{work_dir}/{block_tag}.wav"
        if not inputs and silent_carrier:
            silent_blocks.append(block_id)
            inputs.append({"path": silent_carrier, "offset_frames": 0, "gain": 0.0})
        steps.append(
            {
                "op": "mix",
                "spec": {
                    "mode": "sum",
                    "headroom_db": BLOCK_HEADROOM_DB,
                    "length_frames": length_frames,
                    "inputs": inputs,
                },
                "output": block_wav,
            }
        )
        block_wavs.append(block_wav)
        total_frames += length_frames

    pre_master = f"{work_dir}/arrangement.wav"
    steps.append({"op": "concat", "inputs": block_wavs, "output": pre_master})

    normalized = f"{work_dir}/normalized.wav"
    steps.append(
        {
            "op": "normalize",
            "input": pre_master,
            "output": normalized,
            "target_lufs": float(master_cfg.get("target_lufs_i", -14.0)),
        }
    )
    master = f"{work_dir}/master.wav"
    steps.append(
        {
            "op": "limit",
            "input": normalized,
            "output": master,
            "threshold_db": float(master_cfg.get("limiter_ceiling_dbfs", -1.0)),
        }
    )

    return {"steps": steps, "master_wav": master, "total_frames": total_frames,
            "sample_rate": sr, "silent_blocks": silent_blocks}


def _place_tail(
    steps: List[Dict[str, Any]],
    inputs: List[Dict[str, Any]],
    tail: Dict[str, Any],
    at: int,
    length_frames: int,
    frames_per_qn: float,
    bpm: float,
    trim_path: str,
    pan: float,
) -> Optional[Dict[str, Any]]:
    """Sum a tail (or what is left of one) into a block from frame `at`; the
    remainder past the block's end comes back as the next block's spill."""
    remaining = tail["frames"] - tail["consumed"]
    if remaining <= 0 or at >= length_frames:
        return tail if remaining > 0 and at >= length_frames else None
    if tail["consumed"] == 0:
        path = tail["path"]
    else:
        path = trim_path
        steps.append({
            "op": "trim-range",
            "input": tail["path"],
            "output": path,
            "bpm": bpm,
            "start_beat": round(tail["consumed"] / frames_per_qn, 6),
            "duration_beats": round(remaining / frames_per_qn, 6),
        })
    inp: Dict[str, Any] = {"path": path, "offset_frames": at, "gain": tail["gain"]}
    if pan:
        inp["pan"] = pan
    inputs.append(inp)
    audible = length_frames - at
    if remaining > audible:
        return {**tail, "consumed": tail["consumed"] + audible}
    return None


def _emit_asset_treatment(
    *,
    steps: List[Dict[str, Any]],
    inputs: List[Dict[str, Any]],
    t: Dict[str, Any],
    ref: Dict[str, Any],
    stem_path: str,
    tag: str,
    gain_base: float,
    block_end_qn: float,
    bpm: float,
    sr: int,
    qpb: float,
    frames_per_qn: float,
) -> None:
    """Lower ONE asset placement to a trim + additive mix input.

    The asset stem is a scene-length freeze: hit/shot audio starts at beat 0;
    riser audio ends at the stem's FINAL frame. Everything stays inside the
    block (`block_end_qn` = block length in quarter notes), so `length_frames`
    never hard-truncates mid-ring.
    """
    params = t.get("params") or {}
    ttype = t["type"]
    bar = int(t["bar"])  # 1-based, block-local
    stem_qn = float(int(ref["bars"])) * qpb
    gain = round(gain_base * _lin_gain(float(params.get("gain_db", 0.0))), 6)
    ramp = js_round(0.005 * sr)  # 5ms de-click

    if ttype == "asset_riser":
        # End-anchored: the riser's END lands at the end of its bar. The trim
        # takes the stem's TAIL K beats (where the riser audio lives); an
        # over-long riser is head-truncated — its quiet onset, correct.
        end_qn = min(float(bar) * qpb, block_end_qn)
        k_qn = min(float(params.get("beats", 8.0)), end_qn, stem_qn)
        if k_qn <= 0:
            return
        out_path = f"{tag}.wav"
        steps.append(
            {
                "op": "trim-range",
                "input": stem_path,
                "output": out_path,
                "bpm": bpm,
                "start_beat": round(stem_qn - k_qn, 6),
                "duration_beats": round(k_qn, 6),
            }
        )
        offset = js_round((end_qn - k_qn) * frames_per_qn)
        k_frames = js_round(k_qn * frames_per_qn)
        inputs.append(
            {
                "path": out_path,
                "offset_frames": offset,
                "gain": gain,
                # Head de-click only: the tail is the riser's natural end,
                # resolving INTO the downbeat — never fade it.
                "envelope": [
                    {"frame": offset, "gain": 0.0},
                    {"frame": offset + ramp, "gain": 1.0},
                    {"frame": offset + k_frames, "gain": 1.0},
                ],
            }
        )
    else:  # asset_hit / asset_shot — start-anchored at the bar's downbeat
        start_qn = (bar - 1) * qpb
        k_qn = min(float(params.get("hit_beats", 8.0)), block_end_qn - start_qn, stem_qn)
        if k_qn <= 0:
            return
        out_path = f"{tag}.wav"
        steps.append(
            {
                "op": "trim-range",
                "input": stem_path,
                "output": out_path,
                "bpm": bpm,
                "start_beat": 0.0,
                "duration_beats": round(k_qn, 6),
            }
        )
        offset = js_round(start_qn * frames_per_qn)
        k_frames = js_round(k_qn * frames_per_qn)
        inputs.append(
            {
                "path": out_path,
                "offset_frames": offset,
                "gain": gain,
                # Tail de-click only: never soften the transient attack.
                "envelope": [
                    {"frame": offset, "gain": 1.0},
                    {"frame": max(offset, offset + k_frames - ramp), "gain": 1.0},
                    {"frame": offset + k_frames, "gain": 0.0},
                ],
            }
        )


def _emit_treatments(
    *,
    steps: List[Dict[str, Any]],
    inputs: List[Dict[str, Any]],
    block: Dict[str, Any],
    stem_refs: Dict[str, Any],
    blob_paths: Dict[str, str],
    stem_gain_db: Dict[str, Any],
    stem_pan: Dict[str, Any],
    bpm: float,
    sr: int,
    qpb: float,
    frames_per_qn: float,
    work_dir: str,
    lane_envs: Optional[Dict[str, List[Tuple[int, int, List[Dict[str, Any]]]]]] = None,
    stem_muted: Optional[Set[str]] = None,
) -> None:
    """Lower a section block's treatments into steps + mix inputs. Every
    treatment sources the layer's OWN audio IN-PHASE (source bar == block bar
    mod the stem's loop length) — fills are the drums playing themselves.
    A treatment whose bar lies inside a run on the run model (gain_points,
    or a fade) plays at the run's level (S-103, D-050): every input it adds
    takes its own envelope × the run envelope's slice over its bars."""
    block_tag = fs_name(block["block_id"])  # S-172
    ramp = js_round(0.005 * sr)  # 5ms de-click
    for t in block.get("treatments") or []:
        ref_id = t["stem_ref"]
        ref = stem_refs.get(ref_id)
        if ref is None:
            continue
        stem_path = blob_paths[ref["content_hash"]]
        bars = int(ref["bars"])
        gain_db = float(stem_gain_db.get(ref_id, 0.0))
        if t.get("gain_db") is not None:
            gain_db += float(t["gain_db"])  # contract 0.3.0: a placed treatment's lane gain
        gain = 0.0 if ref_id in (stem_muted or ()) else _lin_gain(gain_db)  # S-170 mute / solo
        pan = float(stem_pan.get(ref_id, 0.0))
        params = t.get("params") or {}
        ttype = t["type"]
        bar = int(t["bar"])  # 1-based, block-local
        start_n = len(inputs)  # pan applies to every input this treatment adds
        src_beat = ((bar - 1) % bars) * qpb
        bar_off = js_round((bar - 1) * qpb * frames_per_qn)
        tag = f"{work_dir}/{block_tag}_{fs_name(ref_id)}_t{bar}_{fs_name(ttype)}"

        if ttype in _ASSET_TYPES:
            _emit_asset_treatment(
                steps=steps,
                inputs=inputs,
                t=t,
                ref=ref,
                stem_path=stem_path,
                tag=tag,
                gain_base=gain,
                block_end_qn=float(int(block["length_bars"])) * qpb,
                bpm=bpm,
                sr=sr,
                qpb=qpb,
                frames_per_qn=frames_per_qn,
            )

        elif ttype == _LOOP_TYPE:
            # Bar loop: every repeat starts on a downbeat of the carved range
            # and replays the SOURCE window; a ragged final repeat plays the
            # window's head. Hard cuts on purpose — a render-only de-click
            # would break sample parity with the Ableton export's clips.
            span = _loop_range(t, int(block["length_bars"]))
            if span is not None:
                start_bar, end_bar = span
                window, src_bar = _loop_window(t, bars)
                # One trim per DISTINCT repeat length (full window / head).
                trims: Dict[int, str] = {}
                for rep_start in range(start_bar, end_bar + 1, window):
                    rep_bars = min(window, end_bar - rep_start + 1)
                    if rep_bars not in trims:
                        trims[rep_bars] = f"{tag}_w{rep_bars}.wav"
                        steps.append(
                            {
                                "op": "trim-range",
                                "input": stem_path,
                                "output": trims[rep_bars],
                                "bpm": bpm,
                                "start_beat": round((src_bar - 1) * qpb, 6),
                                "duration_beats": round(rep_bars * qpb, 6),
                            }
                        )
                    inputs.append(
                        {
                            "path": trims[rep_bars],
                            "offset_frames": js_round((rep_start - 1) * qpb * frames_per_qn),
                            "gain": gain,
                        }
                    )

        elif ttype in ("fill_roll8", "fill_roll16", "fill_accel", "stutter"):
            # slots: (slot_qn, source_beat_within_bar) in playback order.
            slots: List[Tuple[float, float]] = []
            if ttype == "fill_roll8":
                slot_qn = qpb / 8.0
                slots = [(slot_qn, (k // 2) * (qpb / 4.0)) for k in range(8)]
            elif ttype == "fill_roll16":
                slot_qn = qpb / 16.0
                slots = [(slot_qn, (k // 4) * (qpb / 4.0)) for k in range(16)]
            elif ttype == "fill_accel":
                eighth = qpb / 8.0
                sixteenth = qpb / 16.0
                slots = [(eighth, (k // 2) * (qpb / 4.0)) for k in range(4)]
                slots += [(sixteenth, (2 + k // 4) * (qpb / 4.0)) for k in range(8)]
            else:  # stutter
                repeats = max(2, min(16, int(params.get("repeats", 8))))
                slot_qn = qpb / repeats
                slots = [(slot_qn, 0.0) for _ in range(repeats)]
            # One trim per DISTINCT (source offset, duration) — rolls reuse
            # each beat's leading slice across two slots.
            trim_paths: Dict[Tuple[float, float], str] = {}
            for slot_qn, src_off in slots:
                key = (round(src_off, 6), round(slot_qn, 6))
                if key not in trim_paths:
                    src_path = f"{tag}_src{len(trim_paths)}.wav"
                    trim_paths[key] = src_path
                    steps.append(
                        {
                            "op": "trim-range",
                            "input": stem_path,
                            "output": src_path,
                            "bpm": bpm,
                            "start_beat": round(src_beat + src_off, 6),
                            "duration_beats": round(slot_qn, 6),
                        }
                    )
            cursor_qn = 0.0
            total = len(slots)
            for k, (slot_qn, src_off) in enumerate(slots):
                offset = bar_off + js_round(cursor_qn * frames_per_qn)
                slot_frames = js_round(slot_qn * frames_per_qn)
                crescendo = 0.65 + 0.35 * (k + 1) / total
                inputs.append(
                    {
                        "path": trim_paths[(round(src_off, 6), round(slot_qn, 6))],
                        "offset_frames": offset,
                        "gain": gain * crescendo,
                        "envelope": _declick_env(offset, slot_frames, ramp),
                    }
                )
                cursor_qn += slot_qn

        elif ttype == "reverse_bar":
            out_path = f"{tag}.wav"
            steps.append(
                {
                    "op": "trim-range",
                    "input": stem_path,
                    "output": out_path,
                    "bpm": bpm,
                    "start_beat": round(src_beat, 6),
                    "duration_beats": round(qpb, 6),
                    "reverse": True,
                }
            )
            bar_frames = js_round(qpb * frames_per_qn)
            inputs.append(
                {
                    "path": out_path,
                    "offset_frames": bar_off,
                    "gain": gain,
                    "envelope": _declick_env(bar_off, bar_frames, ramp),
                }
            )

        elif ttype == "gap":
            beats = float(params.get("beats", qpb / 2.0))
            head_qn = max(0.0, qpb - beats)
            if head_qn > 0:
                out_path = f"{tag}.wav"
                steps.append(
                    {
                        "op": "trim-range",
                        "input": stem_path,
                        "output": out_path,
                        "bpm": bpm,
                        "start_beat": round(src_beat, 6),
                        "duration_beats": round(head_qn, 6),
                    }
                )
                inputs.append(
                    {"path": out_path, "offset_frames": bar_off, "gain": gain}
                )
            # beats == qpb → the carved bar stays silent: the gap IS the audio.

        elif ttype in _SWEEP_TYPES:
            range_bars = max(1, int(params.get("bars", 1)))
            range_start = bar
            range_end = bar + range_bars - 1
            # In-phase source pieces per loop pass intersecting the range.
            first_pass = (range_start - 1) // bars
            last_pass = (range_end - 1) // bars
            pieces: List[str] = []
            for p in range(first_pass, last_pass + 1):
                pass_start = p * bars + 1
                pass_end = (p + 1) * bars
                seg_start = max(pass_start, range_start)
                seg_end = min(pass_end, range_end)
                seg_bars = seg_end - seg_start + 1
                src_bar_offset = seg_start - pass_start
                piece = f"{tag}_p{p}.wav"
                steps.append(
                    {
                        "op": "trim-range",
                        "input": stem_path,
                        "output": piece,
                        "bpm": bpm,
                        "start_beat": round(src_bar_offset * qpb, 6),
                        "duration_beats": round(seg_bars * qpb, 6),
                    }
                )
                pieces.append(piece)
            src = pieces[0]
            if len(pieces) > 1:
                src = f"{tag}_src.wav"
                steps.append({"op": "concat", "inputs": pieces, "output": src})
            swept = f"{tag}.wav"
            steps.append(
                {
                    "op": "filter-sweep",
                    "input": src,
                    "output": swept,
                    "type": "highpass" if ttype == "hp_sweep" else "lowpass",
                    "start_hz": float(params.get("start_hz", 20.0 if ttype == "hp_sweep" else 16000.0)),
                    "end_hz": float(params.get("end_hz", 1200.0 if ttype == "hp_sweep" else 500.0)),
                    "curve": params.get("curve", "exp"),
                }
            )
            range_off = js_round((range_start - 1) * qpb * frames_per_qn)
            inputs.append({"path": swept, "offset_frames": range_off, "gain": gain})

        elif ttype == "tape_stop":
            beats = float(params.get("beats", min(2.0, qpb)))
            chopped = f"{tag}_src.wav"
            steps.append(
                {
                    "op": "trim-range",
                    "input": stem_path,
                    "output": chopped,
                    "bpm": bpm,
                    "start_beat": round(src_beat, 6),
                    "duration_beats": round(qpb, 6),
                }
            )
            stopped = f"{tag}.wav"
            steps.append(
                {
                    "op": "tape-stop",
                    "input": chopped,
                    "output": stopped,
                    "span_seconds": round(beats * 60.0 / bpm, 6),
                    "curve": "exp",
                }
            )
            inputs.append({"path": stopped, "offset_frames": bar_off, "gain": gain})

        elif ttype in ("crash_wash", "impact_hit"):
            # ADDITIVE overlay (never carves the lane): the cymbal stem's own
            # in-phase downbeat hit, drenched in reverb, then echoed as
            # decaying taps on a dotted-eighth grid. The brain only plans
            # this when a real cymbals-family layer exists — real stems only.
            hit_beats = float(params.get("hit_beats", 1.0))
            taps = int(params.get("taps", 4))
            spacing = float(params.get("spacing_beats", 0.75))
            decay = float(params.get("decay", 0.55 if ttype == "crash_wash" else 0.6))
            hit = f"{tag}_hit.wav"
            steps.append(
                {
                    "op": "trim-range",
                    "input": stem_path,
                    "output": hit,
                    "bpm": bpm,
                    "start_beat": round(src_beat, 6),
                    "duration_beats": round(hit_beats, 6),
                }
            )
            washed = f"{tag}.wav"
            steps.append(
                {
                    "op": "reverb",
                    "input": hit,
                    "output": washed,
                    "room_size": float(params.get("room_size", 0.85)),
                    "damping": float(params.get("damping", 0.35)),
                    "wet_level": float(params.get("wet", 0.6)),
                }
            )
            for k in range(taps + 1):
                tap_off = bar_off + js_round(k * spacing * frames_per_qn)
                inputs.append(
                    {
                        "path": washed,
                        "offset_frames": tap_off,
                        "gain": round(gain * (decay ** k), 6),
                    }
                )

        # The treatment is the layer's own audio — it pans with the layer.
        # Applied uniformly to every input this treatment added, whatever
        # branch produced them. Zero pan adds no key (byte-identical plans).
        if pan:
            for extra in inputs[start_n:]:
                extra["pan"] = pan
        run = next((env for (lo, hi, env) in (lane_envs or {}).get(ref_id, ()) if lo <= bar <= hi), None)
        covered = _treatment_bars(t, int(block["length_bars"])) if run is not None else None
        if run is not None and covered is not None:
            lane_slice = _clip_env(run, js_round((covered[0] - 1) * qpb * frames_per_qn),
                                   js_round(covered[1] * qpb * frames_per_qn))
            for extra in inputs[start_n:]:
                extra["envelope"] = _mul_env(extra.get("envelope"), lane_slice)
