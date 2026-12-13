"""
Section Duels — pure helpers (no I/O, no DB): recipe extraction, session
folding, knob scheduling, content hashing, feature derivation and the
Python splice fallback for Apply.

Vocabulary (wire contract, shared with the TS brain and the SPA):

  Recipe = { v:1, section: SectionBlock (block_id preserved),
             prev_blend: BlendBlock|None, next_blend: BlendBlock|None,
             neighbours: { prev: {block_id, section_handle, scene_id, form_role}|None,
                           next: ... },
             epoch_key: str,
             provenance: { vary_requested, vary_applied, force_mode, unit_salt,
                           escalations, side } }

A duel session is the ordered `duels` rows sharing (draft_id, block_id).
King-of-the-hill: `a` → the incumbent survives (streak + 1); `b` → the
challenger becomes the incumbent (streak 0); `both_bad` → streak 0 and the
next pair is two fresh challengers. Skip is never posted, so every row with
a winner is signal and every row without one is ignored by the fold.
"""
import hashlib
from copy import deepcopy
from typing import Any, Dict, List, Optional

from app.services.arranger.contract import canonical_json, is_pickup_block

# "hold" (brain-0.19.0) is an explicit chip only: loop the section's closing
# bars, or play through when it already loops. It never joins ONE_KNOB_CYCLE.
VARY_MODES = ("everything", "entry", "units", "hold")
ONE_KNOB_CYCLE = ("entry", "units")
SETTLE_WINS = 3

# Keys stripped before hashing: identity/labels that renumber across drafts
# without changing what renders.
_HASH_EXCLUDED_KEYS = ("block_id", "section_handle", "seam_label", "scene_name")


class NotASection(ValueError):
    """block_id is missing from the contract or is not a section block (the
    S-385 pickup bars are a section block but not a section: never duelled)."""


# ---------------------------------------------------------------------------
# Recipes
# ---------------------------------------------------------------------------


