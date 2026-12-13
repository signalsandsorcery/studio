"""
Local Arranger cloud sync (S-064; sas-app/docs/local-arranger-plan.md §5).

The desktop is the truth for its arrangements; the gateway holds a synced
replica — a lineage of immutable drafts moved by compare-and-swap op
batches — that serves the web/phone companion and, later, AI proposals.

    GET  /v1/arranger/contract                       engine version (sync pins it)
    POST /v1/arranger/projects/{id}/arrangements     first sync: a doc → a desktop lineage
    POST /v1/arranger/drafts/{id}/ops                CAS: ops on the head → a child draft
    GET  /v1/arranger/drafts/{id}/ops-since/{anc}    batches since an ancestor (rebase)
    GET  /v1/arranger/projects/{id}/head             every lineage's head (ETag / 304)
    GET  /v1/arranger/drafts/{id}/doc                stored doc, or a cloud draft as an import
    POST /v1/arranger/drafts/{id}/master             presigned PUT for the desktop master
    POST /v1/arranger/drafts/{id}/master/finalize    its loudness report; the web prefers it

Same tenancy rule as the rest of the arranger API: identity only from the
Clerk JWT, every lookup through Project.user_id. The handlers are plain
`def` on purpose: they block on node and the DB, so FastAPI runs them in its
threadpool instead of on the event loop. Documents and ops are
UNTRUSTED input (sync_validation) and are applied by the shared contract
package under node (contract_bridge) — never by a Python re-implementation.
API reference: sas-gateway/docs/arranger-sync-api.md.
"""
import logging
import re
from datetime import timedelta
from typing import Any, Callable, Dict, List, Optional, Tuple
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
from uuid import UUID

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.auth import get_current_user_claims
from app.config import settings
from app.db import get_db
from app.models.arranger import Arrangement, Bundle, Draft, Project, RenderJob, UserArrangerStorage
from app.services.token_usage_service import is_super_admin
from app.routes.arranger import _get_owned_draft, _get_owned_project, _get_user
from app.services.arranger import desktop_sync, quota
from app.services.arranger import sync_validation as sv
from app.services.arranger.contract import sha256_of
from app.services.arranger.contract_bridge import (
    ContractEngineError,
    ContractUnavailable,
    NodeContractEngine,
    get_contract_engine,
)
from app.services.arranger.desktop_catalog import (
    catalog_from_manifest,
    composer_silenced,
    contract_opts_from_manifest,
    default_title,
    finish_contract,
)
from app.services.arranger.storage import TigrisStorage, draft_key, get_storage

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/v1/arranger")

DOC_SCHEMA = "sas-arrangement/1"
MASTER_FORMATS = {"wav": "audio/wav", "flac": "audio/flac", "m4a": "audio/mp4"}


# ---------------------------------------------------------------------------
# Request bodies
# ---------------------------------------------------------------------------

class CreateArrangementRequest(BaseModel):
    doc: Dict[str, Any]
    contract_version: str = Field(min_length=1, max_length=50)
    bundle_id: Optional[UUID] = None
    # D-051 (one arrangement per project): the project's desktop lineage
    # adopts this doc instead of a second lineage being made beside it.
    relink: bool = False
    # S-203: compare-and-swap for relink — the head the client adopted. If
    # the lineage moved on since (a phone edit), 409 stale_head + ops_since
    # instead of displacing that edit. Absent = today's relink.
    expected_head: Optional[UUID] = None


class OpsRequest(BaseModel):
    ops: List[Any]
    contract_version: str = Field(min_length=1, max_length=50)
    # A newer sealed bundle of the same project: the child is lowered over
    # its stems (new tracks, re-rendered sounds). Absent = the parent's.
    bundle_id: Optional[UUID] = None


class MasterUploadRequest(BaseModel):
    size_bytes: int = Field(gt=0)
    format: str = Field(pattern="^(wav|flac|m4a)$")


class MasterFinalizeRequest(BaseModel):
    sha256: str = Field(pattern="^[0-9a-f]{64}$")
    size_bytes: int = Field(gt=0)
    format: str = Field(pattern="^(wav|flac|m4a)$")
    lufs_i: float = Field(ge=-70.0, le=0.0)
    true_peak: float = Field(ge=-70.0, le=12.0)
    lra: float = Field(ge=0.0, le=60.0)
    duration_seconds: Optional[float] = Field(default=None, gt=0, le=6 * 3600)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _engine_call(fn: Callable, *args: Any) -> Any:
    try:
        return fn(*args)
    except ContractUnavailable as exc:
        logger.error("arranger.contract_engine_unavailable: %s", exc)
        raise HTTPException(status_code=503, detail={
            "error": "contract_engine_unavailable",
            "message": "The arrangement engine is unavailable; sync will retry.",
        })
    except ContractEngineError as exc:
        logger.error("arranger.contract_engine_failed: %s", exc)
        raise HTTPException(status_code=502, detail={
            "error": "contract_engine_failed", "message": str(exc)[:300],
        })


