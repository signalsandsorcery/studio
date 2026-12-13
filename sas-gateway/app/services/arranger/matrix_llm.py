"""
LLM matrix arranger — the worker-side half of the "matrix of layers and
labels in, matrix of layers and labels out" interface (blueprint §6 hybrid,
made concrete 2026-08-06).

Split of responsibilities:
  TS brain (matrix-prompt mode)  — deterministic prompt text from the manifest
  THIS module                    — the ONE Gemini call, validate-and-repair,
                                   user-billed token accounting
  TS brain (lower-matrix mode)   — grid → arrangement/0 contract (runs→lanes,
                                   scene edges→handoff blends)

The LLM never touches audio, frames, or the contract schema — it fills a
labeled grid. Its validated matrix is snapshotted inside the contract, so
drafts stay 100% reproducible. EVERY failure path returns None and the
caller keeps the procedural contract — draft rendering never fails because
the LLM hiccuped. Called for NEW arrangements only, never remixes.
"""
import concurrent.futures
import json
import logging
import re
from typing import Any, Dict, Optional

from sqlalchemy.orm import Session

from app.config import settings
from app.services.arranger.generator_bridge import run_brain_raw

logger = logging.getLogger(__name__)

_MAX_ATTEMPTS = 2
_ESTIMATED_TOKENS = 12_000  # pre-check estimate: prompt + grid response


def _strip_fences(text: str) -> str:
    text = text.strip()
    match = re.match(r"^```(?:json)?\s*(.*?)\s*```$", text, re.DOTALL)
    return match.group(1) if match else text


def _call_gemini(prompt: str, model: Optional[str] = None) -> tuple[str, int]:
    """One Gemini call → (response text, total tokens). Raises on failure."""
    from google import genai  # imported lazily: worker boots without the SDK in tests

    client = genai.Client(
        api_key=settings.gemini_api_key,
        http_options={"timeout": settings.arranger_llm_timeout_seconds * 1000},
    )

    def _invoke():
        return client.models.generate_content(
            model=model or settings.arranger_llm_model,
            contents=prompt,
            config={"response_mime_type": "application/json", "temperature": 0.7},
        )

    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
        response = pool.submit(_invoke).result(timeout=settings.arranger_llm_timeout_seconds)
    usage = getattr(response, "usage_metadata", None)
    tokens = int(getattr(usage, "total_token_count", 0) or 0)
    return response.text or "", tokens


def _bill_user(db: Session, user_id: Any, tokens: int) -> None:
    """Record the call against the user's token quota (never raises)."""
    if tokens <= 0:
        return
    try:
        from app.models import User
        from app.services import token_usage_service

        user = db.get(User, user_id)
        if user is None:
            return
        # Fetch the usage rows DIRECTLY — never through check_token_limits,
        # which raises 429 once the user is at their limit and would make
        # this very call (the one that pushed them over) go unrecorded.
        period_start = token_usage_service.get_current_period_start()
        today = token_usage_service.get_current_day()
        daily = token_usage_service.get_or_create_usage_row(db, user.id, period_start, today)
        monthly = token_usage_service.get_or_create_usage_row(db, user.id, period_start, None)
        token_usage_service.record_token_usage(db, daily, monthly, tokens)
    except Exception:  # noqa: BLE001 — accounting must never sink a render
        logger.warning("arranger llm token accounting failed", exc_info=True)