def _neighbour_identity(block: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    if block is None:
        return None
    return {
        "block_id": block.get("block_id"),
        "section_handle": block.get("section_handle"),
        "scene_id": block.get("scene_id"),
        "form_role": block.get("form_role"),
    }


def section_key(block: Dict[str, Any]) -> str:
    """Identity of a section ACROSS drafts: `section_handle|scene_id|form_role`.
    block_id is positional (renumbered per draft) and must not be used."""
    handle = block.get("section_handle") or block.get("block_id") or ""
    return f"{handle}|{block.get('scene_id') or ''}|{block.get('form_role') or ''}"


def section_handle_of(key: str) -> str:
    return key.split("|", 1)[0]


def section_recipe(contract: Dict[str, Any], block_id: str) -> Dict[str, Any]:
    """The draft's OWN version of a section as a Recipe: the block, its ≤2
    adjacent blend blocks and the neighbouring sections' identity. Raises
    NotASection for unknown ids or non-section blocks."""
    blocks: List[Dict[str, Any]] = list(contract.get("blocks") or [])
    index = next(
        (i for i, b in enumerate(blocks) if b.get("block_id") == block_id), None
    )
    if index is None or blocks[index].get("kind") != "section" or is_pickup_block(blocks[index]):
        raise NotASection(block_id)
    section = blocks[index]

    prev_blend = blocks[index - 1] if index > 0 and blocks[index - 1].get("kind") == "blend" else None
    next_blend = (
        blocks[index + 1]
        if index + 1 < len(blocks) and blocks[index + 1].get("kind") == "blend"
        else None
    )
    # S-385: the pickup bars are never a neighbour (the brain's duel.ts too).
    prev_section = next(
        (blocks[i] for i in range(index - 1, -1, -1)
         if blocks[i].get("kind") == "section" and not is_pickup_block(blocks[i])),
        None,
    )
    next_section = next(
        (blocks[i] for i in range(index + 1, len(blocks))
         if blocks[i].get("kind") == "section" and not is_pickup_block(blocks[i])),
        None,
    )
    epoch = int((contract.get("remix") or {}).get("epoch", 0) or 0)
    return {
        "v": 1,
        "section": deepcopy(section),
        "prev_blend": deepcopy(prev_blend) if prev_blend is not None else None,
        "next_blend": deepcopy(next_blend) if next_blend is not None else None,
        "neighbours": {
            "prev": _neighbour_identity(prev_section),
            "next": _neighbour_identity(next_section),
        },
        "epoch_key": str(epoch),
        "provenance": {
            "vary_requested": None,
            "vary_applied": None,
            "force_mode": None,
            "unit_salt": None,
            "escalations": 0,
            "side": "a",
        },
    }


def _strip_identity(block: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    if block is None:
        return None
    return {k: v for k, v in block.items() if k not in _HASH_EXCLUDED_KEYS}


def recipe_hash(recipe: Dict[str, Any]) -> str:
    """sha256 over WHAT RENDERS (section + adjacent blends) minus handles
    and neighbour identity: equal content ⇒ equal hash across drafts, so the
    worker can reuse a clip and Apply can tell "standing != the draft's"."""
    payload = {
        "section": _strip_identity(recipe.get("section")),
        "prev_blend": _strip_identity(recipe.get("prev_blend")),
        "next_blend": _strip_identity(recipe.get("next_blend")),
    }
    return hashlib.sha256(canonical_json(payload).encode("utf-8")).hexdigest()


# ---------------------------------------------------------------------------
# Session folding + knob scheduling
# ---------------------------------------------------------------------------


def _row_get(row: Any, name: str) -> Any:
    if isinstance(row, dict):
        return row.get(name)
    return getattr(row, name, None)


def _tried_mode_of(recipe: Dict[str, Any]) -> Optional[str]:
    prov = recipe.get("provenance") or {}
    forced = prov.get("force_mode")
    if forced:
        return str(forced)
    if prov.get("vary_applied") == "entry":
        variation = (recipe.get("section") or {}).get("variation")
        return str(variation) if variation else None
    return None


def fold_session(rows: List[Any]) -> Dict[str, Any]:
    """Fold a session's rows (creation order) into the standing state.

    a → incumbent wins (+1); b → challenger becomes incumbent (wins 0);
    both_bad → no incumbent, wins 0, reroll_both; rows without a winner are
    ignored — except that round numbering always advances past EVERY row so
    a queued/failed pair never shares a round salt with the next one."""
    incumbent: Optional[Dict[str, Any]] = None
    incumbent_hash: Optional[str] = None
    incumbent_duel_id: Optional[str] = None
    incumbent_round: Optional[int] = None
    wins = 0
    rounds = 0
    max_round = 0
    tried: List[str] = []
    reroll_both = False
    champion_side: Optional[str] = None

    for row in rows:
        max_round = max(max_round, int(_row_get(row, "round") or 0))
        winner = _row_get(row, "winner")
        if winner not in ("a", "b", "both_bad"):
            continue
        rounds += 1
        if winner == "a":
            incumbent = _row_get(row, "a_recipe")
            incumbent_hash = _row_get(row, "a_hash")
            if incumbent_duel_id is None or _row_get(row, "incumbent_side") is None:
                incumbent_duel_id = str(_row_get(row, "id"))
                incumbent_round = int(_row_get(row, "round") or 0)
            wins += 1
            champion_side = "a"
            reroll_both = False
            mode = _tried_mode_of(_row_get(row, "b_recipe") or {})
            if mode and mode not in tried:
                tried.append(mode)
        elif winner == "b":
            incumbent = _row_get(row, "b_recipe")
            incumbent_hash = _row_get(row, "b_hash")
            incumbent_duel_id = str(_row_get(row, "id"))
            incumbent_round = int(_row_get(row, "round") or 0)
            wins = 0
            champion_side = "b"
            reroll_both = False
            tried = []
        else:  # both_bad
            incumbent = None
            incumbent_hash = None
            incumbent_duel_id = None
            incumbent_round = None
            wins = 0
            champion_side = None
            reroll_both = True
            tried = []

    return {
        "incumbent": incumbent,
        "incumbent_hash": incumbent_hash,
        "incumbent_duel_id": incumbent_duel_id,
        "incumbent_round": incumbent_round,
        "incumbent_wins": wins,
        "rounds": rounds,
        "round_next": max_round + 1,
        "tried_modes": tried,
        "reroll_both": reroll_both,
        "champion_side": champion_side,
        "settled": wins >= SETTLE_WINS,
    }


def next_vary(session: Dict[str, Any], hint: Optional[str]) -> str:
    """Coarse-to-fine: a full reroll while the incumbent has no wins, then
    one knob at a time (entry / units alternating). An explicit hint wins."""
    if hint in VARY_MODES:
        return str(hint)
    wins = int(session.get("incumbent_wins") or 0)
    if wins == 0:
        return "everything"
    return ONE_KNOB_CYCLE[(wins - 1) % len(ONE_KNOB_CYCLE)]


def stage_for(vary: str) -> str:
    return "reroll" if vary == "everything" else "one_knob"


# ---------------------------------------------------------------------------
# Features (content-hash keyed; what Bradley-Terry reads in P3)
# ---------------------------------------------------------------------------


def _sha12(text: Optional[str]) -> str:
    return hashlib.sha256(str(text or "").encode("utf-8")).hexdigest()[:12]


def _enter_bucket(enter_bar: int, length_bars: int) -> str:
    if enter_bar <= 1:
        return "early"
    if length_bars <= 0 or enter_bar <= (length_bars // 2) + 1:
        return "mid"
    return "late"


def features_from_recipe(
    recipe: Dict[str, Any], stem_refs: Dict[str, Any]
) -> Dict[str, Any]:
    """Feature families for one recipe as ONE flat `{family: value|[values]}`
    dict (the shape duel_priors.normalize_features folds), emitted
    unconditioned AND `|after:<prev_form_role>`. Every item is keyed by stem
    CONTENT hash (sha12), never by stem_ref id or block_id, so features stay
    comparable across drafts and survive draft deletion.

      entry|<role>            entry mode (section.variation)
      len|<role>              section length in bars
      roles|<role>            sorted '+'-joined stem roles that play
      unit|<scene>/<group>    sha12 of the chosen alt-group member
      lane|<role>             SET of sha12 per playing stem
      lane_enter|<role>       SET of sha12@early|mid|late
      treat|<role>            SET of <type>@sha12
    """
    section = recipe.get("section") or {}
    role = str(section.get("form_role") or "section")
    prev = (recipe.get("neighbours") or {}).get("prev") or None
    after = (prev or {}).get("form_role")
    length = int(section.get("length_bars") or 0)
    lanes = list(section.get("lanes") or [])

    scalars: Dict[str, str] = {}
    sets: Dict[str, List[str]] = {}
    scalars[f"entry|{role}"] = str(section.get("variation") or "")
    scalars[f"len|{role}"] = str(length)

    stem_roles: List[str] = []
    lane_items: List[str] = []
    enter_items: List[str] = []
    for lane in lanes:
        ref = stem_refs.get(lane.get("stem_ref")) or {}
        sha = _sha12(ref.get("content_hash"))
        stem_roles.append(str(ref.get("role") or "?"))
        lane_items.append(sha)
        enter_items.append(f"{sha}@{_enter_bucket(int(lane.get('enter_bar') or 1), length)}")
        group = ref.get("alt_group_id")
        if group:
            scalars[f"unit|{ref.get('scene_id') or ''}/{group}"] = sha
    scalars[f"roles|{role}"] = "+".join(sorted(set(stem_roles)))
    sets[f"lane|{role}"] = sorted(set(lane_items))
    sets[f"lane_enter|{role}"] = sorted(set(enter_items))
    treat_items: List[str] = []
    for treatment in section.get("treatments") or []:
        ref = stem_refs.get(treatment.get("stem_ref")) or {}
        treat_items.append(f"{treatment.get('type')}@{_sha12(ref.get('content_hash'))}")
    sets[f"treat|{role}"] = sorted(set(treat_items))

    families: Dict[str, Any] = {}
    for key, value in scalars.items():
        families[key] = value
        if after:
            families[f"{key}|after:{after}"] = value
    for key, items in sets.items():
        families[key] = list(items)
        if after:
            families[f"{key}|after:{after}"] = list(items)
    return families


# ---------------------------------------------------------------------------
# Apply fallback (no brain): splice blocks only, never the matrix
# ---------------------------------------------------------------------------


def _splice_blend(
    blocks: List[Dict[str, Any]], index: int, blend: Optional[Dict[str, Any]]
) -> None:
    """Replace the blend at `index` in place when the recipe carries one and
    the slot really is a blend (positional adjacency, id preserved)."""
    if blend is None or not (0 <= index < len(blocks)):
        return
    if blocks[index].get("kind") != "blend":
        return
    replacement = deepcopy(blend)
    replacement["block_id"] = blocks[index]["block_id"]
    blocks[index] = replacement


def splice_recipe_fallback(
    contract: Dict[str, Any],
    winners: List[Dict[str, Any]],
    parent_draft_id: str,
    generator_version: str,
) -> Dict[str, Any]:
    """Child contract with each winner's section (+ adjacent blends) spliced
    by block_id. Blocks ONLY — `plan.matrix` is left as-is and each applied
    entry is flagged `matrix_patched: False` so the SPA/worker can tell a
    later matrix re-lowering may revert the section (the brain's `duel-apply`
    mode patches the matrix; this is the last resort)."""
    child = deepcopy(contract)
    blocks: List[Dict[str, Any]] = list(child.get("blocks") or [])
    applied: List[Dict[str, Any]] = []
    dispositions: Dict[str, str] = {b["block_id"]: "keep" for b in blocks if "block_id" in b}

    for winner in winners:
        block_id = str(winner["block_id"])
        recipe = winner["recipe"]
        index = next(
            (i for i, b in enumerate(blocks) if b.get("block_id") == block_id), None
        )
        if index is None or blocks[index].get("kind") != "section" or is_pickup_block(blocks[index]):
            raise NotASection(block_id)
        section = deepcopy(recipe["section"])
        section["block_id"] = block_id
        section.setdefault("section_handle", blocks[index].get("section_handle"))
        blocks[index] = section
        _splice_blend(blocks, index - 1, recipe.get("prev_blend"))
        _splice_blend(blocks, index + 1, recipe.get("next_blend"))
        dispositions[block_id] = "reroll"
        applied.append(
            {
                "block_id": block_id,
                "section_handle": section.get("section_handle"),
                "duel_id": str(winner.get("duel_id")),
                "round": int(winner.get("round") or 0),
                "matrix_patched": False,
            }
        )

    child["blocks"] = blocks
    plan = dict(child.get("plan") or {})
    plan["duel"] = {"applied": applied}
    child["plan"] = plan
    child["generator"] = {**(contract.get("generator") or {}), "version": generator_version}
    child["remix"] = {
        "parent_draft_id": parent_draft_id,
        "epoch": int((contract.get("remix") or {}).get("epoch", 0) or 0) + 1,
        "dispositions": dispositions,
    }
    return child
