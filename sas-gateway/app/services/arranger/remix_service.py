"""
Remix (blueprint Phase 4, flat-generator edition): per-block dispositions from
feedback → a child contract where LOCKed/kept blocks are copied VERBATIM
(byte-identical subtrees ⇒ identical rendered block audio, by renderer
determinism) and BAD blocks are rebuilt with a seeded VARIATION that must
differ from the parent's.

Variation is the flat generator's stochastic dimension (Stage G-lite until the
Phase 3 brain lands):
  sections — layer-entry permutations over the additive build:
    ladder (default) | reverse (color first, groove last) | all_in | stagger
  blends — wide (up to 4 bars) | tight (up to 2 bars)

Everything is deterministic: variation choice = sha256(seed|block_id|epoch),
so the same feedback on the same draft always yields the same child contract.
"""
import hashlib
import re
from copy import deepcopy
from typing import Any, Dict, List, Optional

from app.services.arranger.contract import PICKUP_BLOCK_ID, is_pickup_block
from app.services.arranger.flat_generator import (
    FADE_IN_BEATS,
    _bucket_for_role,
)

SECTION_VARIATIONS = ("ladder", "reverse", "all_in", "stagger")
BLEND_VARIATIONS = ("wide", "tight")

# The seam sub-target grammar, shared verbatim with the web client
# (feedbackTargets.ts parseTargetId): a seam's tail is the outgoing section's
# edge bars, its head the incoming section's first bar. Anything else — bad
# zone name, out-of-range ordinal — is an unknown block and 422s.
SEAM_SUBTARGET_RE = re.compile(r"^seam_(\d{2}):(tail|head)$")


def _pick(options: tuple, exclude: Optional[str], seed: int, block_id: str, epoch: int) -> str:
    digest = hashlib.sha256(f"{seed}|{block_id}|{epoch}".encode("utf-8")).digest()
    pool = [o for o in options if o != exclude] or list(options)
    return pool[digest[0] % len(pool)]


def seam_ids_for(contract: Dict[str, Any]) -> List[str]:
    """Synthetic feedback targets for the boundary AFTER each section tile:
    seam_01 … seam_{S-1}. Seams exist between EVERY adjacent section pair —
    with or without a blend block — because "the transition from one section
    to the next" is the user's unit of feedback, not the audio block. A
    desktop draft's pickup bars (S-385) are not a section and lead to no seam,
    so the ids are the same with and without them (as the web's
    feedbackTargets.ts counts)."""
    section_count = sum(
        1 for b in contract.get("blocks", [])
        if b.get("kind") == "section" and not is_pickup_block(b)
    )
    return [f"seam_{i:02d}" for i in range(1, section_count)]


def seam_subtarget_ids_for(contract: Dict[str, Any]) -> List[str]:
    """Zone-level feedback targets within each seam: `seam_NN:tail` (how the
    outgoing section ends — its fades, its final-bar fill) and `seam_NN:head`
    (how the incoming section arrives). Synthetic like seam ids, so every
    draft with two sections accepts them retroactively. Verdict policy is the
    seams' own: good/bad only, never lock."""
    return [
        f"{seam_id}:{zone}"
        for seam_id in seam_ids_for(contract)
        for zone in ("tail", "head")
    ]


def feedback_event_dicts(db: Any, draft_id: Any) -> List[Dict[str, Any]]:
    """A draft's feedback rows as the plain dicts effective_dispositions
    folds — ORM rows are NOT subscriptable, so every caller must convert
    through here (the 2026-08-06 worker crash was a raw-row call site)."""
    from app.models.arranger import FeedbackEvent

    rows = (
        db.query(FeedbackEvent)
        .filter(FeedbackEvent.draft_id == draft_id)
        .order_by(FeedbackEvent.id)
        .all()
    )
    return [{"block_id": r.block_id, "verdict": r.verdict} for r in rows]


def effective_dispositions(
    events: List[Dict[str, Any]], block_ids: List[str]
) -> Dict[str, str]:
    """Fold raw feedback events (in insertion order) into per-block
    dispositions: lock → 'lock', good → 'keep', bad → 'reroll', none → 'keep'.
    An unlock cancels ONLY a lock — an earlier good/bad verdict survives it."""
    locked: Dict[str, bool] = {}
    last_gb: Dict[str, str] = {}
    for event in events:
        block_id = event["block_id"]
        verdict = event["verdict"]
        if verdict == "lock":
            locked[block_id] = True
        elif verdict == "unlock":
            locked[block_id] = False
        elif verdict in ("good", "bad"):
            last_gb[block_id] = verdict
    out: Dict[str, str] = {}
    for block_id in block_ids:
        if locked.get(block_id):
            out[block_id] = "lock"
        elif last_gb.get(block_id) == "bad":
            out[block_id] = "reroll"
        else:
            out[block_id] = "keep"
    return out


