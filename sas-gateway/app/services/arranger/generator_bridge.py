"""
Bridge to the TypeScript musical brain (sas-arranger/packages/generator,
bundled to vendor/generator.mjs — blueprint §3 language split: TS owns musical
decisions). Falls back to the Python flat generator / remix service whenever
node or the bundle is unavailable (tests, dev without a bundle) or the brain
misbehaves — draft creation must never fail because the brain hiccuped.
"""
import json
import logging
import os
import shutil
import subprocess
from copy import deepcopy
from typing import Any, Dict, List, Optional

from app.config import settings
from app.services.arranger import remix_service
from app.services.arranger.flat_generator import build_flat_contract

logger = logging.getLogger(__name__)

_BRAIN_TIMEOUT_SECONDS = 30


def _node_invocation() -> Optional[list]:
    js_path = settings.arranger_generator_js_path
    node = shutil.which(settings.arranger_node_path)
    if node and js_path and os.path.isfile(js_path):
        return [node, js_path]
    return None


def run_brain_raw(
    payload: Dict[str, Any], errors: Optional[list] = None
) -> Optional[Dict[str, Any]]:
    """Invoke the TS brain with any CLI mode; parsed JSON or None on failure.

    `errors` (optional caller-owned list) collects the brain's own words on
    failure — enforceLocks violations especially ("locked section 5 does not
    exist…"). The LLM retry prompt quotes them so the model learns WHAT it
    violated instead of guessing from "rejected"."""
    cmd = _node_invocation()
    if cmd is None:
        return None
    try:
        proc = subprocess.run(
            cmd,
            input=json.dumps(payload).encode("utf-8"),
            capture_output=True,
            timeout=_BRAIN_TIMEOUT_SECONDS,
        )
        if proc.returncode != 0:
            detail = proc.stderr.decode("utf-8", "replace").strip()[-500:]
            logger.warning(
                "arranger brain failed (exit %d): %s", proc.returncode, detail,
            )
            if errors is not None and detail:
                errors.append(detail)
            return None
        doc = json.loads(proc.stdout.decode("utf-8"))
        return doc if isinstance(doc, dict) else None
    except (subprocess.TimeoutExpired, ValueError, OSError) as exc:
        logger.warning("arranger brain unavailable (%s); falling back", exc)
        if errors is not None:
            errors.append(repr(exc))
        return None