def _require_version(engine: NodeContractEngine, client_version: str) -> str:
    server = _engine_call(engine.version)
    if client_version != server:
        raise HTTPException(status_code=409, detail={
            "error": "update_required",
            "message": "This app speaks a different arrangement-contract version. Update to sync.",
            "server_contract_version": server,
            "client_contract_version": client_version,
        })
    return server


def _sync_bundle(db: Session, project: Project, bundle_id: Optional[UUID],
                 fallback: Optional[UUID] = None) -> Bundle:
    if bundle_id is not None:
        bundle = db.get(Bundle, bundle_id)
        if bundle is None or bundle.project_id != project.id or bundle.state != "sealed":
            raise HTTPException(status_code=404, detail={"error": "bundle_not_found"})
        return bundle
    if fallback is not None:
        bundle = db.get(Bundle, fallback)
        if bundle is not None:
            return bundle
    bundle = desktop_sync.latest_sealed_bundle(db, project.id)
    if bundle is None:
        raise HTTPException(status_code=409, detail={
            "error": "no_sealed_bundle",
            "message": "Push the project's stems before syncing an arrangement.",
        })
    return bundle


def _stems_missing(track_ids: List[str]) -> HTTPException:
    return HTTPException(status_code=422, detail={
        "error": "stems_missing",
        "track_ids": track_ids[:50],
        "message": "Upload these tracks' stems (push a new bundle) before syncing ops that play them.",
    })


def _checked_lowering(result: Dict[str, Any]) -> Dict[str, Any]:
    """The engine's lowering, sanity-checked before anything is stored."""
    lowered, contract = result.get("lowered"), result.get("contract")
    problems = sv.lowered_problems(lowered) if lowered is not None else ["no lowering"]
    if contract is None:
        problems.append("no contract")
    if problems:
        logger.error("arranger.engine_output_invalid: %s", problems[:5])
        raise HTTPException(status_code=502, detail={
            "error": "engine_output_invalid", "problems": problems[:20],
        })
    return lowered


def _draft_project(db: Session, draft: Draft) -> Project:
    arrangement = db.get(Arrangement, draft.arrangement_id)
    return db.get(Project, arrangement.project_id)


def _stale(db: Session, draft: Draft, arrangement: Arrangement) -> HTTPException:
    """409 for a push against anything but the head, with what it missed."""
    head = db.get(Draft, arrangement.head_draft_id) if arrangement.head_draft_id else None
    batches, verdict = (None, "not_ancestor") if head is None else desktop_sync.ops_since(db, head, draft.id)
    return HTTPException(status_code=409, detail={
        "error": "stale_head",
        "message": "The arrangement moved on; replay these ops under yours and retry on the head.",
        "head_draft_id": str(head.id) if head else None,
        "ops_since": desktop_sync.flatten(batches) if batches is not None else None,
        # S-204: the same ops per batch, with who made each one (ops-since's
        # shape), so a rebased or raced batch can say "from your iPhone".
        "batches": batches,
        "diverged": verdict == "not_ancestor",
        "too_far": verdict == "too_far",
    })


def _desktop_draft_view(draft: Draft) -> Dict[str, Any]:
    return {
        "draft_id": str(draft.id),
        "arrangement_id": str(draft.arrangement_id),
        "parent_draft_id": str(draft.parent_draft_id) if draft.parent_draft_id else None,
        "bundle_id": str(draft.bundle_id),
        "doc_hash": draft.doc_hash,
        "contract_version": draft.contract_version,
        "preview_status": draft.preview_status,
        "client_kind": draft.client_kind,
        "device_label": draft.device_label,
    }


# S-199: a device label is shown to people ("Mac · 14:02"): letters (any
# script), digits, spaces and . ' ’ ( ) + - _ only — no markup, no controls.
_DEVICE_RE = re.compile(r"^[\w .'\u2019()+\-]{1,32}$")
CLIENT_KINDS = ("desktop", "web")


def client_attribution(headers) -> Tuple[Optional[str], Optional[str]]:
    """(client_kind, device_label) from X-SAS-Client / X-SAS-Device. An
    invalid value is ignored (None), never refused: attribution is metadata
    and must not wedge a sync."""
    client = (headers.get("x-sas-client") or "").strip().lower()
    device = (headers.get("x-sas-device") or "").strip()
    return (client if client in CLIENT_KINDS else None,
            device if device and _DEVICE_RE.match(device) else None)


# ---------------------------------------------------------------------------
# Endpoints
# ---------------------------------------------------------------------------

@router.get("/contract")
def get_contract_version(
    claims: dict = Depends(get_current_user_claims),
    engine: NodeContractEngine = Depends(get_contract_engine),
):
    """The contract-package version sync speaks. Authenticated (S-075): the
    share route is the arranger's only unauthenticated surface."""
    return {"contract_version": _engine_call(engine.version), "schema": DOC_SCHEMA}