def keep_pickup(dispositions: Dict[str, str]) -> Dict[str, str]:
    """S-385: a BAD verdict on the pickup bars never rerolls them — they are
    the first section's lead-in, made by the desktop's lowering — so the
    pickup is kept (a lock stays a lock). Returns a copy only when it changes."""
    if dispositions.get(PICKUP_BLOCK_ID) != "reroll":
        return dispositions
    return {**dispositions, PICKUP_BLOCK_ID: "keep"}


def restore_pickup(
    parent_contract: Dict[str, Any], child: Dict[str, Any], dispositions: Dict[str, str]
) -> Dict[str, Any]:
    """S-385: the brain's child carries the parent's pickup block verbatim —
    unless the first section was rerolled: then the brain refilled the pickup
    from the new section (refillPickup, brain-0.23.0) and that refill stands."""
    blocks = parent_contract.get("blocks") or []
    pickup = next((b for b in blocks if is_pickup_block(b)), None)
    if pickup is None or not isinstance(child.get("blocks"), list):
        return child
    first = next((b for b in blocks if b.get("kind") == "section" and not is_pickup_block(b)), None)
    if first is not None and dispositions.get(str(first.get("block_id"))) == "reroll":
        return child
    child["blocks"] = [deepcopy(pickup) if is_pickup_block(b) else b for b in child["blocks"]]
    return child


def _section_lanes_for_variation(
    block: Dict[str, Any], stem_refs: Dict[str, Any], variation: str
) -> List[Dict[str, Any]]:
    refs = [lane["stem_ref"] for lane in block["lanes"]]
    bars = 0
    for ref in refs:
        bars = int(stem_refs[ref]["bars"])
        break
    repeats = max(1, int(block["length_bars"]) // bars) if bars else 1

    lanes: List[Dict[str, Any]] = []
    for i, ref in enumerate(refs):
        bucket = _bucket_for_role(stem_refs[ref].get("role"))
        if repeats <= 1:
            enter_pass = 0
        elif variation == "ladder":
            enter_pass = (bucket * repeats) // 4
        elif variation == "reverse":
            enter_pass = ((3 - bucket) * repeats) // 4
        elif variation == "all_in":
            enter_pass = 0
        else:  # stagger — per-lane rotation independent of role buckets
            enter_pass = i % repeats
        lanes.append(
            {
                "stem_ref": ref,
                "enter_bar": enter_pass * bars + 1,
                "fade_in_beats": FADE_IN_BEATS if enter_pass > 0 else 0.0,
            }
        )
    return lanes


def _reroll_block(
    block: Dict[str, Any],
    stem_refs: Dict[str, Any],
    seed: int,
    epoch: int,
) -> Dict[str, Any]:
    rebuilt = deepcopy(block)
    if block["kind"] == "section":
        current = block.get("variation", "ladder")
        variation = _pick(SECTION_VARIATIONS, current, seed, block["block_id"], epoch)
        rebuilt["variation"] = variation
        rebuilt["lanes"] = _section_lanes_for_variation(block, stem_refs, variation)
    else:  # blend
        current = block.get("variation", "wide")
        variation = _pick(BLEND_VARIATIONS, current, seed, block["block_id"], epoch)
        rebuilt["variation"] = variation
        # Blend length: 'wide' keeps up to 4 bars, 'tight' halves to up to 2 —
        # bounded by the participating scenes' loop lengths via the parent's
        # length (which already respected them).
        base = int(block.get("base_length_bars", block["length_bars"]))
        rebuilt["base_length_bars"] = base
        rebuilt["length_bars"] = base if variation == "wide" else max(1, min(2, base))
    return rebuilt


def build_remix_contract(
    parent_contract: Dict[str, Any],
    parent_draft_id: str,
    dispositions: Dict[str, str],
    generator_version: str,
) -> Dict[str, Any]:
    """Child contract from a parent + per-block dispositions. Pure/deterministic."""
    seed = int(parent_contract.get("generator", {}).get("seed", 0))
    epoch = int(parent_contract.get("remix", {}).get("epoch", 0)) + 1
    stem_refs = parent_contract["stem_refs"]
    dispositions = keep_pickup(dispositions)

    blocks_out: List[Dict[str, Any]] = []
    applied: Dict[str, str] = {}
    for block in parent_contract["blocks"]:
        block_id = block["block_id"]
        disposition = dispositions.get(block_id, "keep")
        applied[block_id] = disposition
        if disposition == "reroll":
            blocks_out.append(_reroll_block(block, stem_refs, seed, epoch))
        else:
            blocks_out.append(deepcopy(block))

    contract = deepcopy(parent_contract)
    contract["blocks"] = blocks_out
    contract["generator"] = {
        **parent_contract.get("generator", {}),
        "version": generator_version,
    }
    # Seam verdicts have no block to disposition, but the contract must carry
    # them: seam_bed reads contract.remix to salt a thumbed-down seam's bed
    # seed (a locked splice restores the old bed_request verbatim — without
    # the salt, a BAD seam would regenerate the identical bed forever).
    for sid, disposition in dispositions.items():
        if sid.startswith("seam_"):
            applied[sid] = disposition
    contract["remix"] = {
        "parent_draft_id": parent_draft_id,
        "epoch": epoch,
        "dispositions": applied,
    }
    return contract
