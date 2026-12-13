"""
Untrusted input for the Local Arranger sync API (S-064).

Desktop documents and op batches are the first contract input the gateway
takes from a CLIENT — every other contract is made server-side — and they
are applied by node and persisted as JSONB. This module is the edge guard,
run BEFORE the engine sees anything:

- size: op count, serialized bytes, nesting depth, string lengths, map sizes;
- numbers: finite only (Python's json accepts NaN/Infinity), sane ranges;
- ids: short printable ASCII;
- the op vocabulary: known ops only; arrangement lifecycle ops are refused
  on the ops endpoint (a lineage is created by its first sync and outlives
  a rename);
- stems before ops: which tracks an input would make AUDIBLE, or write to,
  that the pushed bundle has no stem for (plan §5.2 rule 8);
- lowered_problems: the engine's own output is checked before it is stored
  (finite, in-range lanes; source_offset_beats ≥ 0; S-373 insets inside
  their bar). Per-clip fades and gain (S-381, contract 0.13.0) lower onto
  the existing lane fields, so they need no new lowered check. The song's
  pickup bars (S-385, contract 0.14.0) lower into a block of their own
  (`lowered.pickup.block`, outside `blocks`), checked like every other.

Musical validity (orderKey grammar, mask/length agreement, dangling ids,
segment order) is the engine's job: it drops what it can't apply, with a
reason. UNKNOWN keys (a newer peer's fields, contract 0.5.0 forward
compatibility) pass, bounded by the same size/depth/finite checks; every
known key is still validated.
"""
import json
import math
import re
from typing import Any, Dict, Iterable, List, Optional, Set

from app.config import settings
from app.services.arranger.contract import SAFE_ID_RULE
from app.worker.compiler import qn_per_bar

# Never STRICTER than the contract package's own caps (apply.ts: MAX_VARIANT_BARS
# 4096, ids 256, text 512, fades/offsets 65536 beats): refusing what the
# desktop's engine accepted would wedge its sync. Byte, count and depth caps
# are the gateway's own abuse limits on top.
MAX_DEPTH = 10
MAX_STRING = 4096   # a 4096-bar mask is one string
MAX_NAME = 512
MAX_ID = 128  # S-172: ids are filesystem-safe (contract.is_safe_id); was 256
MAX_KEY = 256  # a fractional-index orderKey is not an id: the engine's own cap
MAX_BARS = 4096
MAX_BEATS = 65536.0
MAX_GAIN_DB = 96.0
MAX_EXTRA_KEYS = 32
MAX_EXTRA_BYTES = 8192
# Contract 0.6.0 (S-103, the wave edit view).
FADE_CURVES = ("equalPower", "linear", "exponential", "sCurve")
MAX_GAIN_POINTS = 256
MAX_ENVELOPE_DB = 24.0
MAX_INSTANCES = 512
MAX_VARIANTS = 1024
MAX_LAYERS = 256
MAX_TREATMENTS = 64
MAX_PARAMS = 32

_ID_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,%d}$" % MAX_ID)  # + no '..' (_is_id)
_KEY_RE = re.compile(r"^[\x21-\x7e]{1,%d}$" % MAX_KEY)
_MASK_RE = re.compile(r"^[01]{1,%d}$" % MAX_BARS)

KNOWN_OPS = {
    "insert_instance", "move_instance", "delete_instance", "duplicate_instance", "make_unique",
    "set_instance_variant", "set_instance_label", "set_instance_color", "set_variant_length",
    "set_variant_new_layers", "save_variant_to_library", "remove_variant_from_library",
    "rename_variant", "put_variant", "delete_variant", "set_layer_play", "set_layer_fade",
    "set_layer_gain", "set_layer_phase", "clear_layer", "put_layer", "set_treatment",
    "clear_treatment", "create_arrangement", "rename_arrangement", "delete_arrangement",
    "set_layer_gain_envelope", "set_layer_splits", "set_track_mute", "set_track_solo",
    "set_scene_gain",  # S-270, contract 0.9.0
    "set_scene_order", "set_track_order",  # S-284 / S-285, contract 0.10.0
    "set_instance_alt_pick",  # S-319, contract 0.11.0
    "set_layer_sub_bar",  # S-373, contract 0.12.0
    "set_clip_fade", "set_clip_gain",  # S-381, contract 0.13.0
    "set_pickup_bars",  # S-385, contract 0.14.0
}
LIFECYCLE_OPS = {"create_arrangement", "delete_arrangement"}

_ID_FIELDS = ("instanceId", "variantId", "trackId", "sceneId", "arrangementId",
              "sourceInstanceId", "newInstanceId", "newVariantId", "treatmentId")
# Ops that write data for their trackId (stems before ops applies).
_TRACK_WRITES = {"set_layer_fade", "set_layer_gain", "set_layer_phase", "set_treatment"}


# S-270: a scene gain's `source` ("kick-match" | "manual" | a newer peer's) — the contract's cap.
MAX_SCENE_GAIN_SOURCE = 32
# S-284 / S-285: the ids in one Arrange-view order list — the contract's MAX_ORDER_IDS.
MAX_ORDER_IDS = 1024
# S-319: a take pick's unit (0 … MAX_ALT_ORDER) and an instance's picks — the contract's caps.
MAX_ALT_ORDER = 1023
MAX_ALT_PICKS = 64
# S-373: the most steps one bar of a lane's subBar.play may have — the contract's MAX_SUB_BAR_STEPS.
MAX_SUB_BAR_STEPS = 64
_SUB_BAR_KEY_RE = re.compile(r"^[1-9][0-9]*$")
_SUB_BAR_STEPS_RE = re.compile(r"^[01]{2,%d}$" % MAX_SUB_BAR_STEPS)
# S-381: a lane's clip entries and a stored clip fade shape's name — the contract's caps.
MAX_LANE_CLIPS = 1024
MAX_CLIP_CURVE = 32
_CLIP_FADE_FIELDS = ("fadeInBeats", "fadeOutBeats", "fadeInCurve", "fadeOutCurve")
# S-385: the song's pickup bars — the contract's MAX_PICKUP_BARS.
MAX_PICKUP_BARS = 64