def try_llm_matrix_contract(
    manifest: Dict[str, Any],
    bundle_hash: str,
    seed: int,
    db: Session,
    user_id: Any,
    style: Optional[str] = None,
    brief: Optional[Dict[str, Any]] = None,
    priors: Optional[Dict[str, Any]] = None,
) -> Optional[Dict[str, Any]]:
    """Full matrix flow; None on ANY failure (caller keeps procedural contract).

    `brief` (theme brief) reaches both the prompt and the lowering; `priors`
    (duel priors) reach the lowering — the procedural fallback honored them
    all along, the LLM upgrade that replaces it must too."""
    if not settings.arranger_llm_enabled or not settings.gemini_api_key:
        return None

    prompt_doc = run_brain_raw(
        {"mode": "matrix-prompt", "manifest": manifest,
         "alt_tracks": bool(settings.arranger_alt_tracks),
         "implicit_alts": bool(settings.arranger_implicit_alts),
         **({"style": style} if style else {}),
         **({"brief": brief} if brief else {})}
    )
    if not prompt_doc or not isinstance(prompt_doc.get("prompt"), str):
        logger.warning("arranger llm: matrix-prompt unavailable; skipping")
        return None

    # Quota pre-check: over-limit users still get drafts (procedural), the
    # LLM call is simply skipped.
    try:
        from app.models import User
        from app.services import token_usage_service

        user = db.get(User, user_id)
        if user is not None:
            token_usage_service.check_token_limits(db, user, _ESTIMATED_TOKENS)
    except Exception:
        logger.info("arranger llm: user over token quota; using procedural contract")
        return None

    prompt = prompt_doc["prompt"]
    total_tokens = 0
    last_error = ""
    try:
        for attempt in range(1, _MAX_ATTEMPTS + 1):
            attempt_prompt = prompt
            if last_error:
                attempt_prompt = (
                    f"{prompt}\n\nYour previous response was rejected: {last_error}\n"
                    "Return corrected STRICT JSON only."
                )
            try:
                text, tokens = _call_gemini(attempt_prompt)
                total_tokens += tokens
            except Exception as exc:  # noqa: BLE001 — network/SDK failure → fallback
                # repr(): a bare concurrent.futures.TimeoutError has an EMPTY
                # str() — the 2026-08-06 empty log line cost a diagnosis pass.
                logger.warning("arranger llm call failed (attempt %d): %r", attempt, exc)
                return None

            try:
                matrix = json.loads(_strip_fences(text))
            except ValueError as exc:
                last_error = f"invalid JSON ({exc})"
                logger.info("arranger llm attempt %d: %s", attempt, last_error)
                continue
            if not isinstance(matrix, dict):
                last_error = "the response was not a JSON object"
                logger.info("arranger llm attempt %d: %s", attempt, last_error)
                continue

            brain_errors: list = []
            contract = run_brain_raw(
                {
                    "mode": "lower-matrix",
                    "ai_seams": bool(settings.arranger_ai_seams and settings.sas_inference_url),
                    "assets": bool(settings.arranger_mix_assets),
                    "alt_tracks": bool(settings.arranger_alt_tracks),
                    "implicit_alts": bool(settings.arranger_implicit_alts),
                    "peak_fill": bool(settings.arranger_peak_fill),
                    "manifest": manifest,
                    "bundle_hash": bundle_hash,
                    "seed": seed,
                    "matrix": matrix,
                    **({"style": style} if style else {}),
                    **({"brief": brief} if brief else {}),
                    **({"priors": priors} if priors else {}),
                    "llm_info": {
                        "model": settings.arranger_llm_model,
                        "mode": "matrix",
                        "attempt": attempt,
                    },
                },
                errors=brain_errors,
            )
            if (
                contract
                and contract.get("contract_version") == "arrangement/0"
                and isinstance(contract.get("blocks"), list)
                and contract["blocks"]
            ):
                soft = _soft_violations(contract)
                if soft and attempt < _MAX_ATTEMPTS:
                    # Lowerable, but not what was asked for (theme brief) —
                    # one more try with the validator's exact sentences.
                    last_error = "the arrangement ignored the THEME BRIEF: " + "; ".join(soft)[-600:]
                    logger.info("arranger llm attempt %d: brief violated (%d)", attempt, len(soft))
                    continue
                repairs = (contract.get("plan") or {}).get("repairs") or []
                logger.info(
                    "arranger llm matrix accepted (attempt %d, %d repairs, %d soft violations, %d tokens)",
                    attempt, len(repairs), len(soft), total_tokens,
                )
                return contract
            last_error = "the sections/grid did not lower to a valid arrangement"
            if brain_errors:
                # The validator's exact words (enforceLocks especially) —
                # "locked section 5 does not exist" turns a blind re-ask
                # into a targeted correction.
                last_error += " — the validator said: " + "; ".join(brain_errors)[-300:]
            logger.info("arranger llm attempt %d: lowering rejected", attempt)
        return None
    finally:
        _bill_user(db, user_id, total_tokens)