@router.get("/usage")
def get_arranger_usage(
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
):
    """The numbers the quota code ENFORCES (sas-app's P4 cap guard refuses a
    push before the gateway would). storage_limit_bytes is null for a
    super-admin (reserve_storage_bytes bypasses them); max_bundle_bytes — the
    per-push 413 cap — holds for everyone. Read-only: never creates a row."""
    user = _get_user(db, claims)
    tier = quota.get_subscription_tier(db, user.plan)
    row = db.query(UserArrangerStorage).filter(UserArrangerStorage.user_id == user.id).first()
    unlimited = is_super_admin(user)
    return {
        "storage_used_bytes": int(row.bytes_used) if row else 0,
        "storage_reserved_bytes": int(row.bytes_reserved) if row else 0,
        "storage_limit_bytes": None if unlimited else int(tier.arranger_storage_bytes_limit),
        "max_bundle_bytes": int(tier.arranger_max_bundle_bytes),
        "tier": tier.name,
    }


@router.post("/projects/{project_id}/arrangements", status_code=201)
def create_desktop_arrangement(
    project_id: UUID,
    body: CreateArrangementRequest,
    request: Request,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
    engine: NodeContractEngine = Depends(get_contract_engine),
):
    """First sync of a desktop arrangement: its doc becomes the root draft of
    a new desktop lineage (lowered over the latest — or the named — sealed
    bundle). 409 arrangement_exists when the doc id already has a lineage.

    `relink: true` (D-051, one arrangement per project): when the project
    already has a desktop lineage (the newest, if pre-D-051 data left
    several), THAT lineage adopts the doc — a new root draft becomes its
    head and its doc_id follows — so its id, history and share links carry
    on. A push on the displaced head then 409s `diverged` (the root has no
    parent: there are no ops to replay across the swap). No desktop lineage
    yet = an ordinary first sync. Cloud lineages are never touched."""
    user = _get_user(db, claims)
    project = _get_owned_project(db, user, project_id)
    server_version = _require_version(engine, body.contract_version)
    client_kind, device_label = client_attribution(request.headers)
    doc = body.doc
    try:
        sv.validate_doc_input(doc)
    except sv.SyncInputError as exc:
        raise HTTPException(status_code=422, detail={"error": "invalid_doc", "problems": exc.problems})

    existing = (
        db.query(Arrangement)
        .filter(Arrangement.project_id == project.id, Arrangement.doc_id == doc["id"])
        .first()
    )
    if existing is not None:
        head = db.get(Draft, existing.head_draft_id) if existing.head_draft_id else None
        raise HTTPException(status_code=409, detail={
            "error": "arrangement_exists",
            "message": "This arrangement is already synced; push ops on its head.",
            "arrangement_id": str(existing.id),
            "head_draft_id": str(head.id) if head else None,
            "doc_hash": head.doc_hash if head else None,
        })

    bundle = _sync_bundle(db, project, body.bundle_id)
    catalog = catalog_from_manifest(bundle.manifest)
    missing = sv.missing_stem_tracks_in_doc(doc, catalog)
    if missing:
        raise _stems_missing(missing)

    result = _engine_call(engine.lower, doc, catalog,
                          contract_opts_from_manifest(bundle.manifest, bundle.bundle_hash))
    if result.get("problems"):
        raise HTTPException(status_code=422, detail={
            "error": "invalid_doc", "problems": list(result["problems"])[:50]})
    lowered = _checked_lowering(result)
    contract = finish_contract(result["contract"], lowered, doc["id"], server_version,
                               composer_silenced=composer_silenced(bundle.manifest))

    target = None
    if body.relink:
        target = (
            db.query(Arrangement)
            .filter(Arrangement.project_id == project.id, Arrangement.origin == "desktop")
            .order_by(Arrangement.created_at.desc(), Arrangement.id.desc())
            .first()
        )
    if target is not None:
        return _relink(db, project, target.id, doc, bundle, contract, server_version,
                       client_kind, device_label, expected_head=body.expected_head)

    try:
        # The INSERT itself can lose to a concurrent first sync of the same
        # doc (UNIQUE(project_id, doc_id) fires at the flush on Postgres).
        arrangement = Arrangement(project_id=project.id, origin="desktop", doc_id=doc["id"],
                                  title=default_title(doc))
        db.add(arrangement)
        db.flush()
        draft = Draft(
            arrangement_id=arrangement.id, bundle_id=bundle.id, contract=contract,
            contract_hash=sha256_of(contract), seed=0,
            generator_version=f"contract-{server_version}", status="ready", origin="desktop",
            doc=doc, doc_hash=sha256_of(doc), contract_version=server_version, ops=None,
            preview_status="pending", client_kind=client_kind, device_label=device_label,
        )
        db.add(draft)
        db.flush()
        arrangement.head_draft_id = draft.id
        db.commit()
    except IntegrityError:
        db.rollback()  # a concurrent first sync of the same doc won
        raise HTTPException(status_code=409, detail={
            "error": "arrangement_exists",
            "message": "This arrangement is already synced; push ops on its head.",
        })
    logger.info("arranger.desktop_arrangement project=%s arrangement=%s draft=%s",
                project.id, arrangement.id, draft.id)
    return {
        **_desktop_draft_view(draft),
        "doc_id": doc["id"],
        "head_draft_id": str(draft.id),
        "relinked": False,
    }