class SyncInputError(ValueError):
    def __init__(self, problems: List[str]) -> None:
        super().__init__("; ".join(problems[:5]))
        self.problems = problems


# ---------------------------------------------------------------------------
# Generic structure
# ---------------------------------------------------------------------------

def _walk(value: Any, where: str, depth: int, problems: List[str]) -> None:
    if depth > MAX_DEPTH:
        problems.append(f"{where}: nested deeper than {MAX_DEPTH} levels")
        return
    if isinstance(value, float):
        if not math.isfinite(value):
            problems.append(f"{where}: non-finite number")
    elif isinstance(value, str):
        if len(value) > MAX_STRING:
            problems.append(f"{where}: string too long ({len(value)} > {MAX_STRING})")
    elif isinstance(value, dict):
        for key, item in value.items():
            if not isinstance(key, str) or len(key) > MAX_STRING:
                problems.append(f"{where}: bad key")
                continue
            _walk(item, f"{where}.{key}", depth + 1, problems)
    elif isinstance(value, list):
        for i, item in enumerate(value):
            _walk(item, f"{where}[{i}]", depth + 1, problems)
    elif value is not None and not isinstance(value, (bool, int)):
        problems.append(f"{where}: unsupported value")


def _size(value: Any) -> Optional[int]:
    try:
        return len(json.dumps(value, allow_nan=False, separators=(",", ":")))
    except (TypeError, ValueError):
        return None


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_num(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _is_id(value: Any) -> bool:
    return isinstance(value, str) and bool(_ID_RE.match(value)) and ".." not in value


def _check_id(value: Any, where: str, problems: List[str]) -> None:
    """S-172 (P1): ids reach the render worker's file names, so they are
    filesystem-safe — stricter than the engine's normId (any string ≤ 256) ON
    PURPOSE; every id the desktop / arranger mints fits (survey 2026-10-02)."""
    if not _is_id(value):
        problems.append(f"{where}: must be {SAFE_ID_RULE}")


def _check_key(value: Any, where: str, problems: List[str]) -> None:
    if not isinstance(value, str) or not _KEY_RE.match(value):
        problems.append(f"{where}: must be 1-{MAX_KEY} printable ASCII characters")


def _check_name(value: Any, where: str, problems: List[str], cap: int = MAX_NAME) -> None:
    if value is not None and (not isinstance(value, str) or len(value) > cap):
        problems.append(f"{where}: must be a string, at most {cap} characters (too long)")


def _check_beats(value: Any, where: str, problems: List[str]) -> None:
    if value is not None and not (_is_num(value) and 0 <= value <= MAX_BEATS):
        problems.append(f"{where}: must be a number in [0, {MAX_BEATS:g}]")


def _check_bars(value: Any, where: str, problems: List[str]) -> None:
    if not (_is_int(value) and 1 <= value <= MAX_BARS):
        problems.append(f"{where}: lengthBars must be an integer in [1, {MAX_BARS}]")


def _check_play(value: Any, where: str, problems: List[str]) -> None:
    if value is None or value in ("on", "off"):
        return
    if isinstance(value, dict) and set(value) == {"mask"}:
        if not isinstance(value["mask"], str) or not _MASK_RE.match(value["mask"]):
            problems.append(f"{where}: mask must be 1-{MAX_BARS} characters of 0/1")
        return
    problems.append(f"{where}: play must be 'on', 'off', {{mask}} or null")


def _check_segments(value: Any, where: str, problems: List[str]) -> None:
    """Contract 0.5.0 phase segments: [{fromBar, offsetBeats}] or null; a
    fromBar at most once (order is free — the engine sorts)."""
    if value is None:
        return
    if not isinstance(value, list):
        problems.append(f"{where}: segments must be a list or null")
        return
    if len(value) > MAX_BARS:
        problems.append(f"{where}: at most {MAX_BARS} phase segments")
        return
    seen: Set[int] = set()
    for i, seg in enumerate(value):
        at = f"{where}[{i}]"
        if not isinstance(seg, dict):
            problems.append(f"{at}: a phase segment must be an object")
            continue
        bar = seg.get("fromBar")
        if not (_is_int(bar) and 1 <= bar <= MAX_BARS):
            problems.append(f"{at}.fromBar: must be an integer in [1, {MAX_BARS}]")
        elif bar in seen:
            problems.append(f"{where}: fromBar {bar} twice")
        else:
            seen.add(bar)
        offset = seg.get("offsetBeats")
        if not (_is_num(offset) and 0 <= offset <= MAX_BEATS):
            problems.append(f"{at}.offsetBeats: must be a number in [0, {MAX_BEATS:g}]")


def _check_curve(value: Any, where: str, problems: List[str]) -> None:
    if value is not None and value not in FADE_CURVES:
        problems.append(f"{where}: must be one of {', '.join(FADE_CURVES)} or null")


def _check_gain_points(value: Any, where: str, problems: List[str]) -> None:
    """[{beat ≥ 0, db in ±24}] or null, beats strictly increasing, ≤ 256."""
    if value is None:
        return
    if not isinstance(value, list):
        problems.append(f"{where}: points must be a list or null")
        return
    if len(value) > MAX_GAIN_POINTS:
        problems.append(f"{where}: at most {MAX_GAIN_POINTS} gain points")
        return
    last: Optional[float] = None
    for i, pt in enumerate(value):
        at = f"{where}[{i}]"
        if not isinstance(pt, dict):
            problems.append(f"{at}: a gain point must be an object")
            continue
        beat, db = pt.get("beat"), pt.get("db")
        if not (_is_num(beat) and beat >= 0):
            problems.append(f"{at}.beat: must be a finite number ≥ 0")
            beat = None
        if not (_is_num(db) and abs(db) <= MAX_ENVELOPE_DB):
            problems.append(f"{at}.db: must be a number in [-{MAX_ENVELOPE_DB:g}, {MAX_ENVELOPE_DB:g}]")
        if beat is not None:
            if last is not None and beat <= last:
                problems.append(f"{where}: beats must be strictly increasing")
            last = beat


def _check_splits(value: Any, where: str, problems: List[str]) -> None:
    """Contract 0.7.0 (S-119, D-054) clip splits: whole variant-local bars in
    [1, MAX_BARS] or null — no audio effect. Exactly the engine's normSplits:
    order is free (it sorts), a bar at most once (it throws)."""
    if value is None:
        return
    if not isinstance(value, list):
        problems.append(f"{where}: splits must be a list of bars or null")
        return
    if len(value) > MAX_BARS:
        problems.append(f"{where}: at most {MAX_BARS} splits")
        return
    seen: Set[int] = set()
    for i, bar in enumerate(value):
        if not (_is_int(bar) and 1 <= bar <= MAX_BARS):
            problems.append(f"{where}[{i}]: must be a whole bar in [1, {MAX_BARS}]")
        elif bar in seen:
            problems.append(f"{where}: bar {bar} twice")
        else:
            seen.add(bar)


def _check_at_beats(value: Any, where: str, problems: List[str]) -> bool:
    """A point inside a bar (S-373): quarter notes after its downbeat, > 0."""
    if _is_num(value) and 0 < value <= MAX_BEATS:
        return True
    problems.append(f"{where}: must be a number in (0, {MAX_BEATS:g}]")
    return False


def _check_sub_bar(value: Any, where: str, problems: List[str]) -> None:
    """Contract 0.12.0 (S-373) sub-bar detail, exactly the engine's normSubBar:
    {play: {bar: '0'/'1' per beat}, splits: [{bar, atBeats}], phaseSegments:
    [{fromBar, atBeats, offsetBeats}]}, each part null or absent; null / {}
    clears. A play value is 2-64 steps that change inside the bar (all-0 /
    all-1 is the bar mask's job); points are unique (order is free: the engine
    sorts). Entries past the variant's length, or under a bar that is off, are
    the engine's to drop; unknown keys pass, as everywhere."""
    if value is None:
        return
    if not isinstance(value, dict):
        problems.append(f"{where}: subBar must be an object or null")
        return
    play = value.get("play")
    if play is not None:
        if not isinstance(play, dict):
            problems.append(f"{where}.play: must map bars to beats")
        elif len(play) > MAX_BARS:
            problems.append(f"{where}.play: at most {MAX_BARS} bars")
        else:
            for key, steps in play.items():
                at = f"{where}.play.{str(key)[:12]}"
                if not (isinstance(key, str) and _SUB_BAR_KEY_RE.match(key) and int(key) <= MAX_BARS):
                    problems.append(f"{at}: keys must be whole bars in [1, {MAX_BARS}]")
                if not (isinstance(steps, str) and _SUB_BAR_STEPS_RE.match(steps)):
                    problems.append(f"{at}: must be 2-{MAX_SUB_BAR_STEPS} characters of 0/1, one per beat")
                elif "0" not in steps or "1" not in steps:
                    problems.append(f"{at}: must change inside its bar (all-0 / all-1 is the bar mask)")
    for field, bar_key in (("splits", "bar"), ("phaseSegments", "fromBar")):
        points = value.get(field)
        if points is None:
            continue
        if not isinstance(points, list):
            problems.append(f"{where}.{field}: must be a list or null")
            continue
        if len(points) > MAX_BARS:
            problems.append(f"{where}.{field}: at most {MAX_BARS} entries")
            continue
        seen: Set[tuple] = set()
        for i, point in enumerate(points):
            at = f"{where}.{field}[{i}]"
            if not isinstance(point, dict):
                problems.append(f"{at}: must be an object")
                continue
            bar = point.get(bar_key)
            bar_ok = _is_int(bar) and 1 <= bar <= MAX_BARS
            if not bar_ok:
                problems.append(f"{at}.{bar_key}: must be a whole bar in [1, {MAX_BARS}]")
            beats_ok = _check_at_beats(point.get("atBeats"), f"{at}.atBeats", problems)
            if field == "phaseSegments":
                offset = point.get("offsetBeats")
                if not (_is_num(offset) and 0 <= offset <= MAX_BEATS):
                    problems.append(f"{at}.offsetBeats: must be a number in [0, {MAX_BEATS:g}]")
            if bar_ok and beats_ok:
                spot = (bar, point["atBeats"])
                if spot in seen:
                    problems.append(f"{where}.{field}: two at bar {bar} + {point['atBeats']:g} beats")
                seen.add(spot)


def _check_clip_point(op_or_clip: Dict[str, Any], where: str, problems: List[str]) -> None:
    """A clip edge point (S-381), the engine's normWholeBar + normClipAt: a
    whole bar ≥ 1 and atBeats quarter notes after its downbeat, ≥ 0 (0 = the
    downbeat). A point past the variant's end is the engine's to refuse (an
    op) or drop (a lane's entry): only it knows the length."""
    bar = op_or_clip.get("bar")
    if not (_is_int(bar) and 1 <= bar <= MAX_BARS):
        problems.append(f"{where}.bar: must be a whole bar in [1, {MAX_BARS}]")
    at = op_or_clip.get("atBeats")
    if not (_is_num(at) and 0 <= at <= MAX_BEATS):
        problems.append(f"{where}.atBeats: must be a number in [0, {MAX_BEATS:g}]")


def _check_clips(value: Any, where: str, problems: List[str]) -> None:
    """Contract 0.13.0 (S-381) LayerLane.clips, exactly the engine's
    normClips: null or a list of at most MAX_LANE_CLIPS entries {bar,
    atBeats, gainDb?, fadeInBeats?, fadeOutBeats?, fadeInCurve?,
    fadeOutCurve?}, one per point (order is free: the engine sorts). Each
    setting is null (follows the lane) or a finite gain / fade length ≥ 0; a
    STORED shape is any short name (the engine keeps a newer peer's, while
    set_clip_fade takes known curves only). Entries past the variant's end or
    setting nothing are the engine's to drop; unknown keys pass."""
    if value is None:
        return
    if not isinstance(value, list):
        problems.append(f"{where}: must be a list or null")
        return
    if len(value) > MAX_LANE_CLIPS:
        problems.append(f"{where}: at most {MAX_LANE_CLIPS} clip entries")
        return
    seen: Set[tuple] = set()
    for i, clip in enumerate(value):
        at = f"{where}[{i}]"
        if not isinstance(clip, dict):
            problems.append(f"{at}: must be an object")
            continue
        before = len(problems)
        _check_clip_point(clip, at, problems)
        gain = clip.get("gainDb")
        if gain is not None and not (_is_num(gain) and abs(gain) <= MAX_GAIN_DB):
            problems.append(f"{at}.gainDb: must be a number in [-{MAX_GAIN_DB:g}, {MAX_GAIN_DB:g}] or null")
        _check_beats(clip.get("fadeInBeats"), f"{at}.fadeInBeats", problems)
        _check_beats(clip.get("fadeOutBeats"), f"{at}.fadeOutBeats", problems)
        for field in ("fadeInCurve", "fadeOutCurve"):
            curve = clip.get(field)
            if curve is not None and not (isinstance(curve, str) and 1 <= len(curve) <= MAX_CLIP_CURVE):
                problems.append(f"{at}.{field}: must be a name of 1–{MAX_CLIP_CURVE} characters or null")
        if len(problems) == before:
            spot = (clip["bar"], clip["atBeats"])
            if spot in seen:
                problems.append(f"{where}: two clip entries at bar {clip['bar']} + {clip['atBeats']:g} beats")
            seen.add(spot)


def _sub_bar_has_content(value: Any) -> bool:
    """The engine's requireTrack line for set_layer_sub_bar: a subBar that
    keeps anything (null / {} / empty parts clear, which is inert)."""
    return isinstance(value, dict) and any(value.get(k) for k in ("play", "splits", "phaseSegments"))


# Contract 0.8.0 (S-170, D-071): a row's mute / solo flag per op.
_TRACK_FLAG = {"set_track_mute": "muted", "set_track_solo": "soloed"}


def _check_track_states(value: Any, where: str, problems: List[str]) -> None:
    """ArrangementDoc.trackStates, exactly the engine's normTrackStates: an
    object keyed by track id, each entry an object whose `muted` / `soloed`
    are booleans when present. Unknown keys inside an entry are carried
    (forward compat; _walk already bounds their size, depth and numbers)."""
    if value is None:
        return
    if not isinstance(value, dict):
        problems.append(f"{where}: must be an object keyed by track id")
        return
    for track_id, state in value.items():
        at = f"{where}.{str(track_id)[:40]}"
        if not (isinstance(track_id, str) and _ID_RE.match(track_id)):
            problems.append(f"{where}: a track id must be 1-{MAX_ID} printable ASCII characters")
            continue
        if not isinstance(state, dict):
            problems.append(f"{at}: a track state must be an object")
            continue
        for flag in ("muted", "soloed"):
            if flag in state and not isinstance(state[flag], bool):
                problems.append(f"{at}.{flag}: must be true or false")


def _check_scene_gain(value: Any, where: str, problems: List[str]) -> None:
    """S-270: null (cleared) or {gainDb, source, match?, …}. Structure and
    bounds only — the engine clamps gainDb to ±24 dB in 0.1 dB steps and
    carries unknown keys (a newer peer's), so neither is refused here."""
    if value is None:
        return
    if not isinstance(value, dict):
        problems.append(f"{where}: must be an object or null")
        return
    gain = value.get("gainDb")
    if not (_is_num(gain) and abs(gain) <= MAX_GAIN_DB):
        problems.append(f"{where}.gainDb: must be a number in [-{MAX_GAIN_DB:g}, {MAX_GAIN_DB:g}]")
    source = value.get("source")
    if not (isinstance(source, str) and 1 <= len(source) <= MAX_SCENE_GAIN_SOURCE):
        problems.append(f"{where}.source: must be a string of 1–{MAX_SCENE_GAIN_SOURCE} characters")
    if "match" in value and not isinstance(value["match"], dict):
        problems.append(f"{where}.match: must be an object")


def _check_order(value: Any, where: str, problems: List[str]) -> None:
    """S-284 / S-285: an Arrange-view row order — null (or []) is the catalog's
    order; else distinct ids, top to bottom. Ids the catalog doesn't know yet
    are kept by the engine (readers skip them), so they aren't refused here."""
    if value is None:
        return
    if not isinstance(value, list):
        problems.append(f"{where}: must be a list of ids")
        return
    if len(value) > MAX_ORDER_IDS:
        problems.append(f"{where}: at most {MAX_ORDER_IDS} ids")
        return
    for i, item in enumerate(value):
        _check_id(item, f"{where}[{i}]", problems)
    if len({v for v in value if isinstance(v, str)}) != len(value):
        problems.append(f"{where}: names an id twice")


def _check_layout(value: Any, where: str, problems: List[str]) -> None:
    """S-284 / S-285: doc.layout — {sceneOrder?, trackOrder?: {sceneId: order}};
    other keys (a newer peer's) pass. View state only: never lowered."""
    if value is None:
        return
    if not isinstance(value, dict):
        problems.append(f"{where}: must be an object")
        return
    _check_order(value.get("sceneOrder"), f"{where}.sceneOrder", problems)
    track_order = value.get("trackOrder")
    if track_order is None:
        return
    if not isinstance(track_order, dict):
        problems.append(f"{where}.trackOrder: must be an object keyed by scene id")
        return
    for scene_id, order in track_order.items():
        _check_id(scene_id, f"{where}.trackOrder key", problems)
        _check_order(order, f"{where}.trackOrder.{str(scene_id)[:40]}", problems)


def _check_pickup_bars(value: Any, where: str, problems: List[str]) -> None:
    """S-385: the song's pickup bars, exactly the engine's normPickupBars —
    absent, null or 0 = none; else a whole number 1 … MAX_PICKUP_BARS."""
    if value is None or (_is_int(value) and 0 <= value <= MAX_PICKUP_BARS):
        return
    problems.append(f"{where}: must be a whole number of bars from 0 to {MAX_PICKUP_BARS}, or null")


def _is_alt_order(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= MAX_ALT_ORDER


def _check_alt_picks(value: Any, where: str, problems: List[str]) -> None:
    """S-319: an instance's take picks — {groupId: unit 0…1023}, at most 64;
    null / absent = the rotation's default everywhere."""
    if value is None:
        return
    if not isinstance(value, dict):
        problems.append(f"{where}: must be an object keyed by alternatives group id")
        return
    if len(value) > MAX_ALT_PICKS:
        problems.append(f"{where}: at most {MAX_ALT_PICKS} picks")
        return
    for group_id, order in value.items():
        _check_id(group_id, f"{where} group id", problems)
        if not _is_alt_order(order):
            problems.append(f"{where}.{str(group_id)[:40]}: must be a whole number 0–{MAX_ALT_ORDER}")


def _check_lane(lane: Any, where: str, problems: List[str]) -> None:
    if lane is None:
        return
    if not isinstance(lane, dict):
        problems.append(f"{where}: lane must be an object")
        return
    if "play" in lane:
        _check_play(lane["play"], f"{where}.play", problems)
    _check_beats(lane.get("fadeInBeats"), f"{where}.fadeInBeats", problems)
    _check_beats(lane.get("fadeOutBeats"), f"{where}.fadeOutBeats", problems)
    gain = lane.get("gainDb")
    if gain is not None and not (_is_num(gain) and abs(gain) <= MAX_GAIN_DB):
        problems.append(f"{where}.gainDb: must be a number in [-{MAX_GAIN_DB:g}, {MAX_GAIN_DB:g}]")
    if lane.get("phase") not in (None, "host", "run"):
        problems.append(f"{where}.phase: must be 'host', 'run' or null")
    # Contract 0.4.0 (S-096): added to the anchor's loop phase, ≥ 0 (the
    # engine takes it modulo the loop).
    _check_beats(lane.get("phaseOffsetBeats"), f"{where}.phaseOffsetBeats", problems)
    if "phaseSegments" in lane:
        _check_segments(lane["phaseSegments"], f"{where}.phaseSegments", problems)
    for field in ("fadeInCurve", "fadeOutCurve"):
        if field in lane:
            _check_curve(lane[field], f"{where}.{field}", problems)
    if "gainPoints" in lane:
        _check_gain_points(lane["gainPoints"], f"{where}.gainPoints", problems)
    if "splits" in lane:
        _check_splits(lane["splits"], f"{where}.splits", problems)
    if "subBar" in lane:
        _check_sub_bar(lane["subBar"], f"{where}.subBar", problems)
    if "clips" in lane:
        _check_clips(lane["clips"], f"{where}.clips", problems)
    treatments = lane.get("treatments")
    if treatments is not None:
        if not isinstance(treatments, list) or len(treatments) > MAX_TREATMENTS:
            problems.append(f"{where}.treatments: at most {MAX_TREATMENTS}")
        else:
            for i, t in enumerate(treatments):
                _check_treatment(t, f"{where}.treatments[{i}]", problems)


def _check_treatment(t: Any, where: str, problems: List[str]) -> None:
    if not isinstance(t, dict):
        problems.append(f"{where}: must be an object")
        return
    _check_id(t.get("id"), f"{where}.id", problems)
    _check_name(t.get("type"), f"{where}.type", problems, cap=64)
    if not (_is_int(t.get("bar")) and 1 <= t["bar"] <= MAX_BARS):
        problems.append(f"{where}.bar: must be an integer in [1, {MAX_BARS}]")
    params = t.get("params")
    if params is not None and (not isinstance(params, dict) or len(params) > MAX_PARAMS):
        problems.append(f"{where}.params: at most {MAX_PARAMS} entries")


def _check_layers(layers: Any, where: str, problems: List[str]) -> None:
    if layers is None:
        return
    if not isinstance(layers, dict):
        problems.append(f"{where}: layers must be an object")
        return
    if len(layers) > MAX_LAYERS:
        problems.append(f"{where}: at most {MAX_LAYERS} layers per variant")
        return
    for track_id, lane in layers.items():
        _check_id(track_id, f"{where}[{track_id[:40]}]", problems)
        _check_lane(lane, f"{where}.{track_id[:40]}", problems)


def _check_variant(v: Any, where: str, problems: List[str], *, init: bool) -> None:
    if not isinstance(v, dict):
        problems.append(f"{where}: must be an object")
        return
    _check_id(v.get("variantId" if init else "id"), f"{where}.{'variantId' if init else 'id'}", problems)
    _check_id(v.get("sceneId"), f"{where}.sceneId", problems)
    if not init or "lengthBars" in v:
        _check_bars(v.get("lengthBars"), f"{where}.lengthBars", problems)
    if v.get("newLayers", "on") not in ("on", "off"):
        problems.append(f"{where}.newLayers: must be 'on' or 'off'")
    _check_name(v.get("name"), f"{where}.name", problems)
    _check_layers(v.get("layers"), f"{where}.layers", problems)


# ---------------------------------------------------------------------------
# Ops
# ---------------------------------------------------------------------------

def _op_problems(op: Any, i: int) -> List[str]:
    where = f"op {i}"
    if not isinstance(op, dict):
        return [f"{where}: must be an object"]
    name = op.get("op")
    if name not in KNOWN_OPS:
        return [f"{where}: unknown op {name!r}"[:200]]
    if name in LIFECYCLE_OPS:
        return [f"{where}: {name} is not accepted here (a lineage is created by its first sync)"]
    problems: List[str] = []
    for field in _ID_FIELDS:
        if field in op and not (field == "variantId" and op[field] is None):
            _check_id(op[field], f"{where}.{field}", problems)
    if "orderKey" in op:
        _check_key(op["orderKey"], f"{where}.orderKey", problems)
    if "lengthBars" in op:
        _check_bars(op["lengthBars"], f"{where}.lengthBars", problems)
    for field in ("fadeInBeats", "fadeOutBeats"):
        if field in op:
            _check_beats(op[field], f"{where}.{field}", problems)
    if "gainDb" in op and op["gainDb"] is not None and not (
        _is_num(op["gainDb"]) and abs(op["gainDb"]) <= MAX_GAIN_DB
    ):
        problems.append(f"{where}.gainDb: must be a number in [-{MAX_GAIN_DB:g}, {MAX_GAIN_DB:g}]")
    if name == "set_layer_play":
        _check_play(op.get("play"), f"{where}.play", problems)
    if name == "set_layer_phase" and op.get("phase") not in (None, "host", "run"):
        problems.append(f"{where}.phase: must be 'host', 'run' or null")
    if name == "set_layer_phase" and "offsetBeats" in op:
        _check_beats(op["offsetBeats"], f"{where}.offsetBeats", problems)
    if name == "set_layer_phase" and "segments" in op:
        _check_segments(op["segments"], f"{where}.segments", problems)
    if name == "set_layer_fade":
        for field in ("fadeInCurve", "fadeOutCurve"):
            if field in op:
                _check_curve(op[field], f"{where}.{field}", problems)
    if name == "set_layer_gain_envelope":
        _check_gain_points(op.get("points"), f"{where}.points", problems)
    if name == "set_layer_splits":
        _check_splits(op.get("splits"), f"{where}.splits", problems)
    if name == "set_layer_sub_bar":
        _check_sub_bar(op.get("subBar"), f"{where}.subBar", problems)
    # S-381 (contract 0.13.0): one clip edge point's fades / gain. The fade
    # lengths and gainDb are bounded above with every op's; null clears one.
    if name in ("set_clip_fade", "set_clip_gain"):
        _check_clip_point(op, where, problems)
    if name == "set_clip_fade":
        if not any(field in op for field in _CLIP_FADE_FIELDS):
            problems.append(f"{where}: set_clip_fade needs a fade length or shape")
        for field in ("fadeInCurve", "fadeOutCurve"):
            if field in op:
                _check_curve(op[field], f"{where}.{field}", problems)
    if name == "set_clip_gain" and "gainDb" not in op:
        problems.append(f"{where}.gainDb: required (null clears it)")
    if name in _TRACK_FLAG and not isinstance(op.get(_TRACK_FLAG[name]), bool):
        problems.append(f"{where}.{_TRACK_FLAG[name]}: must be true or false")
    if name == "insert_instance" and op.get("extra") is not None:
        extra = op["extra"]
        size = _size(extra)
        if not isinstance(extra, dict):
            problems.append(f"{where}.extra: must be an object")
        elif len(extra) > MAX_EXTRA_KEYS or size is None or size > MAX_EXTRA_BYTES:
            problems.append(f"{where}.extra: at most {MAX_EXTRA_KEYS} keys and {MAX_EXTRA_BYTES} bytes")
    if name == "set_instance_alt_pick":
        if "groupId" not in op:
            problems.append(f"{where}.groupId: required")
        else:
            _check_id(op["groupId"], f"{where}.groupId", problems)
        if op.get("order") is not None and not _is_alt_order(op["order"]):
            problems.append(f"{where}.order: must be a whole number 0–{MAX_ALT_ORDER} or null")
    if name == "insert_instance" and "altPicks" in op:
        _check_alt_picks(op["altPicks"], f"{where}.altPicks", problems)
    if name == "set_scene_order":
        _check_order(op.get("order"), f"{where}.order", problems)
    if name == "set_track_order":
        if "sceneId" not in op:
            problems.append(f"{where}.sceneId: required")
        _check_order(op.get("order"), f"{where}.order", problems)
    if name == "set_scene_gain":
        if "sceneId" not in op:
            problems.append(f"{where}.sceneId: required")
        _check_scene_gain(op.get("gain"), f"{where}.gain", problems)
    if name == "set_pickup_bars":
        # Absent is a clear, as in the engine (it reads op.pickupBars ?? null).
        _check_pickup_bars(op.get("pickupBars"), f"{where}.pickupBars", problems)
    if name == "set_variant_new_layers" and op.get("newLayers") not in ("on", "off"):
        problems.append(f"{where}.newLayers: must be 'on' or 'off'")
    for field in ("name", "label"):
        if field in op:
            _check_name(op[field], f"{where}.{field}", problems)
    if "color" in op:
        _check_name(op["color"], f"{where}.color", problems, cap=64)
    if "linked" in op and not isinstance(op["linked"], bool):
        problems.append(f"{where}.linked: must be a boolean")
    if name == "insert_instance" and op.get("newVariant") is not None:
        _check_variant(op["newVariant"], f"{where}.newVariant", problems, init=True)
    if name == "put_variant":
        _check_variant(op.get("variant"), f"{where}.variant", problems, init=False)
    if name == "put_layer":
        _check_lane(op.get("lane"), f"{where}.lane", problems)
    if name == "set_treatment":
        _check_treatment(op.get("treatment"), f"{where}.treatment", problems)
    return problems


def validate_ops(ops: Any) -> None:
    """Raise SyncInputError with every problem found; return None when clean."""
    if not isinstance(ops, list) or not ops:
        raise SyncInputError(["ops must be a non-empty list"])
    cap = settings.arranger_sync_max_ops
    if len(ops) > cap:
        raise SyncInputError([f"at most {cap} ops per batch (got {len(ops)})"])
    problems: List[str] = []
    _walk(ops, "ops", 0, problems)
    if problems:
        raise SyncInputError(problems[:50])
    size = _size(ops)
    if size is None or size > settings.arranger_sync_max_ops_bytes:
        raise SyncInputError([f"ops are {size} bytes; at most {settings.arranger_sync_max_ops_bytes}"])
    for i, op in enumerate(ops):
        problems.extend(_op_problems(op, i))
    if problems:
        raise SyncInputError(problems[:50])


# ---------------------------------------------------------------------------
# Documents
# ---------------------------------------------------------------------------

def validate_doc_input(doc: Any) -> None:
    if not isinstance(doc, dict):
        raise SyncInputError(["doc must be an object"])
    problems: List[str] = []
    _walk(doc, "doc", 0, problems)
    if problems:
        raise SyncInputError(problems[:50])
    size = _size(doc)
    if size is None or size > settings.arranger_sync_max_doc_bytes:
        raise SyncInputError([f"doc is {size} bytes; at most {settings.arranger_sync_max_doc_bytes}"])
    if doc.get("schema") != "sas-arrangement/1":
        problems.append("doc.schema: must be 'sas-arrangement/1'")
    _check_id(doc.get("id"), "doc.id", problems)
    _check_name(doc.get("name"), "doc.name", problems)
    _check_name(doc.get("projectId"), "doc.projectId", problems)
    _check_track_states(doc.get("trackStates"), "doc.trackStates", problems)
    _check_layout(doc.get("layout"), "doc.layout", problems)
    _check_pickup_bars(doc.get("pickupBars"), "doc.pickupBars", problems)
    instances, variants = doc.get("instances"), doc.get("variants")
    if not isinstance(instances, dict):
        problems.append("doc.instances: must be an object")
    elif len(instances) > MAX_INSTANCES:
        problems.append(f"doc.instances: at most {MAX_INSTANCES} instances")
    else:
        for iid, inst in instances.items():
            where = f"doc.instances.{iid[:40]}"
            if not isinstance(inst, dict):
                problems.append(f"{where}: must be an object")
                continue
            for field in ("id", "variantId"):
                _check_id(inst.get(field), f"{where}.{field}", problems)
            _check_key(inst.get("orderKey"), f"{where}.orderKey", problems)
            _check_name(inst.get("label"), f"{where}.label", problems)
            _check_name(inst.get("color"), f"{where}.color", problems, cap=64)
            _check_alt_picks(inst.get("altPicks"), f"{where}.altPicks", problems)
    if not isinstance(variants, dict):
        problems.append("doc.variants: must be an object")
    elif len(variants) > MAX_VARIANTS:
        problems.append(f"doc.variants: at most {MAX_VARIANTS} variants")
    else:
        for vid, variant in variants.items():
            _check_variant(variant, f"doc.variants.{vid[:40]}", problems, init=False)
    if problems:
        raise SyncInputError(problems[:50])


# ---------------------------------------------------------------------------
# Stems before ops
# ---------------------------------------------------------------------------

def _audible(lane: Any) -> bool:
    play = lane.get("play") if isinstance(lane, dict) else None
    return play == "on" or isinstance(play, dict)


def _audible_layers(layers: Any) -> Iterable[str]:
    for track_id, lane in (layers or {}).items() if isinstance(layers, dict) else ():
        if _audible(lane):
            yield track_id


def missing_stem_tracks_in_ops(ops: List[Dict[str, Any]], catalog: Dict[str, Any]) -> List[str]:
    """Tracks the batch would make audible (or write settings for) that the
    bundle has no stem for. Clearing, silencing or restoring-to-off a layer
    the cloud never saw is inert and allowed."""
    known = {t["id"] for t in catalog.get("tracks") or []}
    named: Set[str] = set()
    for op in ops:
        name = op.get("op")
        if name == "set_layer_play" and (op.get("play") == "on" or isinstance(op.get("play"), dict)):
            named.add(op.get("trackId"))
        elif name in _TRACK_WRITES:
            named.add(op.get("trackId"))
        elif name in ("set_layer_gain_envelope", "set_layer_splits") and (
                op.get("points") or op.get("splits")):
            named.add(op.get("trackId"))  # null / [] clears: inert
        elif name == "set_layer_sub_bar" and _sub_bar_has_content(op.get("subBar")):
            named.add(op.get("trackId"))  # S-373: null / {} clears: inert
        elif name == "set_clip_fade" and any(op.get(f) is not None for f in _CLIP_FADE_FIELDS):
            named.add(op.get("trackId"))  # S-381: an all-null clear is inert
        elif name == "set_clip_gain" and op.get("gainDb") is not None:
            named.add(op.get("trackId"))  # S-381: null clears: inert
        elif name in _TRACK_FLAG and op.get(_TRACK_FLAG[name]) is True:
            named.add(op.get("trackId"))  # unmute / unsolo is inert (the engine's requireTrack)
        elif name == "put_layer" and _audible(op.get("lane")):
            named.add(op.get("trackId"))
        elif name == "insert_instance":
            named.update(_audible_layers((op.get("newVariant") or {}).get("layers")))
        elif name == "put_variant":
            named.update(_audible_layers((op.get("variant") or {}).get("layers")))
    return sorted(t for t in named if isinstance(t, str) and t not in known)


def missing_stem_tracks_in_doc(doc: Dict[str, Any], catalog: Dict[str, Any]) -> List[str]:
    """A doc's explicitly audible layers without a stem. Inert leftovers (a
    deleted track's off/fade/gain entry, kept for undo) are fine."""
    known = {t["id"] for t in catalog.get("tracks") or []}
    named: Set[str] = set()
    for variant in (doc.get("variants") or {}).values():
        named.update(_audible_layers(variant.get("layers")))
    return sorted(t for t in named if t not in known)


def unknown_scenes_in_ops(ops: List[Dict[str, Any]], catalog: Dict[str, Any]) -> List[str]:
    """NEW variants must be of a scene the bundle has (a restored variant of a
    deleted scene may come back via put_variant: it lowers as 'missing')."""
    known = {s["id"] for s in catalog.get("scenes") or []}
    scenes = {
        (op.get("newVariant") or {}).get("sceneId")
        for op in ops
        if op.get("op") == "insert_instance" and op.get("newVariant")
    }
    return sorted(s for s in scenes if isinstance(s, str) and s not in known)


# ---------------------------------------------------------------------------
# The engine's output, before it is stored
# ---------------------------------------------------------------------------

def _block_problems(block: Any, where: str, stems: Dict[str, Any], problems: List[str]) -> None:
    if not isinstance(block, dict) or block.get("kind") != "section":
        problems.append(f"{where}: must be a section block")
        return
    length = block.get("length_bars")
    qpb = qn_per_bar(block.get("time_signature") or "4/4")
    if not (_is_int(length) and 1 <= length <= MAX_BARS):
        problems.append(f"{where}.length_bars: must be an integer in [1, {MAX_BARS}]")
    for li, lane in enumerate(block.get("lanes") or []):
        lw = f"{where}.lanes[{li}]"
        if lane.get("stem_ref") not in stems:
            problems.append(f"{lw}.stem_ref: not among the lowered stems")
        enter = lane.get("enter_bar")
        if not (_is_int(enter) and enter >= 1):
            problems.append(f"{lw}.enter_bar: must be an integer ≥ 1")
        exit_bar = lane.get("exit_bar")
        if exit_bar is not None and not (_is_int(exit_bar) and _is_int(enter) and exit_bar > enter):
            problems.append(f"{lw}.exit_bar: must be an integer > enter_bar")
        # S-373: a lane starting / stopping inside its covering bar.
        for field in ("enter_inset_beats", "exit_inset_beats"):
            value = lane.get(field)
            if value is not None and not (_is_num(value) and 0 < value < qpb):
                problems.append(f"{lw}.{field}: must be a number in (0, {qpb:g}), inside one bar")
        for field in ("fade_in_beats", "fade_out_beats", "source_offset_beats"):
            value = lane.get(field)
            if value is not None and not (_is_num(value) and value >= 0):
                problems.append(f"{lw}.{field}: must be a finite number ≥ 0")
        gain = lane.get("gain_db")
        if gain is not None and not _is_num(gain):
            problems.append(f"{lw}.gain_db: must be a finite number")
        for field in ("fade_in_curve", "fade_out_curve"):
            if lane.get(field) is not None and lane[field] not in FADE_CURVES:
                problems.append(f"{lw}.{field}: unknown fade curve")
        points = lane.get("gain_points")
        if points is not None and not (
            isinstance(points, list)
            and all(isinstance(p, dict) and _is_num(p.get("beat")) and p["beat"] >= 0
                    and _is_num(p.get("db")) for p in points)
        ):
            problems.append(f"{lw}.gain_points: must be [{{beat ≥ 0, db}}] with finite numbers")


def lowered_problems(lowered: Any) -> List[str]:
    if not isinstance(lowered, dict) or not isinstance(lowered.get("blocks"), list):
        return ["lowered: no blocks"]
    stems = lowered.get("stems") or {}
    problems: List[str] = []
    for bi, block in enumerate(lowered["blocks"]):
        _block_problems(block, f"block {bi}", stems, problems)
    # S-385: the pickup bars' own block, before `blocks` (toContract puts it first).
    pickup = lowered.get("pickup")
    if pickup is not None:
        if not isinstance(pickup, dict):
            problems.append("pickup: must be an object")
        else:
            bars = pickup.get("bars")
            if not (_is_int(bars) and 1 <= bars <= MAX_PICKUP_BARS):
                problems.append(f"pickup.bars: must be an integer in [1, {MAX_PICKUP_BARS}]")
            beats = pickup.get("beats")
            if not (_is_num(beats) and beats > 0):
                problems.append("pickup.beats: must be a finite number > 0")
            block = pickup.get("block")
            _block_problems(block, "pickup.block", stems, problems)
            if isinstance(block, dict) and block.get("length_bars") != bars:
                problems.append("pickup.block.length_bars: must equal pickup.bars")
    return problems[:50]
