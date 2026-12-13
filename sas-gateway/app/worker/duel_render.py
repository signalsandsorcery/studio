"""
Section Duel clip renderer: for one `duels` row, render side a and side b as
SHORT per-section clips — one loop of the previous section (phase-safe tail)
+ the incoming blend + the section itself — through the very same compiler
and audio-tool pipeline a full draft uses (normalize/limit included, so clip
loudness matches between sides), encode to AAC and upload under the draft's
prefix: drafts/<draft>/duel/<duel_id>/{a,b}.m4a.

Determinism/economy: a side whose recipe hash matches a clip already
rendered for this session reuses that object instead of re-rendering.
"""
import logging
import os
import shutil
from copy import deepcopy
from datetime import datetime
from typing import Any, Dict, List, Optional

from sqlalchemy.orm import Session

from app.config import settings
from app.models.arranger import Draft, Duel
from app.services.arranger.contract import is_pickup_block
from app.services.arranger.storage import TigrisStorage, draft_key
from app.worker import disk, render
from app.worker.compiler import (
    _LOOP_TYPE,
    _loop_range,
    _loop_window,
    compile_render_plan,
    contract_blob_hashes,
    qn_per_bar,
    source_offset,
)

logger = logging.getLogger(__name__)


def _loop_bars(section: Dict[str, Any], stem_refs: Dict[str, Any]) -> int:
    """The scene loop length: the longest loop among the section's playing
    stems (they share a scene, so normally one value); the section length
    when no lane resolves."""
    bars = [
        int((stem_refs.get(lane.get("stem_ref")) or {}).get("bars") or 0)
        for lane in section.get("lanes") or []
    ]
    bars = [b for b in bars if b > 0]
    return max(bars) if bars else max(1, int(section.get("length_bars") or 1))


def _loop_into_window(
    treatment: Dict[str, Any], start0: int, length: int, stem_bars: int
) -> List[Dict[str, Any]]:
    """A bar loop (brain-0.19.0) moved into a tail window starting after bar
    `start0`. Inside the window it just shifts. Straddling the window start it
    is split so every remaining bar replays the SAME source bar it does in the
    full render: a head piece finishing the interrupted window, then the loop
    re-aligned on its window start. A loop ending before the window vanishes."""
    span = _loop_range(treatment, length)
    if span is None:
        return []
    start, end = span
    if end <= start0:
        return []
    if start > start0:
        moved = deepcopy(treatment)
        moved["bar"] = start - start0
        return [moved]
    window, src = _loop_window(treatment, stem_bars)
    params = dict(treatment.get("params") or {})
    phase = (start0 + 1 - start) % window
    remaining = end - start0
    pieces: List[Dict[str, Any]] = []
    bar = 1
    if phase:
        head = min(window - phase, remaining)
        pieces.append({**deepcopy(treatment), "bar": 1,
                       "params": {**params, "bars": head, "window_bars": head, "src_bar": src + phase}})
        bar += head
        remaining -= head
    if remaining > 0:
        pieces.append({**deepcopy(treatment), "bar": bar,
                       "params": {**params, "bars": remaining, "window_bars": window, "src_bar": src}})
    return pieces