def _relink(db: Session, project: Project, arrangement_id: UUID, doc: Dict[str, Any],
            bundle: Bundle, contract: Dict[str, Any], server_version: str,
            client_kind: Optional[str] = None, device_label: Optional[str] = None,
            expected_head: Optional[UUID] = None) -> Dict[str, Any]:
    """D-051: swap a desktop lineage onto a new doc under its row lock (the
    same lock the ops CAS takes), so doc_id and head never disagree and a
    concurrent push or relink serializes around it."""
    try:
        arrangement = (
            db.query(Arrangement)
            .filter(Arrangement.id == arrangement_id)
            .with_for_update()
            .populate_existing()  # the locked row's CURRENT doc and head
            .one()
        )
        if expected_head is not None and arrangement.head_draft_id != expected_head:
            # S-203: the head moved since the client adopted it — say what it
            # missed (the ops endpoint's 409), and change nothing.
            base = db.get(Draft, expected_head)
            if base is not None and base.arrangement_id == arrangement.id:
                stale = _stale(db, base, arrangement)
            else:
                stale = HTTPException(status_code=409, detail={
                    "error": "stale_head",
                    "message": "The arrangement moved on; replay these ops under yours and retry on the head.",
                    "head_draft_id": str(arrangement.head_draft_id) if arrangement.head_draft_id else None,
                    "ops_since": None, "batches": None, "diverged": True, "too_far": False,
                })
            db.rollback()
            raise stale
        previous_doc_id, previous_head = arrangement.doc_id, arrangement.head_draft_id
        draft = Draft(
            arrangement_id=arrangement.id, bundle_id=bundle.id, contract=contract,
            contract_hash=sha256_of(contract), seed=0,
            generator_version=f"contract-{server_version}", status="ready", origin="desktop",
            doc=doc, doc_hash=sha256_of(doc), contract_version=server_version, ops=None,
            preview_status="pending", client_kind=client_kind, device_label=device_label,
        )
        db.add(draft)
        db.flush()
        arrangement.doc_id = doc["id"]
        arrangement.head_draft_id = draft.id
        arrangement.title = default_title(doc)
        db.flush()  # UNIQUE(project_id, doc_id): a concurrent first sync of this doc
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(status_code=409, detail={
            "error": "arrangement_exists",
            "message": "This arrangement is already synced; push ops on its head.",
        })
    logger.info("arranger.desktop_relink project=%s arrangement=%s doc %s -> %s draft=%s",
                project.id, arrangement.id, previous_doc_id, doc["id"], draft.id)
    return {
        **_desktop_draft_view(draft),
        "doc_id": doc["id"],
        "head_draft_id": str(draft.id),
        "relinked": True,
        "previous_doc_id": previous_doc_id,
        "previous_head_draft_id": str(previous_head) if previous_head else None,
    }


