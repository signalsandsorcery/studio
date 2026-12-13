"""
Lineage bookkeeping for the Local Arranger sync (S-064).

An arrangement is a chain of immutable drafts (parent_draft_id) with a head
pointer (Arrangement.head_draft_id):

- desktop lineages move their head ONLY by compare-and-swap op batches (the
  routes in app/routes/arranger_sync.py); every cloud-AI result on them is a
  PROPOSAL — a branch off the head that never moves it (plan §5.2 rule 5);
- cloud lineages keep today's meaning: the newest draft is the head.

Also here: ops-since (the batches between an ancestor and a draft, for a
rebase), the project head summary + its ETag (the desktop's cheap poll), and
the throttled preview scheduler the worker runs (latest checkpoint only,
after a quiet period; a desktop master makes the preview unnecessary).
"""
import hashlib
import json
import logging
from datetime import datetime, timedelta
from typing import Any, Dict, List, Optional, Tuple
from uuid import UUID

from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.config import settings
from app.models.arranger import Arrangement, Bundle, Draft, Project, RenderJob
from app.models.user import User
from app.services.arranger import quota

logger = logging.getLogger(__name__)

# Below the default job priority (100): a user waiting on a new cloud draft
# goes first; previews are background work.
PREVIEW_PRIORITY = 200
PROPOSALS_LISTED = 20


# ---------------------------------------------------------------------------
# Heads and proposals
# ---------------------------------------------------------------------------

def attach_cloud_draft(db: Session, draft: Draft, source: str) -> None:
    """Bookkeeping for a draft a CLOUD flow just created (call before the
    commit). On a desktop lineage it is a proposal and the head stays; on a
    cloud lineage it becomes the head, as the newest draft always was."""
    arrangement = db.get(Arrangement, draft.arrangement_id)
    if arrangement is None:
        return
    if arrangement.origin == "desktop":
        draft.is_proposal = True
        draft.proposal_source = source
    else:
        arrangement.head_draft_id = draft.id


def is_desktop_lineage(db: Session, draft: Draft) -> bool:
    arrangement = db.get(Arrangement, draft.arrangement_id)
    return arrangement is not None and arrangement.origin == "desktop"


def project_has_desktop_lineage(db: Session, project_id: UUID) -> bool:
    return (
        db.query(Arrangement.id)
        .filter(Arrangement.project_id == project_id, Arrangement.origin == "desktop")
        .first()
        is not None
    )


# ---------------------------------------------------------------------------
# ops-since
# ---------------------------------------------------------------------------

def ops_since(
    db: Session, draft: Draft, ancestor_id: UUID, limit: Optional[int] = None
) -> Tuple[Optional[List[Dict[str, Any]]], str]:
    """The applied op batches from `ancestor_id` (exclusive) to `draft`
    (inclusive), oldest first: (batches, 'ok'). (None, 'not_ancestor') when
    the ancestor isn't on the draft's parent chain; (None, 'too_far') when it
    is further back than `limit` drafts."""
    limit = settings.arranger_sync_max_ops_since_drafts if limit is None else limit
    batches: List[Dict[str, Any]] = []
    cursor: Optional[Draft] = draft
    steps = 0
    while cursor is not None:
        if cursor.id == ancestor_id:
            batches.reverse()
            return batches, "ok"
        if steps >= limit:
            return None, "too_far"
        batches.append({
            "draft_id": str(cursor.id),
            "parent_draft_id": str(cursor.parent_draft_id) if cursor.parent_draft_id else None,
            "created_at": cursor.created_at.isoformat() if cursor.created_at else None,
            # S-199: who made the batch, for the "N changes from iPhone" toasts.
            "client_kind": cursor.client_kind,
            "device_label": cursor.device_label,
            "ops": list(cursor.ops or []),
        })
        steps += 1
        cursor = db.get(Draft, cursor.parent_draft_id) if cursor.parent_draft_id else None
    return None, "not_ancestor"