def truncate_tail(
    section: Dict[str, Any], keep_bars: int, loop_bars: Optional[int] = None
) -> Dict[str, Any]:
    """The section's final `keep_bars` (at least), PHASE-SAFE: the window
    starts on the largest multiple of the scene loop ≤ length − keep, so
    every lane sources its loop in phase exactly as the full render does
    (seam_bed's tail window, made loop-aligned). Lane enter/exit bars and
    treatment bars shift by the window start; lanes that already exited and
    treatments before the window are dropped; a lane already playing at the
    window start loses its fade-in (it is mid-stream, not entering) and, when
    it carries source_offset_beats, is re-phased to where its run is at the
    window's first downbeat. Sub-bar insets (S-373) are kept: an exit inset
    and a kept enter bar's inset are relative to bars that shift with the
    window; a lane already playing at the window start drops its
    enter_inset_beats with its fade-in (its entry is outside the window)."""
    length = int(section.get("length_bars") or 0)
    loop = max(1, int(loop_bars or keep_bars or 1))
    keep = max(1, min(int(keep_bars or loop), length)) if length > 0 else 0
    start0 = ((length - keep) // loop) * loop if length > keep else 0
    qpb = qn_per_bar(section.get("time_signature", "4/4"))
    out = deepcopy(section)
    out["length_bars"] = length - start0
    lanes: List[Dict[str, Any]] = []
    for lane in section.get("lanes") or []:
        enter = int(lane.get("enter_bar") or 1)
        exit_bar = lane.get("exit_bar")
        audible_end = (int(exit_bar) - 1 - start0) if exit_bar is not None else out["length_bars"]
        if audible_end < 1:
            continue
        shifted = deepcopy(lane)
        if enter <= start0:
            shifted["enter_bar"] = 1
            shifted["fade_in_beats"] = 0.0
            shifted.pop("enter_inset_beats", None)
            offset = source_offset(lane)
            if offset is not None:
                # The compiler takes it modulo the loop; bar start0 + 1 is
                # (start0 + 1 - enter) bars into the run.
                shifted["source_offset_beats"] = offset + (start0 + 1 - enter) * qpb
        else:
            shifted["enter_bar"] = enter - start0
        if exit_bar is not None:
            shifted["exit_bar"] = int(exit_bar) - start0
        lanes.append(shifted)
    out["lanes"] = lanes
    if section.get("treatments"):
        kept: List[Dict[str, Any]] = []
        for treatment in section["treatments"]:
            if treatment.get("type") == _LOOP_TYPE:
                kept.extend(_loop_into_window(treatment, start0, length, loop))
                continue
            bar = int(treatment.get("bar") or 0) - start0
            if bar < 1:
                continue
            moved = deepcopy(treatment)
            moved["bar"] = bar
            kept.append(moved)
        out["treatments"] = kept
    return out


def clip_contract(
    contract: Dict[str, Any],
    recipe: Dict[str, Any],
    lead_in_bars: Optional[int] = None,
) -> Dict[str, Any]:
    """A contract whose blocks are ONLY [truncated previous section, the
    incoming blend, the recipe's section] — everything else (stem_refs, mix,
    generated_refs, master settings) rides along verbatim so the compiler
    and the mastering steps behave exactly as in a full render."""
    blocks: List[Dict[str, Any]] = list(contract.get("blocks") or [])
    stem_refs: Dict[str, Any] = contract.get("stem_refs") or {}
    section = deepcopy(recipe["section"])
    prev_identity = (recipe.get("neighbours") or {}).get("prev") or {}
    prev_section: Optional[Dict[str, Any]] = None
    if prev_identity.get("block_id"):
        prev_section = next(
            (b for b in blocks
             if b.get("block_id") == prev_identity["block_id"] and b.get("kind") == "section"),
            None,
        )
    if prev_section is None:
        index = next(
            (i for i, b in enumerate(blocks) if b.get("block_id") == section.get("block_id")),
            None,
        )
        if index is not None:
            prev_section = next(
                (blocks[i] for i in range(index - 1, -1, -1)
                 if blocks[i].get("kind") == "section" and not is_pickup_block(blocks[i])),
                None,
            )
    out_blocks: List[Dict[str, Any]] = []
    if prev_section is not None:
        loop = _loop_bars(prev_section, stem_refs)
        out_blocks.append(truncate_tail(prev_section, int(lead_in_bars or loop), loop))
        if recipe.get("prev_blend") is not None:
            out_blocks.append(deepcopy(recipe["prev_blend"]))
    out_blocks.append(section)
    clip = {k: deepcopy(v) for k, v in contract.items() if k != "blocks"}
    clip["blocks"] = out_blocks
    return clip


def _reusable_key(db: Session, duel: Duel, side: str) -> Optional[str]:
    """A clip already rendered for this session with the same recipe hash
    (the incumbent survives round after round; b's clip becomes next round's
    a). Only ready rows of the same draft + block qualify."""
    if duel.draft_id is None:
        return None
    wanted = duel.a_hash if side == "a" else duel.b_hash
    rows = (
        db.query(Duel)
        .filter(
            Duel.draft_id == duel.draft_id,
            Duel.block_id == duel.block_id,
            Duel.state == "ready",
            Duel.id != duel.id,
        )
        .order_by(Duel.created_at.desc())
        .all()
    )
    for row in rows:
        if row.a_key and row.a_hash == wanted:
            return row.a_key
        if row.b_key and row.b_hash == wanted:
            return row.b_key
    return None


def render_duel(db: Session, storage: TigrisStorage, duel: Duel) -> None:
    """Render both clips of one duel row. Raises RenderError on failure."""
    draft = db.get(Draft, duel.draft_id) if duel.draft_id is not None else None
    if draft is None:
        raise render.RenderError("duel's draft vanished")
    user_id = str(duel.user_id)
    project_id = str(duel.project_id)
    contract = draft.contract

    work_dir = os.path.join(settings.arranger_data_dir, "duels", str(duel.id))
    cache_dir = os.path.join(settings.arranger_data_dir, "blobs")
    disk.hold_dir(work_dir)  # S-384: the cleanup sweep leaves it alone
    try:
        os.makedirs(work_dir, exist_ok=True)
        hashes = contract_blob_hashes(contract)  # stems + J14 sidecars + beds
        blob_paths = render.ensure_blobs(storage, user_id, project_id, hashes, cache_dir)

        keys: Dict[str, str] = {}
        for side in ("a", "b"):
            reused = _reusable_key(db, duel, side)
            if reused:
                keys[side] = reused
                continue
            recipe = duel.a_recipe if side == "a" else duel.b_recipe
            side_dir = os.path.join(work_dir, side)
            os.makedirs(side_dir, exist_ok=True)
            clip = clip_contract(contract, recipe)
            plan = compile_render_plan(clip, blob_paths, side_dir)
            render.execute_plan(plan, side_dir, blob_paths=blob_paths)
            master = plan["master_wav"]
            m4a_path = os.path.join(side_dir, f"{side}.m4a")
            render._run([settings.arranger_ffmpeg_path, "-y", "-loglevel", "error",
                         "-i", master, "-c:a", "aac", "-b:a", "192k",
                         "-movflags", "+faststart", m4a_path], "encode")
            key = draft_key(user_id, project_id, str(draft.id), f"duel/{duel.id}/{side}.m4a")
            storage.upload_file(m4a_path, key, content_type="audio/mp4")
            keys[side] = key

        duel.a_key = keys["a"]
        duel.b_key = keys["b"]
        duel.state = "ready"
        duel.rendered_at = datetime.utcnow()
        duel.error = None
        db.commit()
        logger.info(
            "arranger.duel_rendered duel=%s draft=%s block=%s round=%s",
            duel.id, duel.draft_id, duel.block_id, duel.round,
        )
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)
        disk.release_dir(work_dir)