@router.post("/drafts/{draft_id}/ops")
def post_ops(
    draft_id: UUID,
    body: OpsRequest,
    request: Request,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
    engine: NodeContractEngine = Depends(get_contract_engine),
):
    """Compare-and-swap: apply `ops` on THIS draft, which must be its
    lineage's head. Success = one child draft (the new head). A stale base is
    409 stale_head with the ops since it; a no-op batch creates nothing."""
    user = _get_user(db, claims)
    draft = _get_owned_draft(db, user, draft_id)
    client_kind, device_label = client_attribution(request.headers)
    if draft.doc is None:
        raise HTTPException(status_code=409, detail={
            "error": "no_doc",
            "message": "Only desktop arrangements take ops; import this draft with GET …/doc.",
        })
    server_version = _require_version(engine, body.contract_version)
    if body.ops or body.bundle_id is None:
        try:
            sv.validate_ops(body.ops)
        except sv.SyncInputError as exc:
            raise HTTPException(status_code=422, detail={"error": "invalid_ops", "problems": exc.problems})

    arrangement = db.get(Arrangement, draft.arrangement_id)
    if arrangement.head_draft_id != draft.id:
        raise _stale(db, draft, arrangement)

    project = _draft_project(db, draft)
    bundle = _sync_bundle(db, project, body.bundle_id, fallback=draft.bundle_id)
    catalog = catalog_from_manifest(bundle.manifest)
    missing = sv.missing_stem_tracks_in_ops(body.ops, catalog)
    if missing:
        raise _stems_missing(missing)
    scenes = sv.unknown_scenes_in_ops(body.ops, catalog)
    if scenes:
        raise HTTPException(status_code=422, detail={"error": "unknown_scene", "scene_ids": scenes[:50]})

    result = _engine_call(engine.apply, draft.doc, body.ops, catalog,
                          contract_opts_from_manifest(bundle.manifest, bundle.bundle_hash))
    applied: List[Dict[str, Any]] = list(result.get("applied") or [])
    dropped = list(result.get("dropped") or [])
    if not applied and bundle.id == draft.bundle_id:
        return {**_desktop_draft_view(draft), "changed": False, "head_draft_id": str(draft.id),
                "applied": [], "dropped": dropped}
    new_doc = result.get("doc")
    if new_doc is None or result.get("problems"):
        logger.error("arranger.engine_output_invalid: doc problems %s", result.get("problems"))
        raise HTTPException(status_code=502, detail={
            "error": "engine_output_invalid", "problems": list(result.get("problems") or [])[:20]})
    lowered = _checked_lowering(result)
    contract = finish_contract(result["contract"], lowered, new_doc["id"], server_version,
                               composer_silenced=composer_silenced(bundle.manifest))

    # The swap: lock the lineage row, re-check the head, move it. The engine
    # ran before the lock (it's pure) so the lock is held for milliseconds.
    arrangement = (
        db.query(Arrangement)
        .filter(Arrangement.id == draft.arrangement_id)
        .with_for_update()
        .populate_existing()  # the locked row's CURRENT head, not the identity map's
        .one()
    )
    if arrangement.head_draft_id != draft.id:
        db.rollback()
        raise _stale(db, draft, db.get(Arrangement, draft.arrangement_id))
    child = Draft(
        arrangement_id=arrangement.id, bundle_id=bundle.id, parent_draft_id=draft.id,
        contract=contract, contract_hash=sha256_of(contract), seed=0,
        generator_version=f"contract-{server_version}", status="ready", origin="desktop",
        doc=new_doc, doc_hash=sha256_of(new_doc), contract_version=server_version,
        ops=applied, preview_status="pending",
        client_kind=client_kind, device_label=device_label,
    )
    db.add(child)
    db.flush()
    arrangement.head_draft_id = child.id
    if new_doc.get("name") != (draft.doc or {}).get("name"):
        arrangement.title = default_title(new_doc)
    db.commit()
    logger.info("arranger.desktop_ops arrangement=%s parent=%s child=%s applied=%d dropped=%d",
                arrangement.id, draft.id, child.id, len(applied), len(dropped))
    return {**_desktop_draft_view(child), "changed": True, "head_draft_id": str(child.id),
            "applied": applied, "dropped": dropped}


@router.post("/drafts/{draft_id}/preview")
def request_draft_preview(
    draft_id: UUID,
    response: Response,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
):
    """S-198: render the server preview of this desktop head now (on demand).
    202 queued; 200 when nothing needs queuing (already queued / rendering /
    ready, or the desktop master is the mix); 409 not_head / not_desktop_draft
    / previews_disabled; 429 when the render quota is spent. Idempotent."""
    user = _get_user(db, claims)
    draft = _get_owned_draft(db, user, draft_id)
    result = desktop_sync.request_preview(db, draft.id)
    if result.get("quota"):
        raise HTTPException(status_code=429, detail=result["error"])
    if "error" in result:
        raise HTTPException(status_code=409, detail=result["error"])
    if result["queued"]:
        response.status_code = 202
    return {"draft_id": str(draft_id), "preview_status": result["preview_status"],
            "playback": result.get("playback")}


def _owned_desktop_lineage(db: Session, user, arrangement_id: UUID) -> Arrangement:
    arrangement = (
        db.query(Arrangement).join(Project, Arrangement.project_id == Project.id)
        .filter(Arrangement.id == arrangement_id, Project.user_id == user.id).first()
    )
    if arrangement is None:
        raise HTTPException(status_code=404, detail={"error": "arrangement_not_found"})
    if arrangement.origin != "desktop":
        raise HTTPException(status_code=409, detail={
            "error": "not_desktop_arrangement",
            "message": "Only desktop arrangements have device versions and snapshots.",
        })
    return arrangement


def _who(client_kind: Optional[str], device_label: Optional[str]) -> str:
    if device_label:
        return device_label
    return {"desktop": "Desktop", "web": "Web"}.get(client_kind or "", "Unknown device")


