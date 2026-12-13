"""
Feedback carry-forward (2026-08-30): what a parent draft's GOOD/BAD/LOCK
verdicts still mean on a child draft, and copying the ones that still apply.

Feedback rows are keyed (draft_id, positional block_id) — nothing else. Every
child (remix, edit, restyle, refresh onto a re-pushed bundle, duel-apply)
started with an EMPTY feedback log, so a LOCK lapsed after one generation
and a re-push stranded every verdict on the old draft. The blueprint §10
promised "feedback carries across rebases for free"; this module is that
half, with the strict rule the product owner asked for:

  * A verdict carries to a child block ONLY if that block's LAYER ROSTER is
    byte-identical — the same set of (scene_id, track_id, content_hash) for
    every stem the block references. Any re-rendered, added or removed layer
    drops ALL of the block's verdicts, and the report names the layers.
  * LOCK and GOOD are sticky: they carry generation after generation until an
    explicit UNLOCK (an effective unlock simply produces no lock row).
  * BAD is consumed: it carries only while the block's RECIPE (lanes, fades,
    treatments, variation — everything that renders) is unchanged, i.e.
    nothing was done about it yet. A rerolled / redesigned / edited block
    drops its BAD. A seam BAD is consumed when that seam was rerolled.

Identity across drafts is `block_key`, NOT block_id (renumbered per draft)
and NOT section_handle (absent on flat contracts, and renumbered when the
desktop reorders scenes): sections are `sec:<scene_id>#<n>` (n = that
scene's ordinal instance in timeline order — the same numbering A1/A2 use),
blends are the pair of adjacent section keys, seams likewise, zones append
`:tail` / `:head`.

Everything above `carry_feedback_to_child` is pure and deterministic; the
carried rows are materialised as ordinary FeedbackEvent rows on the child
(compacted: at most one lock row and one good|bad row per target) with
`payload.carried_from`, so every existing `WHERE draft_id =` read — the fold,
the remix route, the worker's lock context, the SPA's dispositions — sees
them with no further change. The contract is never touched.
"""
import hashlib
import logging
from copy import deepcopy
from typing import Any, Dict, Iterable, List, Optional, Tuple

from app.services.arranger.contract import PICKUP_BLOCK_ID, canonical_json, is_pickup_block
from app.services.arranger.remix_service import SEAM_SUBTARGET_RE

logger = logging.getLogger(__name__)

# Keys stripped before recipe hashing: identity/labels that renumber across
# drafts without changing what renders (duel_service._HASH_EXCLUDED_KEYS),
# plus `bed`, which the worker pins post-hoc by seam block id.
_VOLATILE_KEYS = ("block_id", "section_handle", "seam_label", "scene_name", "bed")

REASON_BLOCK_GONE = "block_gone"
REASON_AUDIO_CHANGED = "audio_changed"
REASON_CONSUMED = "consumed"
# GOOD on a block whose layer roster survived but whose recipe (cells,
# entrances, treatments) the redesign rewrote: what was approved is not what
# the child plays, so the thumbs-up must not follow it.
REASON_RECIPE_CHANGED = "recipe_changed"

LayerKey = Tuple[str, str]  # (scene_id, track_id)


# ---------------------------------------------------------------------------
# Identity: block keys
# ---------------------------------------------------------------------------


def _sections(contract: Dict[str, Any]) -> List[Dict[str, Any]]:
    """The sections seams sit between: never the pickup bars (S-385), which
    lead to no seam (remix_service.seam_ids_for)."""
    return [
        b for b in contract.get("blocks") or []
        if b.get("kind") == "section" and not is_pickup_block(b)
    ]


def block_keys(contract: Dict[str, Any]) -> Dict[str, str]:
    """block_id → cross-draft key for every section and blend block."""
    keys: Dict[str, str] = {}
    seen: Dict[str, int] = {}
    blocks = contract.get("blocks") or []
    section_key_at: List[Optional[str]] = []
    for block in blocks:
        if is_pickup_block(block):
            # S-385: the pickup bars are their own target, never the first
            # section's scene ordinal (adding / removing them must not move
            # a verdict between the pickup and the section it leads in to).
            keys[PICKUP_BLOCK_ID] = "pickup"
            section_key_at.append("pickup")
        elif block.get("kind") == "section":
            scene = str(block.get("scene_id") or "")
            seen[scene] = seen.get(scene, 0) + 1
            key = f"sec:{scene}#{seen[scene]}"
            keys[str(block.get("block_id"))] = key
            section_key_at.append(key)
        else:
            section_key_at.append(None)
    for i, block in enumerate(blocks):
        if block.get("kind") == "section":
            continue
        before = next((k for k in reversed(section_key_at[:i]) if k), "")
        after = next((k for k in section_key_at[i + 1:] if k), "")
        keys[str(block.get("block_id"))] = f"blend:{before}>>>{after}"
    return keys