def _soft_violations(contract: Dict[str, Any]) -> list:
    """The brain's plan.soft_violations: asks the model did not deliver —
    theme-brief violations, BAD sections returned unchanged. Retryable
    while attempts remain; otherwise the draft ships with them recorded."""
    plan = contract.get("plan") or {}
    out = plan.get("soft_violations") or []
    return [str(v) for v in out if v] if isinstance(out, list) else []


class ArrangerEditError(Exception):
    """A verbal edit could not be applied — surfaced to the user verbatim
    (unlike generation, an edit must fail LOUDLY, never silently no-op)."""


def apply_edit(
    manifest: Dict[str, Any],
    bundle_hash: str,
    seed: int,
    matrix: Dict[str, Any],
    instruction: str,
    parent_draft_id: Optional[str],
    db: Session,
    user_id: Any,
    locked_sections: Optional[list] = None,
    style: Optional[str] = None,
    brief: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Verbal instruction → structured ops (LLM) → edited contract (TS brain).

    The LLM's only job is mapping fuzzy names onto layer ids/sections and
    choosing among three ops; the TS brain applies them surgically — nothing
    the user didn't mention changes. Raises ArrangerEditError on failure.
    """
    if not settings.gemini_api_key:
        raise ArrangerEditError("LLM editing is not configured on this server")

    prompt_doc = run_brain_raw(
        {"mode": "edit-prompt", "manifest": manifest, "matrix": matrix, "instruction": instruction}
    )
    if not prompt_doc or not isinstance(prompt_doc.get("prompt"), str):
        raise ArrangerEditError("edit prompter unavailable (brain bundle missing)")

    try:
        from app.models import User
        from app.services import token_usage_service

        user = db.get(User, user_id)
        if user is not None:
            token_usage_service.check_token_limits(db, user, 6_000)
    except ArrangerEditError:
        raise
    except Exception as exc:
        raise ArrangerEditError("token quota exceeded — try again later") from exc

    prompt = prompt_doc["prompt"]
    total_tokens = 0
    last_error = "no attempts made"
    try:
        for attempt in range(1, _MAX_ATTEMPTS + 1):
            attempt_prompt = prompt
            if attempt > 1:
                attempt_prompt = (
                    f"{prompt}\n\nYour previous response was rejected: {last_error}\n"
                    "Return corrected STRICT JSON only."
                )
            try:
                text, tokens = _call_gemini(attempt_prompt, model=settings.arranger_edit_model)
                total_tokens += tokens
            except Exception as exc:  # noqa: BLE001
                logger.warning("arranger edit llm call failed: %r", exc)
                raise ArrangerEditError("the edit model was unreachable — try again") from exc

            try:
                ops_doc = json.loads(_strip_fences(text))
            except ValueError as exc:
                last_error = f"invalid JSON ({exc})"
                continue
            # A bare JSON array (or scalar) used to escape as AttributeError
            # and burn the job's three attempts as an "unexpected failure".
            ops = ops_doc.get("ops") if isinstance(ops_doc, dict) else None
            if not isinstance(ops, list) or not ops:
                last_error = 'response had no "ops" list'
                continue

            style_ops = [
                o
                for o in ops
                if isinstance(o, dict)
                and o.get("op") == "set_style"
                and isinstance(o.get("style"), str)
                and o["style"].strip()
            ]
            if style_ops:
                # The model judged this a whole-arrangement change (new style,
                # reorder, restructure) — hand off to the redesign path, which
                # honors locks mechanically and bills its own tokens.
                logger.info(
                    "arranger edit escalated to redesign: %s", instruction[:120]
                )
                return redesign_contract(
                    manifest,
                    bundle_hash,
                    seed,
                    matrix,
                    kind="redesign",
                    style=style_ops[0]["style"].strip()[:300],
                    feedback=None,
                    locked_sections=locked_sections,
                    reroll_sections=None,
                    instruction=instruction,
                    parent_draft_id=parent_draft_id,
                    db=db,
                    user_id=user_id,
                    brief=brief,
                )

            brain_errors: list = []
            contract = run_brain_raw(
                {
                    "mode": "apply-ops",
                    "ai_seams": bool(settings.arranger_ai_seams and settings.sas_inference_url),
                    "assets": bool(settings.arranger_mix_assets),
                    "alt_tracks": bool(settings.arranger_alt_tracks),
                    "implicit_alts": bool(settings.arranger_implicit_alts),
                    "peak_fill": bool(settings.arranger_peak_fill),
                    "manifest": manifest,
                    "bundle_hash": bundle_hash,
                    "seed": seed,
                    "matrix": matrix,
                    "ops": ops,
                    "instruction": instruction,
                    "parent_draft_id": parent_draft_id,
                    **({"style": style} if style else {}),
                    **({"brief": brief} if brief else {}),
                    **({"locked_sections": locked_sections} if locked_sections else {}),
                    "llm_info": {
                        "model": settings.arranger_edit_model,
                        "mode": "edit",
                        "attempt": attempt,
                    },
                },
                errors=brain_errors,
            )
            if (
                contract
                and contract.get("contract_version") == "arrangement/0"
                and isinstance(contract.get("blocks"), list)
                and contract["blocks"]
            ):
                logger.info(
                    "arranger edit applied (attempt %d, %d tokens): %s",
                    attempt, total_tokens, instruction[:120],
                )
                return contract
            last_error = "the ops did not apply (wrong layer ids or sections?)"
            if brain_errors:
                last_error += " — the validator said: " + "; ".join(brain_errors)[-300:]
        raise ArrangerEditError(f"could not apply the edit: {last_error}")
    finally:
        _bill_user(db, user_id, total_tokens)


# ---------------------------------------------------------------------------
# Phase 4 — locks + feedback + LLM redesign (remix/restyle).
# ---------------------------------------------------------------------------


def _locked_and_reroll_sections(
    parent_contract: Dict[str, Any], dispositions: Dict[str, str]
) -> tuple:
    """block_id dispositions → (locked tile indices, reroll tile indices),
    1-based. A LOCKED blend pins BOTH neighbor sections; a BAD blend marks
    both for redesign. Seam ids (seam_NN) are deliberately NOT tile-mapped —
    a bad joint feeds the prompt, it doesn't reroll two whole sections."""
    locked: set = set()
    reroll: set = set()
    tile = 0
    prev_tile = 0
    section_count = sum(
        1 for b in parent_contract.get("blocks") or [] if b.get("kind") == "section"
    )
    for block in parent_contract.get("blocks") or []:
        if block.get("kind") == "section":
            tile += 1
            verdict = dispositions.get(block.get("block_id"))
            if verdict == "lock":
                locked.add(tile)
            elif verdict == "reroll":
                reroll.add(tile)
            prev_tile = tile
        else:  # blend sits between prev_tile and prev_tile + 1
            verdict = dispositions.get(block.get("block_id"))
            # Clamp to real tiles: a leading blend has prev_tile 0 and a
            # trailing blend's +1 exceeds the section count — an out-of-range
            # locked index would make enforceLocks reject EVERY redesign
            # attempt ("locked section N does not exist").
            pair = [t for t in (prev_tile, prev_tile + 1) if 1 <= t <= section_count]
            if verdict == "lock":
                locked.update(pair)
            elif verdict == "reroll":
                reroll.update(pair)
    reroll -= locked
    return sorted(locked), sorted(reroll)


# Seam feedback ids: plain seam_NN (the whole handoff) or zone-qualified
# seam_NN:tail / seam_NN:head (one section's edge). Must stay in lockstep
# with remix_service.SEAM_SUBTARGET_RE and the web's parseTargetId.
_SEAM_TARGET_RE = re.compile(r"^seam_(\d{2})(?::(tail|head))?$")


def _feedback_lines(db: Session, parent_contract: Dict[str, Any],
                    parent_draft_id: Optional[str], limit: int = 12) -> list:
    """Human-readable feedback context: verdicts by section label + up to 3
    ancestor edit instructions (walking the parent chain). The cap leaves
    room for zone verdicts — edge lines must not starve section verdicts."""
    lines: list = []
    try:
        from uuid import UUID as _UUID

        from app.models.arranger import Draft
        from app.services.arranger.remix_service import (
            effective_dispositions,
            feedback_event_dicts,
        )

        if parent_draft_id:
            events = feedback_event_dicts(db, _UUID(parent_draft_id))
            block_ids = [b.get("block_id") for b in parent_contract.get("blocks") or []]
            dispositions = effective_dispositions(events, block_ids)
            labels = {}
            for b in parent_contract.get("blocks") or []:
                handle = b.get("section_handle") or b.get("seam_label")
                themed = b.get("form_role") or b.get("kind")
                labels[b.get("block_id")] = (
                    f"{handle} ({themed})" if handle else themed
                )
            # GOOD is real signal too: the disposition fold collapses it into
            # "keep" (indistinguishable from untouched), so read the last
            # thumb per block from the RAW events, as the seam lines do.
            last_thumb: Dict[str, str] = {}
            for e in events:
                bid = str(e.get("block_id") or "")
                if bid and not bid.startswith("seam_") and e.get("verdict") in ("good", "bad"):
                    last_thumb[bid] = e["verdict"]
            for block_id, verdict in dispositions.items():
                if verdict == "reroll":
                    lines.append(f'user marked "{labels.get(block_id, block_id)}" BAD')
                elif verdict == "lock":
                    lines.append(f'user LOCKED "{labels.get(block_id, block_id)}"')
                elif verdict == "keep" and last_thumb.get(block_id) == "good":
                    lines.append(
                        f'user marked "{labels.get(block_id, block_id)}" GOOD — keep it as it is'
                    )
            # Seam verdicts come from RAW events (last one wins) — the
            # disposition fold can't distinguish a thumbed-GOOD seam from an
            # untouched one, and both directions are signal here.
            seam_verdicts: Dict[str, str] = {}
            for e in events:
                bid = str(e.get("block_id") or "")
                if bid.startswith("seam_") and e.get("verdict") in ("good", "bad"):
                    seam_verdicts[bid] = e["verdict"]
            if seam_verdicts:
                section_handles = [
                    b.get("section_handle")
                    or b.get("form_role")
                    or f"section {i + 1}"
                    for i, b in enumerate(
                        b
                        for b in parent_contract.get("blocks") or []
                        if b.get("kind") == "section"
                    )
                ]
                for bid in sorted(seam_verdicts):
                    match = _SEAM_TARGET_RE.match(bid)
                    if not match:
                        continue
                    left = int(match.group(1))
                    zone = match.group(2)
                    if not 1 <= left <= len(section_handles) - 1:
                        continue
                    from_h = section_handles[left - 1]
                    to_h = section_handles[left]
                    name = f"{from_h}→{to_h}"
                    verdict = seam_verdicts[bid]
                    # Zone verdicts address ONE section's edge — the LLM must
                    # hear which side, and that the body stays untouched.
                    if zone == "tail" and verdict == "bad":
                        lines.append(
                            f"user marked the END of {from_h} (its last bars, going "
                            f"into the {name} transition) BAD — fix {from_h}'s "
                            "outgoing edge only: remove or shorten its outgoing "
                            "fade, sustain its layers up to the boundary, or "
                            f"change the final-bar fill. Do NOT redesign {from_h}'s "
                            f"body and do NOT change {to_h}"
                        )
                    elif zone == "tail":
                        lines.append(
                            f"user LIKED the end of {from_h} going into {name} — "
                            "preserve its outgoing edge exactly"
                        )
                    elif zone == "head" and verdict == "bad":
                        lines.append(
                            f"user marked the START of {to_h} (its first bar, coming "
                            f"out of the {name} transition) BAD — change how {to_h} "
                            "enters only: entrance hits, entering fades, which "
                            "layers sound at bar 1. Do NOT redesign the rest of "
                            f"{to_h} and do NOT change {from_h}"
                        )
                    elif zone == "head":
                        lines.append(
                            f"user LIKED the start of {to_h} out of {name} — "
                            "preserve its entrance exactly"
                        )
                    elif verdict == "bad":
                        lines.append(
                            f"user marked the {name} transition BAD — change how "
                            "these sections hand off (fills, sweeps, fades, edge "
                            "bars), not their whole bodies"
                        )
                    else:
                        lines.append(
                            f"user LIKED the {name} transition — preserve its character"
                        )
            # Ancestor instructions (most recent first, capped at 3). The
            # per-instruction slice tracks EditDraftRequest's cap: instructions
            # are now composed from per-target feedback, so an early truncation
            # would drop whole targets off the end of "what I asked for last
            # time" and read as if the user had never mentioned them.
            seen = 0
            instruction_lines: list = []
            cursor = db.get(Draft, _UUID(parent_draft_id))
            while cursor is not None and seen < 3:
                edit = ((cursor.contract or {}).get("plan") or {}).get("edit") or {}
                instruction = edit.get("instruction")
                if instruction:
                    instruction_lines.append(f'user previously asked: "{str(instruction)[:600]}"')
                    seen += 1
                cursor = (
                    db.get(Draft, cursor.parent_draft_id)
                    if cursor.parent_draft_id
                    else None
                )
            # The user's own words get RESERVED slots: an 8-section mix with a
            # full feedback pass (sections + seams + zones) used to fill the
            # cap before the instructions were reached, so what they actually
            # asked for last time never made the prompt.
            keep = max(0, limit - len(instruction_lines))
            lines = lines[:keep] + instruction_lines
    except Exception:  # noqa: BLE001 — feedback context is best-effort
        logger.warning("feedback context assembly failed", exc_info=True)
    return lines[:limit]


def redesign_contract(
    manifest: Dict[str, Any],
    bundle_hash: str,
    seed: int,
    matrix: Dict[str, Any],
    *,
    kind: str,  # 'remix' | 'redesign'
    style: Optional[str],
    feedback: Optional[list],
    locked_sections: Optional[list],
    reroll_sections: Optional[list],
    instruction: Optional[str],
    parent_draft_id: Optional[str],
    db: Session,
    user_id: Any,
    priors: Optional[Dict[str, Any]] = None,
    brief: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Full-matrix LLM redesign with locked columns pinned MECHANICALLY
    (enforceLocks overwrites locked sections from the baseline; a shape
    violation rejects the attempt and retries with the reason). Loud.

    The parent matrix ALWAYS rides along as the lowering baseline (locked
    sections or not) so the brain can carry mix trims/fades the model never
    sees, and can tell us which BAD sections came back unchanged — those,
    like theme-brief violations, earn one retry with the exact complaint."""
    if not settings.gemini_api_key:
        raise ArrangerEditError("LLM redesign is not configured on this server")

    prompt_doc = run_brain_raw(
        {
            "mode": "redesign-prompt",
            "manifest": manifest,
            "matrix": matrix,
            **({"style": style} if style else {}),
            **({"brief": brief} if brief else {}),
            **({"feedback": feedback} if feedback else {}),
            **({"locked_sections": locked_sections} if locked_sections else {}),
            **({"reroll_sections": reroll_sections} if reroll_sections else {}),
            **({"instruction": instruction} if instruction else {}),
        }
    )
    if not prompt_doc or not isinstance(prompt_doc.get("prompt"), str):
        raise ArrangerEditError("redesign prompter unavailable (brain bundle missing)")

    try:
        from app.models import User
        from app.services import token_usage_service

        user = db.get(User, user_id)
        if user is not None:
            token_usage_service.check_token_limits(db, user, 15_000)
    except ArrangerEditError:
        raise
    except Exception as exc:
        raise ArrangerEditError("token quota exceeded — try again later") from exc

    prompt = prompt_doc["prompt"]
    total_tokens = 0
    last_error = "no attempts made"
    try:
        for attempt in range(1, _MAX_ATTEMPTS + 1):
            attempt_prompt = prompt
            if attempt > 1:
                attempt_prompt = (
                    f"{prompt}\n\nYour previous response was rejected: {last_error}\n"
                    "Return corrected STRICT JSON only."
                )
            try:
                text, tokens = _call_gemini(attempt_prompt)
                total_tokens += tokens
            except Exception as exc:  # noqa: BLE001
                logger.warning("arranger redesign llm call failed: %r", exc)
                raise ArrangerEditError("the redesign model was unreachable — try again") from exc

            try:
                new_matrix = json.loads(_strip_fences(text))
            except ValueError as exc:
                last_error = f"invalid JSON ({exc})"
                continue
            if not isinstance(new_matrix, dict):
                last_error = "the response was not a JSON object"
                continue

            brain_errors: list = []
            contract = run_brain_raw(
                {
                    "mode": "lower-matrix",
                    "ai_seams": bool(settings.arranger_ai_seams and settings.sas_inference_url),
                    "assets": bool(settings.arranger_mix_assets),
                    "alt_tracks": bool(settings.arranger_alt_tracks),
                    "implicit_alts": bool(settings.arranger_implicit_alts),
                    "peak_fill": bool(settings.arranger_peak_fill),
                    "manifest": manifest,
                    "bundle_hash": bundle_hash,
                    "seed": seed,
                    "matrix": new_matrix,
                    **({"style": style} if style else {}),
                    **({"brief": brief} if brief else {}),
                    **({"priors": priors} if priors else {}),
                    "locks": {"baseline": matrix, "sections": list(locked_sections or [])},
                    **({"reroll_sections": reroll_sections} if reroll_sections else {}),
                    "llm_info": {
                        "model": settings.arranger_llm_model,
                        "mode": kind,
                        "attempt": attempt,
                    },
                },
                errors=brain_errors,
            )
            if (
                contract
                and contract.get("contract_version") == "arrangement/0"
                and isinstance(contract.get("blocks"), list)
                and contract["blocks"]
            ):
                soft = _soft_violations(contract)
                if soft and attempt < _MAX_ATTEMPTS:
                    last_error = (
                        "the redesign did not deliver what was asked: " + "; ".join(soft)[-600:]
                    )
                    logger.info(
                        "arranger %s attempt %d: %d soft violations — retrying", kind, attempt, len(soft)
                    )
                    continue
                plan = contract.setdefault("plan", {})
                plan["edit"] = {
                    "kind": kind,
                    **({"instruction": instruction} if instruction else {}),
                    **({"reroll_sections": reroll_sections} if reroll_sections else {}),
                    **({"locked_sections": locked_sections} if locked_sections else {}),
                    **({"parent_draft_id": parent_draft_id} if parent_draft_id else {}),
                }
                logger.info(
                    "arranger %s accepted (attempt %d, %d tokens, locked=%s)",
                    kind, attempt, total_tokens, locked_sections or [],
                )
                return contract
            last_error = (
                "the redesigned sections/grid did not lower to a valid arrangement "
                "(locked sections must be reproduced exactly)"
            )
            if brain_errors:
                # enforceLocks' own words — the difference between the LLM
                # guessing and the LLM fixing ("locked section 5 does not
                # exist: the arrangement has 4 sections").
                last_error += " — the validator said: " + "; ".join(brain_errors)[-300:]
        raise ArrangerEditError(f"could not complete the {kind}: {last_error}")
    finally:
        _bill_user(db, user_id, total_tokens)