@router.get("/arrangements/{arrangement_id}/versions")
def get_arrangement_versions(
    arrangement_id: UUID,
    tz: Optional[str] = None,
    limit: int = Query(50, ge=1, le=200),
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
):
    """S-199: the lineage's history for a versions panel — its drafts
    (proposals excluded) coalesced by device and a quiet gap
    (ARRANGER_VERSIONS_QUIET_SECONDS), newest first. Each version is the
    state after a device's burst of edits: `draft_id` (restore = adopt that
    doc), `first_draft_id`, `count`, who, when, and a label "Mac · 14:02"
    in `tz` (an IANA name; UTC when absent or unknown)."""
    user = _get_user(db, claims)
    arrangement = _owned_desktop_lineage(db, user, arrangement_id)
    try:
        zone, zone_name = ZoneInfo(tz), tz
    except (ZoneInfoNotFoundError, ValueError, TypeError):
        zone, zone_name = ZoneInfo("UTC"), "UTC"
    quiet = timedelta(seconds=settings.arranger_versions_quiet_seconds)
    drafts = (
        db.query(Draft)
        .filter(Draft.arrangement_id == arrangement.id, Draft.is_proposal.is_(False))
        .order_by(Draft.created_at, Draft.id).all()
    )
    groups: List[List[Draft]] = []
    for draft in drafts:
        last = groups[-1][-1] if groups else None
        if (last is not None and (last.client_kind, last.device_label) == (draft.client_kind, draft.device_label)
                and draft.created_at - last.created_at <= quiet):
            groups[-1].append(draft)
        else:
            groups.append([draft])
    versions = []
    for group in reversed(groups[-limit:]):
        first, last = group[0], group[-1]
        local = last.created_at.replace(tzinfo=ZoneInfo("UTC")).astimezone(zone)
        versions.append({
            "draft_id": str(last.id),
            "first_draft_id": str(first.id),
            "count": len(group),
            "client_kind": last.client_kind,
            "device_label": last.device_label,
            "started_at": first.created_at.isoformat(),
            "ended_at": last.created_at.isoformat(),
            "label": f"{_who(last.client_kind, last.device_label)} · {local.strftime('%H:%M')}",
        })
    return {"arrangement_id": str(arrangement.id),
            "head_draft_id": str(arrangement.head_draft_id) if arrangement.head_draft_id else None,
            "tz": zone_name, "versions": versions}


class SnapshotRequest(BaseModel):
    doc: Dict[str, Any]
    contract_version: str = Field(min_length=1, max_length=50)
    bundle_id: Optional[UUID] = None


@router.post("/arrangements/{arrangement_id}/snapshot", status_code=201)
def post_device_snapshot(
    arrangement_id: UUID,
    body: SnapshotRequest,
    request: Request,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
    engine: NodeContractEngine = Depends(get_contract_engine),
):
    """S-199 ("never a dead end"): a device whose local doc can't be merged
    (diverged / too far / a different doc) posts it as a PROPOSAL —
    proposal_source 'device-snapshot', parented on the current head — then
    adopts the head. The head never moves; the snapshot shows in the head
    poll's proposals and imports via GET /drafts/{id}/doc. Validated like a
    first sync; at most ARRANGER_MAX_DEVICE_SNAPSHOTS per arrangement."""
    user = _get_user(db, claims)
    arrangement = _owned_desktop_lineage(db, user, arrangement_id)
    server_version = _require_version(engine, body.contract_version)
    doc = body.doc
    try:
        sv.validate_doc_input(doc)
    except sv.SyncInputError as exc:
        raise HTTPException(status_code=422, detail={"error": "invalid_doc", "problems": exc.problems})
    kept = (db.query(Draft).filter(Draft.arrangement_id == arrangement.id,
                                   Draft.proposal_source == "device-snapshot").count())
    if kept >= settings.arranger_max_device_snapshots:
        raise HTTPException(status_code=429, detail={
            "error": "too_many_snapshots",
            "message": "This arrangement already holds the most device snapshots; import or delete some first.",
            "limit": settings.arranger_max_device_snapshots,
        })
    project = db.get(Project, arrangement.project_id)
    bundle = _sync_bundle(db, project, body.bundle_id)
    catalog = catalog_from_manifest(bundle.manifest)
    missing = sv.missing_stem_tracks_in_doc(doc, catalog)
    if missing:
        raise _stems_missing(missing)
    result = _engine_call(engine.lower, doc, catalog,
                          contract_opts_from_manifest(bundle.manifest, bundle.bundle_hash))
    if result.get("problems"):
        raise HTTPException(status_code=422, detail={
            "error": "invalid_doc", "problems": list(result["problems"])[:50]})
    lowered = _checked_lowering(result)
    contract = finish_contract(result["contract"], lowered, doc["id"], server_version,
                               composer_silenced=composer_silenced(bundle.manifest))
    client_kind, device_label = client_attribution(request.headers)
    draft = Draft(
        arrangement_id=arrangement.id, bundle_id=bundle.id, parent_draft_id=arrangement.head_draft_id,
        contract=contract, contract_hash=sha256_of(contract), seed=0,
        generator_version=f"contract-{server_version}", status="ready", origin="desktop",
        doc=doc, doc_hash=sha256_of(doc), contract_version=server_version, ops=None,
        is_proposal=True, proposal_source="device-snapshot", preview_status=None,
        client_kind=client_kind, device_label=device_label,
    )
    db.add(draft)
    db.commit()
    logger.info("arranger.device_snapshot arrangement=%s draft=%s device=%s",
                arrangement.id, draft.id, device_label)
    return {**_desktop_draft_view(draft), "doc_id": doc.get("id"), "is_proposal": True,
            "proposal_source": "device-snapshot"}