def flatten(batches: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    return [op for batch in batches for op in batch["ops"]]


# ---------------------------------------------------------------------------
# The project head poll
# ---------------------------------------------------------------------------

def head_summary(db: Session, project: Project) -> List[Dict[str, Any]]:
    """Every arrangement of the project: its head, doc_hash and state, plus a
    desktop lineage's open proposals. Stable order (creation, then id)."""
    arrangements = (
        db.query(Arrangement)
        .filter(Arrangement.project_id == project.id)
        .order_by(Arrangement.created_at, Arrangement.id)
        .all()
    )
    out = []
    for arr in arrangements:
        head = db.get(Draft, arr.head_draft_id) if arr.head_draft_id else None
        row: Dict[str, Any] = {
            "arrangement_id": str(arr.id),
            "origin": arr.origin,
            "doc_id": arr.doc_id,
            "title": arr.title,
            "head_draft_id": str(head.id) if head else None,
            "doc_hash": head.doc_hash if head else None,
            "contract_version": head.contract_version if head else None,
            "status": head.status if head else None,
            "preview_status": head.preview_status if head else None,
            "master_source": head.master_source if head else None,
            "head_created_at": head.created_at.isoformat() if head and head.created_at else None,
        }
        if arr.origin == "desktop":
            proposals = (
                db.query(Draft)
                .filter(Draft.arrangement_id == arr.id, Draft.is_proposal.is_(True))
                .order_by(Draft.created_at.desc(), Draft.id.desc())
                .limit(PROPOSALS_LISTED)
                .all()
            )
            row["proposals"] = [
                {
                    "draft_id": str(p.id),
                    "parent_draft_id": str(p.parent_draft_id) if p.parent_draft_id else None,
                    "proposal_source": p.proposal_source,
                    "client_kind": p.client_kind,
                    "device_label": p.device_label,
                    "status": p.status,
                    "created_at": p.created_at.isoformat() if p.created_at else None,
                }
                for p in proposals
            ]
        out.append(row)
    return out


def summary_etag(summary: List[Dict[str, Any]], contract_version: Optional[str]) -> str:
    payload = json.dumps({"v": contract_version, "a": summary}, sort_keys=True,
                         separators=(",", ":"), default=str)
    return 'W/"' + hashlib.sha256(payload.encode("utf-8")).hexdigest()[:32] + '"'


# ---------------------------------------------------------------------------
# Throttled previews (the worker runs this every loop)
# ---------------------------------------------------------------------------

def schedule_previews(db: Session, now: Optional[datetime] = None) -> Dict[str, int]:
    """Queue a preview render for each desktop head that has been quiet for
    `arranger_preview_quiet_seconds`; mark every superseded pending
    checkpoint (and a head whose desktop master landed) 'skipped'. Commits.
    Returns {"queued": n, "skipped": m}."""
    counts = {"queued": 0, "skipped": 0}
    if not settings.arranger_preview_enabled:
        return counts
    now = now or datetime.utcnow()
    quiet_before = now - timedelta(seconds=settings.arranger_preview_quiet_seconds)
    pending = (
        db.query(Draft, Arrangement)
        .join(Arrangement, Draft.arrangement_id == Arrangement.id)
        .filter(Arrangement.origin == "desktop", Draft.origin == "desktop",
                Draft.preview_status == "pending")
        .order_by(Draft.created_at, Draft.id)
        .all()
    )
    for draft, arrangement in pending:
        if draft.id != arrangement.head_draft_id or draft.master_source == "desktop":
            draft.preview_status = "skipped"
            counts["skipped"] += 1
            continue
        if settings.arranger_preview_mode == "on_demand":
            continue  # S-198: renders only on request (request_preview)
        if draft.created_at and draft.created_at > quiet_before:
            continue  # still being edited: wait for quiet
        if db.query(RenderJob.id).filter(RenderJob.draft_id == draft.id).first() is not None:
            draft.preview_status = "queued"
            continue
        user = (
            db.query(User)
            .join(Project, Project.user_id == User.id)
            .filter(Project.id == arrangement.project_id)
            .first()
        )
        db.commit()  # reserve_render commits/rolls back on its own
        ok, _detail = quota.reserve_render(db, user) if user is not None else (False, None)
        if not ok:
            draft.preview_status = "skipped"
            counts["skipped"] += 1
            logger.info("arranger.preview_skipped draft=%s (render quota)", draft.id)
            continue
        db.add(RenderJob(draft_id=draft.id, state="queued", priority=PREVIEW_PRIORITY))
        draft.preview_status = "queued"
        counts["queued"] += 1
        logger.info("arranger.preview_queued draft=%s arrangement=%s", draft.id, arrangement.id)
    db.commit()
    return counts


def request_preview(db: Session, draft_id: UUID, *, anonymous: bool = False) -> Dict[str, Any]:
    """S-198: queue a preview of a desktop lineage's HEAD on request — the
    owner's POST /drafts/{id}/preview, or (anonymous=True) its share link
    being opened. Returns {"preview_status", "queued", ...} or {"error": …}
    ("quota": True on a render-quota refusal).

    Race-safe and bounded: under the draft's row lock the request CLAIMS the
    draft (preview_status → 'queued', committed) before reserving quota, so a
    concurrent request sees 'queued' and stops. An anonymous request acts
    only on a head that was never attempted ('pending') — at most one render
    per head draft; the owner may also retry 'skipped' / 'failed'."""
    if not settings.arranger_preview_enabled:
        return {"error": {"error": "previews_disabled", "message": "Server previews are switched off."}}
    draft = (
        db.query(Draft).filter(Draft.id == draft_id)
        .with_for_update().populate_existing().one()
    )
    arrangement = db.get(Arrangement, draft.arrangement_id)
    if draft.origin != "desktop" or arrangement.origin != "desktop":
        db.rollback()
        return {"error": {"error": "not_desktop_draft",
                          "message": "Only desktop arrangements have previews; cloud drafts render as drafts."}}
    if arrangement.head_draft_id != draft.id:
        head = str(arrangement.head_draft_id) if arrangement.head_draft_id else None
        db.rollback()
        return {"error": {"error": "not_head", "head_draft_id": head,
                          "message": "Only the arrangement's head is previewed."}}
    if draft.master_source == "desktop":
        status = draft.preview_status
        db.rollback()
        return {"preview_status": status, "queued": False, "playback": "desktop_master"}
    renderable = ("pending",) if anonymous else ("pending", "skipped", "failed")
    if draft.preview_status not in renderable:
        status = draft.preview_status
        db.rollback()
        return {"preview_status": status, "queued": False}
    draft.preview_status = "queued"  # the claim, under the lock
    db.commit()

    user = (
        db.query(User).join(Project, Project.user_id == User.id)
        .filter(Project.id == arrangement.project_id).first()
    )
    ok, detail = quota.reserve_render(db, user) if user is not None else (False, None)
    if not ok:
        db.get(Draft, draft_id).preview_status = "skipped"
        db.commit()
        logger.info("arranger.preview_skipped draft=%s (render quota, on request)", draft_id)
        refusal = detail if isinstance(detail, dict) else {"error": "arranger_render_limit_exceeded"}
        return {"preview_status": "skipped", "queued": False, "quota": True, "error": refusal}
    job = db.query(RenderJob).filter(RenderJob.draft_id == draft_id).first()
    if job is None:
        db.add(RenderJob(draft_id=draft_id, state="queued", priority=PREVIEW_PRIORITY))
    else:  # a failed preview, asked for again
        job.state, job.attempts, job.error = "queued", 0, None
        job.claimed_by = job.heartbeat_at = job.started_at = job.finished_at = None
    try:
        db.commit()
    except IntegrityError:  # quiet mode: the scheduler queued it at the same instant
        db.rollback()
    logger.info("arranger.preview_requested draft=%s anonymous=%s", draft_id, anonymous)
    return {"preview_status": "queued", "queued": True}


def latest_sealed_bundle(db: Session, project_id: UUID) -> Optional[Bundle]:
    return (
        db.query(Bundle)
        .filter(Bundle.project_id == project_id, Bundle.state == "sealed")
        .order_by(Bundle.sealed_at.desc())
        .first()
    )