def seam_keys(contract: Dict[str, Any]) -> Dict[str, str]:
    """seam_NN / seam_NN:tail / seam_NN:head → cross-draft key. seam_NN is
    the boundary after the NN-th section (remix_service.seam_ids_for)."""
    section_keys = [block_keys(contract)[str(b.get("block_id"))] for b in _sections(contract)]
    out: Dict[str, str] = {}
    for i in range(1, len(section_keys)):
        base = f"seam:{section_keys[i - 1]}>>>{section_keys[i]}"
        out[f"seam_{i:02d}"] = base
        out[f"seam_{i:02d}:tail"] = f"{base}:tail"
        out[f"seam_{i:02d}:head"] = f"{base}:head"
    return out


def _seam_sections(contract: Dict[str, Any], seam_id: str) -> Optional[Tuple[str, str]]:
    """The (before, after) section block_ids a seam id sits between."""
    match = SEAM_SUBTARGET_RE.match(seam_id)
    ordinal = int(match.group(1)) if match else (
        int(seam_id[len("seam_"):]) if seam_id.startswith("seam_") and seam_id[len("seam_"):].isdigit() else None
    )
    if ordinal is None:
        return None
    sections = _sections(contract)
    if not 1 <= ordinal <= len(sections) - 1:
        return None
    return str(sections[ordinal - 1].get("block_id")), str(sections[ordinal].get("block_id"))


# ---------------------------------------------------------------------------
# Applicability: layer rosters + recipe hashes
# ---------------------------------------------------------------------------


def _walk_stem_refs(node: Any) -> Iterable[str]:
    """Every `stem_ref` value anywhere inside a block (lanes, treatments…)."""
    if isinstance(node, dict):
        for key, value in node.items():
            if key == "stem_ref" and isinstance(value, str):
                yield value
            else:
                yield from _walk_stem_refs(value)
    elif isinstance(node, list):
        for item in node:
            yield from _walk_stem_refs(item)


def layer_roster(block: Dict[str, Any], stem_refs: Dict[str, Any]) -> Dict[LayerKey, str]:
    """(scene_id, track_id) → content_hash for every stem the block references.
    Refs missing from stem_refs (generated beds, unknown handles) are ignored —
    they are not pushed layers."""
    roster: Dict[LayerKey, str] = {}
    for ref in _walk_stem_refs(block):
        stem = stem_refs.get(ref)
        if not isinstance(stem, dict):
            continue
        key = (str(stem.get("scene_id") or ""), str(stem.get("track_id") or ""))
        roster[key] = str(stem.get("content_hash") or "")
    return roster


def _layer_name(key: LayerKey, *refs_maps: Dict[str, Any]) -> str:
    for refs in refs_maps:
        for stem in refs.values():
            if not isinstance(stem, dict):
                continue
            if (str(stem.get("scene_id") or ""), str(stem.get("track_id") or "")) == key:
                return str(stem.get("name") or stem.get("source_name") or key[1])
    return key[1]


def roster_diff(
    parent_roster: Dict[LayerKey, str],
    child_roster: Dict[LayerKey, str],
    parent_refs: Dict[str, Any],
    child_refs: Dict[str, Any],
) -> Dict[str, List[str]]:
    """Which layers differ, by display name: changed (same identity, new
    hash), added (only in the child), removed (only in the parent)."""
    changed = sorted(
        _layer_name(k, child_refs, parent_refs)
        for k in parent_roster
        if k in child_roster and child_roster[k] != parent_roster[k]
    )
    added = sorted(_layer_name(k, child_refs) for k in child_roster if k not in parent_roster)
    removed = sorted(_layer_name(k, parent_refs) for k in parent_roster if k not in child_roster)
    return {"changed": changed, "added": added, "removed": removed}


def _rewrite_refs(node: Any, stem_refs: Dict[str, Any]) -> Any:
    """Copy of `node` with volatile keys dropped and every stem_ref rewritten
    from its positional id to the push-stable layer identity + content."""
    if isinstance(node, dict):
        out: Dict[str, Any] = {}
        for key, value in node.items():
            if key in _VOLATILE_KEYS:
                continue
            if key == "stem_ref" and isinstance(value, str):
                stem = stem_refs.get(value)
                if isinstance(stem, dict):
                    out[key] = "|".join(
                        str(stem.get(k) or "") for k in ("scene_id", "track_id", "content_hash")
                    )
                else:
                    out[key] = value
            else:
                out[key] = _rewrite_refs(value, stem_refs)
        return out
    if isinstance(node, list):
        return [_rewrite_refs(item, stem_refs) for item in node]
    return node