@router.get("/drafts/{draft_id}/ops-since/{ancestor_id}")
def get_ops_since(
    draft_id: UUID,
    ancestor_id: UUID,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
):
    """The applied op batches from `ancestor_id` (exclusive) up to this draft,
    oldest first — replay them to fast-forward a local copy."""
    user = _get_user(db, claims)
    draft = _get_owned_draft(db, user, draft_id)
    batches, verdict = desktop_sync.ops_since(db, draft, ancestor_id)
    if batches is None:
        raise HTTPException(status_code=400, detail={
            "error": verdict,
            "message": ("That draft is not an ancestor of this one." if verdict == "not_ancestor"
                        else "Too far behind to replay; re-read the head doc."),
        })
    return {"draft_id": str(draft.id), "ancestor_id": str(ancestor_id),
            "batches": batches, "ops": desktop_sync.flatten(batches)}


@router.get("/projects/{project_id}/head")
def get_project_head(
    project_id: UUID,
    response: Response,
    if_none_match: Optional[str] = Header(default=None),
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
    engine: NodeContractEngine = Depends(get_contract_engine),
):
    """Every arrangement's head in one cheap poll. Send the ETag back as
    If-None-Match: an unchanged project answers 304 with no body."""
    user = _get_user(db, claims)
    project = _get_owned_project(db, user, project_id)
    try:
        version: Optional[str] = engine.version()
    except (ContractUnavailable, ContractEngineError):
        version = None  # informational here; the poll itself must not fail
    summary = desktop_sync.head_summary(db, project)
    etag = desktop_sync.summary_etag(summary, version)
    if if_none_match is not None and if_none_match == etag:
        return Response(status_code=304, headers={"ETag": etag})
    response.headers["ETag"] = etag
    return {"project_id": str(project.id), "contract_version": version, "arrangements": summary}