def _run_brain(payload: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    contract = run_brain_raw(payload)
    if contract is None:
        return None
    if (
        contract.get("contract_version") != "arrangement/0"
        or not isinstance(contract.get("blocks"), list)
        or not contract["blocks"]
    ):
        logger.warning("arranger brain returned an invalid contract; falling back")
        return None
    return contract


def generate_contract(
    manifest: Dict[str, Any], bundle_hash: str, seed: int, generator_version: str,
    priors: Optional[Dict[str, Any]] = None,
    brief: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """`priors` (Section Duels P3): the project's Bradley–Terry blob, or None
    — the key is OMITTED when None so the brain's output is byte-identical.
    `brief` (theme brief, brain-0.18.0): the project's per-scene tiers/pins/
    order, same omit-when-None contract."""
    brain = _run_brain(
        {"mode": "generate", "manifest": manifest, "bundle_hash": bundle_hash, "seed": seed,
         "ai_seams": bool(settings.arranger_ai_seams and settings.sas_inference_url),
         "assets": bool(settings.arranger_mix_assets),
         "alt_tracks": bool(settings.arranger_alt_tracks),
         "implicit_alts": bool(settings.arranger_implicit_alts),
         "peak_fill": bool(settings.arranger_peak_fill),
         **({"priors": priors} if priors else {}),
         **({"brief": brief} if brief else {})}
    )
    if brain is not None:
        return brain
    return build_flat_contract(manifest, bundle_hash, seed, generator_version)


def refresh_contract(
    manifest: Dict[str, Any],
    bundle_hash: str,
    seed: int,
    parent_contract: Dict[str, Any],
    parent_manifest: Optional[Dict[str, Any]],
    parent_draft_id: str,
    generator_version: str,
    priors: Optional[Dict[str, Any]] = None,
    brief: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Carry a parent draft's arrangement onto a NEWER bundle (identity-
    remapped matrix + same seed — never a random new mix). Brain absent →
    flat fallback, the same last resort every other mode has. `priors` and
    `brief` as in generate_contract: omitted when None so the output is
    byte-identical."""
    brain = _run_brain(
        {
            "mode": "refresh",
            "manifest": manifest,
            "bundle_hash": bundle_hash,
            "seed": seed,
            "parent_contract": parent_contract,
            "parent_manifest": parent_manifest,
            "parent_draft_id": parent_draft_id,
            "ai_seams": bool(settings.arranger_ai_seams and settings.sas_inference_url),
            "assets": bool(settings.arranger_mix_assets),
            "alt_tracks": bool(settings.arranger_alt_tracks),
            "implicit_alts": bool(settings.arranger_implicit_alts),
            "peak_fill": bool(settings.arranger_peak_fill),
            **({"priors": priors} if priors else {}),
            **({"brief": brief} if brief else {}),
        }
    )
    if brain is not None:
        return brain
    return build_flat_contract(manifest, bundle_hash, seed, generator_version)


def remix_contract(
    parent_contract: Dict[str, Any],
    parent_draft_id: str,
    dispositions: Dict[str, str],
    generator_version: str,
    priors: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    dispositions = remix_service.keep_pickup(dispositions)  # S-385
    brain = _run_brain(
        {
            "mode": "remix",
            "parent_contract": parent_contract,
            "parent_draft_id": parent_draft_id,
            "dispositions": dispositions,
            **({"priors": priors} if priors else {}),
        }
    )
    if brain is not None:
        applied = (brain.get("remix") or {}).get("dispositions")
        return remix_service.restore_pickup(
            parent_contract, brain, applied if isinstance(applied, dict) else dispositions
        )
    return remix_service.build_remix_contract(
        parent_contract, parent_draft_id, dispositions, generator_version
    )


# ---------------------------------------------------------------------------
# Section Duels (brain modes `duel` / `duel-apply`; Python fallbacks)
# ---------------------------------------------------------------------------

_DUEL_FALLBACK_ESCALATIONS = 6


def _feature_flags() -> Dict[str, Any]:
    return {
        "ai_seams": bool(settings.arranger_ai_seams and settings.sas_inference_url),
        "assets": bool(settings.arranger_mix_assets),
        "alt_tracks": bool(settings.arranger_alt_tracks),
        "implicit_alts": bool(settings.arranger_implicit_alts),
        "peak_fill": bool(settings.arranger_peak_fill),
    }


def _valid_recipe(doc: Optional[Dict[str, Any]], block_id: str) -> bool:
    if not isinstance(doc, dict) or doc.get("v") != 1:
        return False
    section = doc.get("section")
    return (
        isinstance(section, dict)
        and section.get("block_id") == block_id
        and section.get("kind") == "section"
        and isinstance(section.get("lanes"), list)
    )


def _duel_fallback(
    parent_contract: Dict[str, Any],
    block_id: str,
    round: int,
    vary: str,
    side: str,
    incumbent: Optional[Dict[str, Any]],
    tried_modes: Optional[List[str]] = None,
) -> Dict[str, Any]:
    """Brain-absent challenger: the flat remix reroll of the section (a
    different seeded VARIATION) with the incumbent's blends copied verbatim.
    Epoch 10_000 + round keeps duel salts clear of remix epochs; side 'a'
    (a fresh incumbent after both_bad) lands in a second band so the two
    fresh recipes of one pair differ.

    The flat generator's ONLY knob is the entry pattern, so provenance
    reports `vary_applied: 'entry'` with the chosen variation as
    `force_mode` — that is what lets fold_session record it as tried and
    this fallback skip variations the incumbent already beat. Escalates the
    epoch while the reroll is inaudible (identical lanes AND variation)."""
    from app.services.arranger import duel_service

    base = incumbent if incumbent is not None else duel_service.section_recipe(
        parent_contract, block_id
    )
    base_section = base["section"]
    stem_refs = parent_contract["stem_refs"]
    seed = int((parent_contract.get("generator") or {}).get("seed", 0) or 0)
    epoch = (10_000 if side == "b" else 20_000) + int(round)
    exclude = set(tried_modes or ()) | {base_section.get("variation", "ladder")}
    pool = tuple(v for v in remix_service.SECTION_VARIATIONS if v not in exclude) or tuple(
        v for v in remix_service.SECTION_VARIATIONS
        if v != base_section.get("variation", "ladder")
    )

    def _attempt(salt: int) -> Dict[str, Any]:
        rebuilt = remix_service._reroll_block(base_section, stem_refs, seed, salt)
        if rebuilt["variation"] not in pool:
            variation = remix_service._pick(pool, None, seed, block_id, salt)
            rebuilt["variation"] = variation
            rebuilt["lanes"] = remix_service._section_lanes_for_variation(
                base_section, stem_refs, variation
            )
        return rebuilt

    escalations = 0
    rebuilt = _attempt(epoch)
    while (
        rebuilt.get("lanes") == base_section.get("lanes")
        and rebuilt.get("variation") == base_section.get("variation")
        and escalations < _DUEL_FALLBACK_ESCALATIONS
    ):
        escalations += 1
        rebuilt = _attempt(epoch + 1_000 * escalations)
    rebuilt["block_id"] = block_id
    return {
        "v": 1,
        "section": rebuilt,
        "prev_blend": deepcopy(base.get("prev_blend")),
        "next_blend": deepcopy(base.get("next_blend")),
        "neighbours": deepcopy(base.get("neighbours") or {"prev": None, "next": None}),
        "epoch_key": f"{base.get('epoch_key') or '0'}.d{int(round)}",
        "provenance": {
            "vary_requested": vary,
            "vary_applied": "entry",
            "force_mode": rebuilt["variation"],
            "unit_salt": None,
            "escalations": escalations,
            "side": side,
        },
    }


def duel_challenger(
    parent_contract: Dict[str, Any],
    block_id: str,
    round: int,
    vary: str,
    side: str,
    incumbent: Optional[Dict[str, Any]] = None,
    tried_modes: Optional[List[str]] = None,
) -> Dict[str, Any]:
    """One challenger Recipe (or a fresh incumbent when side == 'a') for one
    section via the brain's `duel` mode; Python reroll fallback otherwise."""
    payload: Dict[str, Any] = {
        "mode": "duel",
        "parent_contract": parent_contract,
        "block_id": block_id,
        "round": int(round),
        "vary": vary,
        "side": side,
        **_feature_flags(),
    }
    if incumbent is not None:
        payload["incumbent"] = incumbent
    if tried_modes:
        payload["tried_modes"] = list(tried_modes)
    brain = run_brain_raw(payload)
    if _valid_recipe(brain, block_id):
        return brain  # type: ignore[return-value]
    if brain is not None:
        logger.warning("arranger brain returned an invalid duel recipe; falling back")
    return _duel_fallback(
        parent_contract, block_id, round, vary, side, incumbent, tried_modes
    )


def duel_apply(
    parent_contract: Dict[str, Any],
    parent_draft_id: str,
    winners: List[Dict[str, Any]],
    generator_version: str,
    manifest: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Splice standing winners into a child contract via the brain's
    `duel-apply` mode (blocks + `plan.matrix` patched). Fallback: blocks only,
    flagged `matrix_patched: False` in `plan.duel`."""
    from app.services.arranger import duel_service

    payload: Dict[str, Any] = {
        "mode": "duel-apply",
        "parent_contract": parent_contract,
        "parent_draft_id": parent_draft_id,
        "winners": winners,
        **_feature_flags(),
    }
    if manifest is not None:
        payload["manifest"] = manifest
    brain = _run_brain(payload)
    if brain is not None:
        return brain
    return duel_service.splice_recipe_fallback(
        parent_contract, winners, parent_draft_id, generator_version
    )