def block_recipe_hash(block: Dict[str, Any], stem_refs: Dict[str, Any]) -> str:
    """sha256 over WHAT RENDERS in one block, independent of positional ids:
    equal hash across drafts ⇔ the block would render the same audio."""
    payload = _rewrite_refs(deepcopy(block), stem_refs)
    return hashlib.sha256(canonical_json(payload).encode("utf-8")).hexdigest()


# ---------------------------------------------------------------------------
# Effective state of the parent's rows
# ---------------------------------------------------------------------------


def effective_state(rows: List[Dict[str, Any]]) -> Dict[str, Dict[str, Any]]:
    """Fold raw rows (insertion order) per target, keeping good and bad
    DISTINCT (effective_dispositions collapses good into 'keep'): lock sticky
    until unlock, last good/bad wins, unlock cancels only the lock."""
    state: Dict[str, Dict[str, Any]] = {}
    for row in rows:
        target = str(row.get("block_id") or "")
        entry = state.setdefault(
            target, {"locked": False, "last_gb": None, "hops": 0, "user_id": None}
        )
        verdict = row.get("verdict")
        if verdict == "lock":
            entry["locked"] = True
        elif verdict == "unlock":
            entry["locked"] = False
        elif verdict in ("good", "bad"):
            entry["last_gb"] = verdict
        payload = row.get("payload") or {}
        if isinstance(payload, dict):
            entry["hops"] = max(entry["hops"], int(payload.get("hops") or 0))
        if row.get("user_id") is not None:
            entry["user_id"] = row.get("user_id")
    return state


# ---------------------------------------------------------------------------
# Labels for the report
# ---------------------------------------------------------------------------


def _section_label(block: Dict[str, Any], key: str) -> str:
    handle = block.get("section_handle")
    if handle:
        return str(handle)
    n = key.rsplit("#", 1)[-1]
    return f"{block.get('scene_name') or block.get('scene_id') or 'section'} #{n}"


def _labels(contract: Dict[str, Any]) -> Dict[str, str]:
    """block_id / seam id → human label, section handles where they exist."""
    keys = block_keys(contract)
    labels: Dict[str, str] = {}
    blocks = contract.get("blocks") or []
    for block in blocks:
        bid = str(block.get("block_id"))
        if is_pickup_block(block):
            labels[bid] = "pickup"
        elif block.get("kind") == "section":
            labels[bid] = _section_label(block, keys[bid])
    for block in blocks:
        bid = str(block.get("block_id"))
        if block.get("kind") != "section":
            labels[bid] = str(block.get("seam_label") or f"{block.get('from_scene')}→{block.get('to_scene')}")
    sections = _sections(contract)
    for i in range(1, len(sections)):
        left = labels[str(sections[i - 1].get("block_id"))]
        right = labels[str(sections[i].get("block_id"))]
        labels[f"seam_{i:02d}"] = f"{left}→{right}"
        labels[f"seam_{i:02d}:tail"] = f"{left}→{right} (end of {left})"
        labels[f"seam_{i:02d}:head"] = f"{left}→{right} (start of {right})"
    return labels


# ---------------------------------------------------------------------------
# The classifier
# ---------------------------------------------------------------------------