def _availability(bundle: Optional[Bundle], catalog: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    """S-197: what a push on this draft is validated against (its own bundle,
    the ops endpoint's fallback). scene_ids pass `422 unknown_scene`;
    track_ids_with_stems pass `422 stems_missing`. Both come from the very
    catalog those checks read, so they can't drift apart."""
    if bundle is None or catalog is None:
        return None
    return {
        "bundle_id": str(bundle.id),
        "scene_ids": [s["id"] for s in catalog["scenes"]],
        "track_ids_with_stems": [t["id"] for t in catalog["tracks"]],
        "sealed_at": bundle.sealed_at.isoformat() if bundle.sealed_at else None,
    }


@router.get("/drafts/{draft_id}/doc")
def get_draft_doc(
    draft_id: UUID,
    arrangement_id: Optional[str] = None,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
    engine: NodeContractEngine = Depends(get_contract_engine),
):
    """A desktop draft's stored doc; or a CLOUD draft converted to a new doc
    (J11: import a cloud draft as a local arrangement — never stored, never
    auto-applied). `arrangement_id` names the new doc (default: the draft id).
    `availability` (S-197) says which scenes and stemmed tracks a push will
    accept; null only if the draft's bundle is gone."""
    user = _get_user(db, claims)
    draft = _get_owned_draft(db, user, draft_id)
    bundle = db.get(Bundle, draft.bundle_id)
    catalog = catalog_from_manifest(bundle.manifest) if bundle is not None else None
    availability = _availability(bundle, catalog)
    if draft.doc is not None:
        return {"source": "stored", "draft_id": str(draft.id), "doc": draft.doc,
                "doc_hash": draft.doc_hash, "contract_version": draft.contract_version,
                "catalog": catalog, "availability": availability}
    project = _draft_project(db, draft)
    new_id = arrangement_id or str(draft.id)
    try:
        sv.validate_doc_input({"schema": DOC_SCHEMA, "id": new_id, "instances": {}, "variants": {}})
    except sv.SyncInputError as exc:
        raise HTTPException(status_code=422, detail={"error": "invalid_arrangement_id",
                                                     "problems": exc.problems})
    opts = {"arrangementId": new_id, "projectId": project.document_id,
            "name": f"{project.title or 'Arrangement'} (from the cloud)"[:200]}
    converted = _engine_call(engine.contract_to_doc, draft.contract, opts)
    if not converted:
        raise HTTPException(status_code=409, detail={
            "error": "not_convertible",
            "message": "This mix has no arrangement matrix to import.",
        })
    return {"source": "converted", "draft_id": str(draft.id), "doc": converted["doc"],
            "notes": converted.get("notes") or [], "catalog": catalog, "availability": availability}


# ---------------------------------------------------------------------------
# The desktop master
# ---------------------------------------------------------------------------

def _owned_desktop_draft(db: Session, user, draft_id: UUID) -> Draft:
    draft = _get_owned_draft(db, user, draft_id)
    if draft.origin != "desktop":
        raise HTTPException(status_code=409, detail={
            "error": "not_desktop_draft",
            "message": "Only desktop arrangements take an uploaded master.",
        })
    return draft


def _master_key(user, project: Project, draft: Draft, fmt: str) -> str:
    return draft_key(str(user.id), str(project.id), str(draft.id), f"desktop-master.{fmt}")


@router.post("/drafts/{draft_id}/master")
def begin_master_upload(
    draft_id: UUID,
    body: MasterUploadRequest,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
    storage: TigrisStorage = Depends(get_storage),
):
    """A presigned PUT for the desktop's offline master of this draft."""
    user = _get_user(db, claims)
    draft = _owned_desktop_draft(db, user, draft_id)
    if body.size_bytes > settings.arranger_master_max_bytes:
        raise HTTPException(status_code=413, detail={
            "error": "master_too_large", "max_bytes": settings.arranger_master_max_bytes})
    key = _master_key(user, _draft_project(db, draft), draft, body.format)
    expiry = settings.arranger_presign_expiry_seconds
    content_type = MASTER_FORMATS[body.format]
    return {"draft_id": str(draft.id), "key": key, "format": body.format,
            "content_type": content_type,
            # S-266: the client PUTs with this Content-Type, so it is signed in.
            "upload_url": storage.presign_put(key, body.size_bytes, expiry, content_type=content_type),
            "expires_in_seconds": expiry}


@router.post("/drafts/{draft_id}/master/finalize")
def finalize_master_upload(
    draft_id: UUID,
    body: MasterFinalizeRequest,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
    storage: TigrisStorage = Depends(get_storage),
):
    """Record an uploaded desktop master and its loudness report. Storage
    quota is charged here, by the object's real size (a re-upload only by the
    difference); an over-quota object is removed again."""
    user = _get_user(db, claims)
    draft = _owned_desktop_draft(db, user, draft_id)
    if body.size_bytes > settings.arranger_master_max_bytes:
        raise HTTPException(status_code=413, detail={
            "error": "master_too_large", "max_bytes": settings.arranger_master_max_bytes})
    key = _master_key(user, _draft_project(db, draft), draft, body.format)
    size = storage.head_size(key)
    if size is None:
        raise HTTPException(status_code=409, detail={
            "error": "master_not_uploaded", "message": "Upload the master before finalizing."})
    if size != body.size_bytes:
        raise HTTPException(status_code=409, detail={
            "error": "master_size_mismatch", "uploaded_bytes": size, "declared_bytes": body.size_bytes})

    previous = draft.master_report if draft.master_source == "desktop" else None
    previous_bytes = int((previous or {}).get("size_bytes") or 0)
    replaced_key = draft.master_key if previous and draft.master_key != key else None
    delta = size - (0 if replaced_key else previous_bytes)
    if delta > 0:
        ok, detail = quota.reserve_storage_bytes(db, user, delta)
        if not ok:
            storage.delete_prefix(key)
            if previous is not None and not replaced_key:
                # The PUT already overwrote the previous master at this key:
                # the draft has no desktop master any more.
                draft = db.get(Draft, draft_id)
                quota.release_used_bytes(db, user.id, previous_bytes)
                draft.master_key = draft.master_wav_hash = None
                draft.master_source = draft.master_report = None
                db.commit()
            raise HTTPException(status_code=429, detail=detail)
        draft = db.get(Draft, draft_id)  # reserve_storage_bytes committed
        quota.commit_storage_bytes(db, user.id, delta, delta)
    elif delta < 0:
        quota.release_used_bytes(db, user.id, -delta)
    if replaced_key:
        quota.release_used_bytes(db, user.id, previous_bytes)
        storage.delete_prefix(replaced_key)

    report = {"sha256": body.sha256, "size_bytes": size, "format": body.format,
              "lufs_i": body.lufs_i, "true_peak": body.true_peak, "lra": body.lra,
              "duration_seconds": body.duration_seconds}
    draft.master_key = key
    draft.master_wav_hash = body.sha256
    draft.master_source = "desktop"
    draft.master_report = report
    draft.lufs = body.lufs_i
    if body.duration_seconds is not None:
        draft.duration_seconds = body.duration_seconds
    if draft.preview_status in ("pending", "queued"):
        # A real mix beats a preview: drop the one not yet rendering.
        db.query(RenderJob).filter(RenderJob.draft_id == draft.id,
                                   RenderJob.state == "queued").delete()
        draft.preview_status = "skipped"
    db.commit()
    logger.info("arranger.desktop_master draft=%s bytes=%d lufs=%.1f", draft.id, size, body.lufs_i)
    return {"draft_id": str(draft.id), "master_source": "desktop", "master_report": report,
            "playback": "desktop_master"}
