"""
GA4 analytics for the arranger backend.

One small seam between arranger code and the GA4 client so every surface
(API routes, bundle service, render worker) reports through the same
vocabulary. Event names:

- ``arranger_push_sealed``     — a Freeze & Push bundle sealed
- ``arranger_draft_requested`` — a draft was queued
  (``kind``: new / auto / refresh / remix / edit / restyle)
- ``arranger_draft_rendered``  — the worker finished a draft
- ``arranger_draft_failed``    — the worker terminally failed a draft
- ``arranger_feedback``        — a GOOD/BAD/LOCK batch was accepted
- ``arranger_duel_pick``       — a section-duel verdict (a / b / both_bad)

client_id is the same clerk-id hash ``/v1/me`` uses, so arranger events land
on the same GA4 user as the signup funnel. Fail-quiet like all analytics:
never raises, and the GA4 client no-ops when GA4_MP_API_SECRET is unset
(tests, local dev). Params stay content-free — counts, kinds, and durations
only, never titles/styles/instructions (user content stays out of GA4).
"""
from __future__ import annotations

import asyncio
import logging
from typing import Any, Optional

from sqlalchemy.orm import Session

from app.services import ga4_client
from app.services.signup_event_service import hash_clerk_id

logger = logging.getLogger(__name__)


def track(
    clerk_user_id: str,
    name: str,
    params: Optional[dict[str, Any]] = None,
) -> None:
    """Fire a GA4 event for a user from either async (request handler) or
    sync (worker / service called in tests) context. Never raises."""
    try:
        client_id = hash_clerk_id(clerk_user_id)
        try:
            asyncio.get_running_loop()
        except RuntimeError:
            ga4_client.fire_and_forget_sync(client_id, name, params)
        else:
            ga4_client.fire_and_forget(client_id, name, params)
    except Exception:  # noqa: BLE001 — analytics must never affect the caller
        logger.warning("arranger analytics track failed for %s", name, exc_info=True)


def track_draft_outcome(db: Session, draft: Any, job: Any, ok: bool) -> None:
    """Report a worker render outcome (ready / terminally failed). Resolves
    the owning user via bundle→project; any failure here must never affect
    the job bookkeeping around it."""
    try:
        from app.models.arranger import Bundle, Project
        from app.models.user import User

        row = (
            db.query(User.clerk_user_id)
            .join(Project, Project.user_id == User.id)
            .join(Bundle, Bundle.project_id == Project.id)
            .filter(Bundle.id == draft.bundle_id)
            .first()
        )
        if not row:
            return
        contract = draft.contract or {}
        params: dict[str, Any] = {
            "brain": "llm" if "llm" in (contract.get("generator") or {}) else "procedural",
            "ai_beds": len(contract.get("generated_refs") or {}),
            "variant": 1 if draft.parent_draft_id else 0,
        }
        if ok:
            if draft.duration_seconds:
                params["audio_seconds"] = int(draft.duration_seconds)
            if job.started_at and job.finished_at:
                params["render_seconds"] = int(
                    (job.finished_at - job.started_at).total_seconds()
                )
            track(row[0], "arranger_draft_rendered", params)
        else:
            params["attempts"] = job.attempts
            track(row[0], "arranger_draft_failed", params)
    except Exception:  # noqa: BLE001 — analytics must never affect the job
        logger.warning("arranger analytics outcome tracking failed", exc_info=True)