def classify(
    parent_contract: Dict[str, Any],
    child_contract: Dict[str, Any],
    parent_rows: List[Dict[str, Any]],
    *,
    parent_draft_id: str,
    child_remix: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Decide, per parent target with an effective verdict, whether it still
    applies to the child. Returns {"rows": [...], "report": {...}} where rows
    are ready to become FeedbackEvent rows on the child (compacted) and the
    report lists what carried and what dropped, with reasons.

    `parent_rows` are full rows: block_id, verdict, user_id, payload.
    `child_remix` is the child contract's `remix` node (seam reroll marks)."""
    p_refs = parent_contract.get("stem_refs") or {}
    c_refs = child_contract.get("stem_refs") or {}
    p_blocks = {str(b.get("block_id")): b for b in parent_contract.get("blocks") or []}
    c_blocks = {str(b.get("block_id")): b for b in child_contract.get("blocks") or []}
    p_keys = block_keys(parent_contract)
    c_keys = block_keys(child_contract)
    c_by_key = {key: bid for bid, key in c_keys.items()}
    p_seams = seam_keys(parent_contract)
    c_seams = seam_keys(child_contract)
    c_seam_by_key = {key: sid for sid, key in c_seams.items()}
    labels = _labels(parent_contract)
    states = effective_state(parent_rows)
    seam_dispositions = (child_remix or {}).get("dispositions") or {}

    rows: List[Dict[str, Any]] = []
    dropped: List[Dict[str, Any]] = []
    carried_targets: List[Dict[str, str]] = []

    def drop(target: str, reason: str, layers: Optional[Dict[str, List[str]]] = None) -> None:
        dropped.append(
            {
                "target": target,
                "label": labels.get(target, target),
                "reason": reason,
                "changed_layers": sorted(
                    set((layers or {}).get("changed", []))
                    | set((layers or {}).get("added", []))
                    | set((layers or {}).get("removed", []))
                ),
            }
        )

    def emit(child_target: str, state: Dict[str, Any], verdicts: List[str], applicability: Dict[str, Any]) -> None:
        payload = {
            "carried_from": parent_draft_id,
            "hops": int(state["hops"]) + 1,
            "applicability": applicability,
        }
        for verdict in verdicts:
            rows.append(
                {
                    "block_id": child_target,
                    "verdict": verdict,
                    "user_id": state["user_id"],
                    "payload": deepcopy(payload),
                }
            )

    def block_change(p_bid: str, c_bid: str) -> Optional[Dict[str, List[str]]]:
        """None when the rosters are identical, else the diff."""
        p_roster = layer_roster(p_blocks[p_bid], p_refs)
        c_roster = layer_roster(c_blocks[c_bid], c_refs)
        if p_roster == c_roster:
            return None
        return roster_diff(p_roster, c_roster, p_refs, c_refs)

    # Blocks (sections + blends), in parent timeline order.
    for p_bid, p_key in p_keys.items():
        state = states.get(p_bid)
        if not state or (not state["locked"] and state["last_gb"] is None):
            continue
        c_bid = c_by_key.get(p_key)
        if c_bid is None:
            drop(p_bid, REASON_BLOCK_GONE)
            continue
        diff = block_change(p_bid, c_bid)
        if diff is not None:
            drop(p_bid, REASON_AUDIO_CHANGED, diff)
            continue
        recipe_same = block_recipe_hash(p_blocks[p_bid], p_refs) == block_recipe_hash(
            c_blocks[c_bid], c_refs
        )
        verdicts: List[str] = []
        if state["locked"]:
            verdicts.append("lock")
        if state["last_gb"] == "good":
            # A lock pins the recipe, so a locked GOOD always still applies;
            # an unlocked GOOD only while the block plays what was approved.
            if recipe_same or state["locked"]:
                verdicts.append("good")
            else:
                drop(p_bid, REASON_RECIPE_CHANGED)
        elif state["last_gb"] == "bad":
            if recipe_same:
                verdicts.append("bad")
            else:
                drop(p_bid, REASON_CONSUMED)
        if verdicts:
            emit(
                c_bid,
                state,
                verdicts,
                {
                    "block_key": p_key,
                    "parent_block_id": p_bid,
                    "roster": "identical",
                    "recipe": "same" if recipe_same else "changed",
                },
            )
            carried_targets.append({"target": c_bid, "label": labels.get(p_bid, p_bid)})

    # Seams + zones, in section order.
    for p_sid, p_key in p_seams.items():
        state = states.get(p_sid)
        if not state or state["last_gb"] is None:
            continue
        c_sid = c_seam_by_key.get(p_key)
        p_pair = _seam_sections(parent_contract, p_sid)
        c_pair = _seam_sections(child_contract, c_sid) if c_sid else None
        if c_sid is None or p_pair is None or c_pair is None:
            drop(p_sid, REASON_BLOCK_GONE)
            continue
        merged: Dict[str, List[str]] = {"changed": [], "added": [], "removed": []}
        changed = False
        for p_bid, c_bid in zip(p_pair, c_pair):
            diff = block_change(p_bid, c_bid)
            if diff is not None:
                changed = True
                for k in merged:
                    merged[k].extend(diff[k])
        if changed:
            drop(p_sid, REASON_AUDIO_CHANGED, merged)
            continue
        plain_child_seam = c_sid.split(":", 1)[0]
        if state["last_gb"] == "bad" and seam_dispositions.get(plain_child_seam) == "reroll":
            drop(p_sid, REASON_CONSUMED)
            continue
        emit(
            c_sid,
            state,
            [state["last_gb"]],
            {"block_key": p_key, "parent_block_id": p_sid, "roster": "identical", "recipe": None},
        )
        carried_targets.append({"target": c_sid, "label": labels.get(p_sid, p_sid)})

    return {
        "rows": rows,
        "report": {
            "parent_draft_id": parent_draft_id,
            "carried": len(carried_targets),
            "carried_targets": carried_targets,
            "dropped": dropped,
        },
    }


# ---------------------------------------------------------------------------
# DB-aware wrappers (thin)
# ---------------------------------------------------------------------------


def feedback_event_rows(db: Any, draft_id: Any) -> List[Dict[str, Any]]:
    """A draft's feedback rows with everything the classifier needs (NOT
    remix_service.feedback_event_dicts — that shape is asserted exactly)."""
    from app.models.arranger import FeedbackEvent

    rows = (
        db.query(FeedbackEvent)
        .filter(FeedbackEvent.draft_id == draft_id)
        .order_by(FeedbackEvent.id)
        .all()
    )
    return [
        {
            "block_id": r.block_id,
            "verdict": r.verdict,
            "user_id": r.user_id,
            "payload": r.payload,
            "created_at": r.created_at,
        }
        for r in rows
    ]


def _is_carried(row: Any) -> bool:
    payload = getattr(row, "payload", None) if not isinstance(row, dict) else row.get("payload")
    return isinstance(payload, dict) and bool(payload.get("carried_from"))


def carry_feedback_to_child(db: Any, child: Any, child_contract: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """Materialise the parent's still-applicable verdicts as rows on `child`.
    Adds rows to the session WITHOUT committing (the caller's transaction —
    the worker's `rendering` transition — commits them). Idempotent: a
    child that already holds carried rows is left alone. Never raises."""
    from app.models.arranger import Draft, FeedbackEvent

    try:
        if child.parent_draft_id is None:
            return None
        existing = db.query(FeedbackEvent).filter(FeedbackEvent.draft_id == child.id).all()
        if any(_is_carried(r) for r in existing):
            return None
        parent = db.get(Draft, child.parent_draft_id)
        if parent is None or not parent.contract:
            return None
        parent_rows = feedback_event_rows(db, parent.id)
        result = classify(
            parent.contract,
            child_contract,
            parent_rows,
            parent_draft_id=str(parent.id),
            child_remix=(child_contract or {}).get("remix"),
        )
        for row in result["rows"]:
            db.add(
                FeedbackEvent(
                    draft_id=child.id,
                    user_id=row["user_id"],
                    block_id=row["block_id"],
                    verdict=row["verdict"],
                    tap_time_seconds=None,
                    payload=row["payload"],
                )
            )
        logger.info(
            "arranger.feedback_carry parent=%s child=%s carried=%d dropped=%d",
            parent.id, child.id, result["report"]["carried"], len(result["report"]["dropped"]),
        )
        return result["report"]
    except Exception:  # noqa: BLE001 — carry must never fail a render
        logger.warning("arranger.feedback_carry failed for child=%s", getattr(child, "id", None), exc_info=True)
        return None


def carry_report(db: Any, child: Any) -> Optional[Dict[str, Any]]:
    """What GET /feedback reports about a child's inherited verdicts.
    `carried` counts the rows that actually exist on the child; `dropped` is
    recomputed against the parent's rows as of the child's render (later
    taps on the parent never carried, so they are not reported). None for a
    root draft or one whose parent is gone."""
    from app.models.arranger import Draft, FeedbackEvent

    if child.parent_draft_id is None:
        return None
    parent = db.get(Draft, child.parent_draft_id)
    if parent is None or not parent.contract:
        return None
    child_rows = db.query(FeedbackEvent).filter(FeedbackEvent.draft_id == child.id).all()
    carried_ids = {r.block_id for r in child_rows if _is_carried(r)}
    carried = len(carried_ids)
    if carried == 0 and child.status != "ready":
        return {"parent_draft_id": str(parent.id), "carried": 0, "pending": True, "dropped": []}
    cutoff = child.rendered_at or child.created_at
    parent_rows = [
        r for r in feedback_event_rows(db, parent.id)
        if cutoff is None or r["created_at"] is None or r["created_at"] <= cutoff
    ]
    result = classify(
        parent.contract,
        child.contract or {},
        parent_rows,
        parent_draft_id=str(parent.id),
        child_remix=(child.contract or {}).get("remix"),
    )
    return {
        "parent_draft_id": str(parent.id),
        "carried": carried,
        "pending": False,
        "dropped": result["report"]["dropped"],
    }
