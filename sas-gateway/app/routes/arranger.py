"""
Arranger API (blueprint §12): bundle push, projects, drafts.

Tenancy rule (CRITICAL): user identity comes ONLY from the verified Clerk JWT
— never from a request body. Every lookup joins through Project.user_id.
Stem bytes never transit these routes; uploads/downloads go straight to
Tigris via presigned URLs.
"""
import logging
import re
from copy import deepcopy
from datetime import datetime
from typing import Any, Dict, List, Optional
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.auth import get_current_user_claims
from app.config import settings
from app.db import get_db
from app.models.arranger import (
    Arrangement,
    Bundle,
    Draft,
    Duel,
    FeedbackEvent,
    Folder,
    Project,
    ProjectSnapshot,
    RenderJob,
)
from app.models.user import User
from app.services.arranger import analytics as arranger_analytics
from app.services.arranger import (
    bundle_service,
    desktop_sync,
    duel_priors,
    duel_service,
    project_service,
    quota,
)
from app.services.arranger.contract import GENERATOR_VERSION, is_pickup_block, sha256_of
from app.services.arranger.freshness import compute_freshness
from app.services.arranger.generator_bridge import (
    duel_apply,
    duel_challenger,
    generate_contract,
    refresh_contract,
    remix_contract,
)
from app.services.arranger.remix_service import effective_dispositions
from app.services.arranger import stem_sidecars
from app.services.arranger.storage import TigrisStorage, blob_key, draft_key, get_storage, sidecar_key

SNAPSHOT_RETENTION = 5

logger = logging.getLogger(__name__)
# S-215: handlers here are plain `def` — they run sync DB / Tigris work, so
# FastAPI runs them in its threadpool; an `async def` that awaits nothing
# would block the event loop for every other request
# (tests/test_route_handlers_dont_block.py).
router = APIRouter(prefix="/v1/arranger")


def _get_user(db: Session, claims: dict) -> User:
    """Upsert the authenticated user (same lazy pattern as the proxy routes)."""
    clerk_user_id = claims["sub"]
    user = db.query(User).filter(User.clerk_user_id == clerk_user_id).first()
    if user:
        return user
    user = User(
        clerk_user_id=clerk_user_id,
        email=claims.get("email"),
        plan="free",
        status="active",
    )
    db.add(user)
    db.commit()
    db.refresh(user)
    return user


def _get_owned_project(db: Session, user: User, project_id: UUID) -> Project:
    project = (
        db.query(Project)
        .filter(Project.id == project_id, Project.user_id == user.id)
        .first()
    )
    if not project:
        raise HTTPException(status_code=404, detail={"error": "project_not_found"})
    return project


class BeginPushRequest(BaseModel):
    document_id: str = Field(min_length=1, max_length=255)
    title: str = Field(default="", max_length=500)
    manifest: Dict[str, Any]


class CreateDraftRequest(BaseModel):
    style: Optional[str] = Field(default=None, max_length=300)
    seed: int = Field(default=0, ge=0, le=2**53)
    arrangement_id: Optional[UUID] = None


class FeedbackEventIn(BaseModel):
    block_id: str = Field(min_length=1, max_length=64)
    verdict: str = Field(pattern="^(good|bad|lock|unlock)$")
    tap_time_seconds: Optional[float] = Field(default=None, ge=0)


class FeedbackRequest(BaseModel):
    events: List[FeedbackEventIn] = Field(min_length=1, max_length=64)


class FolderCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=200)


class FolderUpdateRequest(BaseModel):
    """Rename and/or reorder — both optional, at least one required."""
    name: Optional[str] = Field(default=None, min_length=1, max_length=200)
    position: Optional[int] = Field(default=None, ge=0)


class ProjectLocationRequest(BaseModel):
    """Move a project: folder_id (null = root list) + position within it."""
    folder_id: Optional[UUID] = None
    position: int = Field(default=0, ge=0)


class ThemeBriefEntryIn(BaseModel):
    """One scene's line in the theme brief (brain-0.18.0)."""
    scene_id: str = Field(min_length=1, max_length=255)
    priority: str = Field(default="support", pattern="^(lead|support|accent)$")
    placement: Optional[str] = Field(default=None, pattern="^(open|close)$")
    note: Optional[str] = Field(default=None, max_length=120)


class ThemeBriefRequest(BaseModel):
    """Whole-brief replace. Array order = preferred first-appearance order;
    an empty list clears the brief."""
    themes: List[ThemeBriefEntryIn] = Field(default_factory=list, max_length=64)


# D-089: begin and finalize make one Tigris HEAD per file (background uploads
# begin often) — plain `def`, like every handler here (S-215).
@router.post("/bundles")
def begin_push(
    body: BeginPushRequest,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
    storage: TigrisStorage = Depends(get_storage),
):
    """Begin (or resume) a Freeze & Push. Idempotent by manifest hash."""
    user = _get_user(db, claims)
    return bundle_service.begin_push(
        db, storage, user, body.document_id, body.title, body.manifest
    )


def _auto_draft_after_seal(db: Session, user: User, bundle_id: UUID) -> Optional[str]:
    """Kick off the DEFAULT arrangement right at the seal (Steve, 2026-08-08:
    "have something to listen to when first arriving on the screen"). Never
    fails or delays the push: over-quota, single-scene, or an existing draft
    for this bundle all skip silently. Deterministic seed from the bundle
    hash — identical content yields the same default mix."""
    try:
        bundle = db.get(Bundle, bundle_id)
        if bundle is None or bundle.state != "sealed":
            return None
        project = db.get(Project, bundle.project_id)
        if project is None or project.user_id != user.id:
            return None
        if db.query(Draft).filter(Draft.bundle_id == bundle.id).count() > 0:
            return None  # re-seal / self-heal — the default already exists
        if desktop_sync.project_has_desktop_lineage(db, project.id):
            # The desktop arranges this project (Local Arranger): its pushes
            # are background stem syncs, and cloud AI output only ever comes
            # as a requested proposal — never an automatic draft.
            return None
        ok, _tier = quota.reserve_render(db, user)
        if not ok:
            logger.info("arranger.auto_draft skipped (quota) bundle=%s", bundle.id)
            return None
        # Re-push of a project that already has a mix: REFRESH the latest
        # draft onto the new bundle instead of rolling a random new one
        # (Steve, 2026-08-08: "it should not create a new random mix — with
        # no feedback, assume it's more-or-less fine; re-arrange somewhat
        # because we have new assets"). First push keeps the random default.
        parent = _latest_refreshable_draft(db, project)
        if parent is not None:
            result = _create_refresh_draft(db, user, project, bundle, parent)
            if result is not None:
                logger.info(
                    "arranger.auto_draft(refresh) bundle=%s parent=%s draft=%s",
                    bundle.id, parent.id, result["draft_id"],
                )
                return result["draft_id"]
            # refresh failed — fall through to the random default (better a
            # fresh mix than none at all on the arranger screen).
        seed = int(bundle.bundle_hash[:8], 16) % 1_000_000_007
        result = _create_queued_draft(db, user, project, bundle, seed, style=None)
        logger.info(
            "arranger.auto_draft bundle=%s draft=%s", bundle.id, result["draft_id"]
        )
        return result["draft_id"]
    except Exception:  # noqa: BLE001 — the push result must never suffer
        logger.warning("arranger.auto_draft failed", exc_info=True)
        return None


class FinalizePushRequest(BaseModel):
    """Optional body. `sync: true` marks a desktop BACKGROUND SYNC push (the
    Local Arranger, S-092): its seal never auto-creates a cloud draft. A
    project's first sync seal necessarily precedes its desktop lineage, so
    without this every synced project would get an unasked-for cloud AI
    draft — a server render and render quota."""
    sync: bool = False


@router.post("/bundles/{bundle_id}/finalize")
def finalize_push(
    bundle_id: UUID,
    body: Optional[FinalizePushRequest] = None,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
    storage: TigrisStorage = Depends(get_storage),
):
    """Verify every declared blob exists in storage, then seal the bundle —
    then auto-create the default arrangement so the arranger screen has
    something rendering the moment the user arrives (unless `sync: true`)."""
    user = _get_user(db, claims)
    result = bundle_service.finalize_push(db, storage, user, bundle_id)
    if body is not None and body.sync:
        logger.info("arranger.finalize(sync) bundle=%s: no auto-draft", bundle_id)
        return result
    if isinstance(result, dict) and result.get("state") == "sealed":
        auto_draft_id = _auto_draft_after_seal(db, user, bundle_id)
        if auto_draft_id:
            result = {**result, "auto_draft_id": auto_draft_id}
            arranger_analytics.track(
                user.clerk_user_id, "arranger_draft_requested", {"kind": "auto"}
            )
    return result


class EnsureProjectRequest(BaseModel):
    """Body for the embed's ensure call — same constraints as BeginPushRequest."""
    document_id: str = Field(min_length=1, max_length=255)
    title: Optional[str] = Field(default=None, max_length=500)


@router.post("/projects")
def ensure_project(
    body: EnsureProjectRequest,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
):
    """Get-or-create the project row for a desktop document_id (idempotent).

    Called by the desktop-embedded SPA so a bound-but-never-pushed project
    still has a cloud entry to land on (it shows as never-pushed until the
    first arranger_push seals a bundle). Re-ensuring an existing project is
    quota-exempt (get_or_create returns before the limit check); a NEW row
    at the tier limit surfaces the same 429 as begin_push."""
    user = _get_user(db, claims)
    document_id = body.document_id.strip()
    if not document_id:
        raise HTTPException(status_code=422, detail={"error": "invalid_document_id"})
    title = (body.title or "").strip()
    project = bundle_service.get_or_create_project(db, user, document_id, title)
    db.commit()
    db.refresh(project)
    latest_sealed = _latest_sealed_bundle(db, project.id)
    return {
        "project_id": str(project.id),
        "document_id": project.document_id,
        "title": project.title,
        "updated_at": project.updated_at.isoformat(),
        "folder_id": str(project.folder_id) if project.folder_id else None,
        "sort_order": project.sort_order,
        "latest_bundle": (
            {
                "bundle_id": str(latest_sealed.id),
                "sealed_at": latest_sealed.sealed_at.isoformat()
                if latest_sealed.sealed_at
                else None,
                "bytes_total": latest_sealed.bytes_total,
            }
            if latest_sealed
            else None
        ),
    }


@router.get("/projects")
def list_projects(
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
):
    user = _get_user(db, claims)
    projects = (
        db.query(Project)
        .filter(Project.user_id == user.id)
        .order_by(Project.sort_order, Project.updated_at.desc())
        .all()
    )
    out: List[Dict[str, Any]] = []
    for p in projects:
        latest_sealed = (
            db.query(Bundle)
            .filter(Bundle.project_id == p.id, Bundle.state == "sealed")
            .order_by(Bundle.sealed_at.desc())
            .first()
        )
        out.append(
            {
                "project_id": str(p.id),
                "document_id": p.document_id,
                "title": p.title,
                "updated_at": p.updated_at.isoformat(),
                "folder_id": str(p.folder_id) if p.folder_id else None,
                "sort_order": p.sort_order,
                "latest_bundle": (
                    {
                        "bundle_id": str(latest_sealed.id),
                        "sealed_at": latest_sealed.sealed_at.isoformat()
                        if latest_sealed.sealed_at
                        else None,
                        "bytes_total": latest_sealed.bytes_total,
                    }
                    if latest_sealed
                    else None
                ),
            }
        )
    folders = (
        db.query(Folder)
        .filter(Folder.user_id == user.id)
        .order_by(Folder.sort_order, Folder.created_at)
        .all()
    )
    return {"projects": out, "folders": [_folder_row(f) for f in folders]}


@router.get("/projects/{project_id}")
def get_project(
    project_id: UUID,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
):
    user = _get_user(db, claims)
    project = _get_owned_project(db, user, project_id)

    bundles = (
        db.query(Bundle)
        .filter(Bundle.project_id == project.id)
        .order_by(Bundle.created_at.desc())
        .limit(10)
        .all()
    )
    arrangements = (
        db.query(Arrangement)
        .filter(Arrangement.project_id == project.id)
        .order_by(Arrangement.created_at.desc())
        .all()
    )
    # Drafts made before the latest push stay fully playable — the flag below
    # is INFORMATIONAL ONLY (the SPA badges them "older sync"); a new push
    # must never invalidate or destroy an existing mix.
    latest_sealed = _latest_sealed_bundle(db, project.id)
    arrangement_rows = []
    for a in arrangements:
        drafts = (
            db.query(Draft)
            .filter(Draft.arrangement_id == a.id)
            .order_by(Draft.created_at.desc())
            .limit(20)
            .all()
        )
        arrangement_rows.append(
            {
                "arrangement_id": str(a.id),
                "title": a.title,
                "drafts": [
                    {
                        "draft_id": str(d.id),
                        "status": d.status,
                        "created_at": d.created_at.isoformat(),
                        "duration_seconds": d.duration_seconds,
                        "bundle_id": str(d.bundle_id),
                        "from_latest_bundle": latest_sealed is not None
                        and d.bundle_id == latest_sealed.id,
                    }
                    for d in drafts
                ],
            }
        )
    out: Dict[str, Any] = {
        "project_id": str(project.id),
        "document_id": project.document_id,
        "title": project.title,
        "freshness": _project_freshness(db, project.id),
        "bundles": [
            {
                "bundle_id": str(b.id),
                "state": b.state,
                "bytes_total": b.bytes_total,
                "file_count": b.file_count,
                "created_at": b.created_at.isoformat(),
                "sealed_at": b.sealed_at.isoformat() if b.sealed_at else None,
            }
            for b in bundles
        ],
        "arrangements": arrangement_rows,
    }
    if latest_sealed is not None:
        out["music"] = _music_summary(latest_sealed.manifest)
        out["scenes"] = _scenes_summary(latest_sealed.manifest)
    out["brief"] = _brief_payload(project)
    return out


@router.put("/projects/{project_id}/brief")
def put_theme_brief(
    project_id: UUID,
    body: ThemeBriefRequest,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
):
    """Replace the project's theme brief (brain-0.18.0): per-scene tier
    (lead / support / accent), optional open/close pins, a short note, in
    first-appearance order. Validated against the latest sealed manifest's
    scene ids so a typo cannot address a scene that does not exist; an
    empty list clears it. Applies to the NEXT draft/remix/edit — existing
    mixes are immutable."""
    user = _get_user(db, claims)
    project = _get_owned_project(db, user, project_id)
    latest_sealed = _latest_sealed_bundle(db, project.id)
    if latest_sealed is None:
        raise HTTPException(
            status_code=409,
            detail={"error": "no_sealed_bundle", "message": "Push the project before writing a brief."},
        )
    known = {s.get("scene_id") for s in (latest_sealed.manifest or {}).get("scenes") or []}
    seen: set = set()
    pins: Dict[str, str] = {}
    themes: List[Dict[str, Any]] = []
    for entry in body.themes:
        if entry.scene_id not in known:
            raise HTTPException(
                status_code=422,
                detail={"error": "unknown_scene", "message": f"scene {entry.scene_id} is not in the latest push"},
            )
        if entry.scene_id in seen:
            raise HTTPException(
                status_code=422,
                detail={"error": "duplicate_scene", "message": f"scene {entry.scene_id} is listed twice"},
            )
        seen.add(entry.scene_id)
        if entry.placement:
            if entry.placement in pins:
                raise HTTPException(
                    status_code=422,
                    detail={
                        "error": "duplicate_placement",
                        "message": f"only one theme can {entry.placement} the piece",
                    },
                )
            pins[entry.placement] = entry.scene_id
        note = (entry.note or "").strip()
        themes.append(
            {
                "scene_id": entry.scene_id,
                "priority": entry.priority,
                **({"placement": entry.placement} if entry.placement else {}),
                **({"note": note} if note else {}),
            }
        )
    project.brief = (
        {"themes": themes, "updated_at": datetime.utcnow().isoformat()} if themes else None
    )
    db.commit()
    db.refresh(project)
    logger.info("arranger.brief project=%s themes=%d", project.id, len(themes))
    return {"brief": _brief_payload(project)}


def _brief_payload(project: Project) -> Optional[Dict[str, Any]]:
    """The project's theme brief as stored (None when unset) — the same
    document the brain receives, so what the SPA shows is what the arranger
    was told."""
    brief = project.brief
    if not isinstance(brief, dict) or not isinstance(brief.get("themes"), list):
        return None
    return brief if brief["themes"] else None


def _scenes_summary(manifest: dict) -> List[Dict[str, Any]]:
    """The scenes of the latest sealed manifest, in manifest order, with the
    section-handle letter (A, B, C …) the pills already use — the rows of the
    remix view's theme board."""
    out: List[Dict[str, Any]] = []
    for i, scene in enumerate(manifest.get("scenes") or []):
        out.append(
            {
                "scene_id": scene.get("scene_id"),
                "name": scene.get("name"),
                "key": scene.get("key"),
                "bars": scene.get("bars"),
                "letter": chr(65 + i) if i < 26 else f"S{i + 1}",
            }
        )
    return out


def _music_summary(manifest: dict) -> Dict[str, Any]:
    """Musical facts for the remix view's header, straight from the sealed
    manifest — the render contract deliberately omits scene keys, so this is
    the only server-side place BPM/key/meter all live. Keys and signatures
    keep manifest scene order, deduped."""
    project = manifest.get("project") or {}
    scenes = manifest.get("scenes") or []
    keys: List[str] = []
    signatures: List[str] = []
    for scene in scenes:
        key = scene.get("key")
        if key and key not in keys:
            keys.append(key)
        signature = scene.get("time_signature")
        if signature and signature not in signatures:
            signatures.append(signature)
    return {
        "bpm": project.get("bpm"),
        "sample_rate": project.get("canonical_sample_rate"),
        "keys": keys,
        "time_signatures": signatures,
        "scene_count": len(scenes),
    }


def _latest_sealed_bundle(db: Session, project_id: UUID) -> Optional[Bundle]:
    return (
        db.query(Bundle)
        .filter(Bundle.project_id == project_id, Bundle.state == "sealed")
        .order_by(Bundle.sealed_at.desc())
        .first()
    )


def _project_freshness(db: Session, project_id: UUID) -> Dict[str, Any]:
    bundle = _latest_sealed_bundle(db, project_id)
    snapshot = (
        db.query(ProjectSnapshot)
        .filter(ProjectSnapshot.project_id == project_id)
        .order_by(ProjectSnapshot.id.desc())
        .first()
    )
    return compute_freshness(
        snapshot.payload if snapshot else None,
        bundle.manifest if bundle else None,
        bundle.sealed_at.isoformat() if bundle and bundle.sealed_at else None,
    )


@router.post("/projects/{project_id}/snapshot")
def post_snapshot(
    project_id: UUID,
    payload: Dict[str, Any],
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
):
    """Metadata heartbeat (blueprint §7): store the KB-scale project snapshot
    and return the per-layer freshness diff against the latest sealed bundle."""
    user = _get_user(db, claims)
    project = _get_owned_project(db, user, project_id)

    if not isinstance(payload, dict) or payload.get("snapshot_version") != 1 or not isinstance(
        payload.get("scenes"), list
    ):
        raise HTTPException(
            status_code=422,
            detail={
                "error": "invalid_snapshot",
                "message": "snapshot_version must be 1 with a scenes array",
            },
        )

    snapshot_hash = sha256_of(payload)
    db.add(
        ProjectSnapshot(
            project_id=project.id, snapshot_hash=snapshot_hash, payload=payload
        )
    )
    db.flush()
    # Retain only the newest N snapshots per project.
    stale_ids = [
        row.id
        for row in db.query(ProjectSnapshot.id)
        .filter(ProjectSnapshot.project_id == project.id)
        .order_by(ProjectSnapshot.id.desc())
        .offset(SNAPSHOT_RETENTION)
        .all()
    ]
    if stale_ids:
        db.query(ProjectSnapshot).filter(ProjectSnapshot.id.in_(stale_ids)).delete(
            synchronize_session=False
        )
    db.commit()

    bundle = _latest_sealed_bundle(db, project.id)
    freshness = compute_freshness(
        payload,
        bundle.manifest if bundle else None,
        bundle.sealed_at.isoformat() if bundle and bundle.sealed_at else None,
    )
    return {"snapshot_hash": snapshot_hash, "freshness": freshness}


@router.delete("/projects/{project_id}")
def delete_project(
    project_id: UUID,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
    storage: TigrisStorage = Depends(get_storage),
):
    """Full tenant purge: object prefix + all rows + quota release."""
    user = _get_user(db, claims)
    project = _get_owned_project(db, user, project_id)
    return project_service.purge_project(db, storage, project)


# ---------------------------------------------------------------------------
# Folders + manual ordering (migration 009). Flat, user-scoped; a folder
# delete NEVER deletes projects — a non-empty folder simply refuses to be
# deleted (409 folder_not_empty).
# ---------------------------------------------------------------------------


def _get_owned_folder(db: Session, user: User, folder_id: UUID) -> Folder:
    folder = (
        db.query(Folder)
        .filter(Folder.id == folder_id, Folder.user_id == user.id)
        .first()
    )
    if not folder:
        raise HTTPException(status_code=404, detail={"error": "folder_not_found"})
    return folder


def _container_projects(
    db: Session, user: User, folder_id: Optional[UUID]
) -> List[Project]:
    """A container's projects in display order (folder, or root when None)."""
    query = db.query(Project).filter(Project.user_id == user.id)
    query = (
        query.filter(Project.folder_id == folder_id)
        if folder_id is not None
        else query.filter(Project.folder_id.is_(None))
    )
    # updated_at DESC as the tiebreak keeps pre-009 installs (all sort_order 0)
    # in their familiar most-recent-first order until the user first drags.
    return query.order_by(Project.sort_order, Project.updated_at.desc()).all()


def _place_at(items: List[Any], moved: Any, position: int) -> None:
    """Insert `moved` into `items` (which must exclude it) at a clamped
    position and stamp contiguous sort_order values."""
    position = max(0, min(position, len(items)))
    items.insert(position, moved)
    for index, item in enumerate(items):
        item.sort_order = index


def _folder_row(folder: Folder) -> Dict[str, Any]:
    return {
        "folder_id": str(folder.id),
        "name": folder.name,
        "sort_order": folder.sort_order,
    }


@router.post("/folders", status_code=201)
def create_folder(
    body: FolderCreateRequest,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
):
    user = _get_user(db, claims)
    count = db.query(Folder).filter(Folder.user_id == user.id).count()
    folder = Folder(user_id=user.id, name=body.name.strip(), sort_order=count)
    db.add(folder)
    db.commit()
    return _folder_row(folder)


@router.patch("/folders/{folder_id}")
def update_folder(
    folder_id: UUID,
    body: FolderUpdateRequest,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
):
    """Rename and/or reorder a folder."""
    user = _get_user(db, claims)
    folder = _get_owned_folder(db, user, folder_id)
    if body.name is None and body.position is None:
        raise HTTPException(
            status_code=422,
            detail={"error": "nothing_to_update", "message": "Send name and/or position."},
        )
    if body.name is not None:
        folder.name = body.name.strip()
    if body.position is not None:
        siblings = [
            f
            for f in db.query(Folder)
            .filter(Folder.user_id == user.id)
            .order_by(Folder.sort_order, Folder.created_at)
            .all()
            if f.id != folder.id
        ]
        _place_at(siblings, folder, body.position)
    folder.updated_at = datetime.utcnow()
    db.commit()
    return _folder_row(folder)


@router.delete("/folders/{folder_id}")
def delete_folder(
    folder_id: UUID,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
):
    """Delete an EMPTY folder. A folder that still holds projects is refused
    (409): folder operations are never a path to deleting projects, and the
    old silent spill-to-root hid the fact that projects had moved. The user
    empties it first — drag the projects out, or delete them explicitly."""
    user = _get_user(db, claims)
    folder = _get_owned_folder(db, user, folder_id)
    contained = _container_projects(db, user, folder.id)
    if contained:
        raise HTTPException(
            status_code=409,
            detail={
                "error": "folder_not_empty",
                "message": (
                    f"'{folder.name}' still holds {len(contained)} "
                    f"project{'' if len(contained) == 1 else 's'}. "
                    "Move them out (or delete them) first."
                ),
                "project_count": len(contained),
            },
        )
    db.delete(folder)
    db.commit()
    return {"deleted": True}


@router.patch("/projects/{project_id}/location")
def move_project(
    project_id: UUID,
    body: ProjectLocationRequest,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
):
    """Move a project into a folder (or the root list) at a position —
    the single endpoint behind both drag-reorder and drag-into-folder."""
    user = _get_user(db, claims)
    project = _get_owned_project(db, user, project_id)
    target_folder_id: Optional[UUID] = None
    if body.folder_id is not None:
        target_folder_id = _get_owned_folder(db, user, body.folder_id).id

    source_folder_id = project.folder_id
    if source_folder_id != target_folder_id:
        # Re-pack the container it leaves so no gap ordering survives.
        remaining = [
            p for p in _container_projects(db, user, source_folder_id) if p.id != project.id
        ]
        for index, item in enumerate(remaining):
            item.sort_order = index

    project.folder_id = target_folder_id
    targets = [
        p for p in _container_projects(db, user, target_folder_id) if p.id != project.id
    ]
    _place_at(targets, project, body.position)
    db.commit()
    return {
        "project_id": str(project.id),
        "folder_id": str(target_folder_id) if target_folder_id else None,
        "sort_order": project.sort_order,
    }


@router.post("/projects/{project_id}/drafts", status_code=202)
def create_draft(
    project_id: UUID,
    body: CreateDraftRequest,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
):
    """Reserve render quota, generate a contract, queue a render job."""
    user = _get_user(db, claims)
    project = _get_owned_project(db, user, project_id)

    bundle = (
        db.query(Bundle)
        .filter(Bundle.project_id == project.id, Bundle.state == "sealed")
        .order_by(Bundle.sealed_at.desc())
        .first()
    )
    if not bundle:
        raise HTTPException(
            status_code=409,
            detail={
                "error": "no_sealed_bundle",
                "message": "Push the project before creating drafts.",
            },
        )

    if body.arrangement_id is not None:
        arrangement = (
            db.query(Arrangement)
            .filter(
                Arrangement.id == body.arrangement_id,
                Arrangement.project_id == project.id,
            )
            .first()
        )
        if not arrangement:
            raise HTTPException(status_code=404, detail={"error": "arrangement_not_found"})
    else:
        arrangement = None

    ok, tier_or_error = quota.reserve_render(db, user)
    if not ok:
        raise HTTPException(status_code=429, detail=tier_or_error)

    # Wake the scale-to-zero GPU service NOW (fire-and-forget) so its cold
    # start overlaps the worker's LLM phase instead of stalling seam beds.
    # Smart gate: single-scene projects can never have seams — don't spin
    # a GPU instance for them.
    if len((bundle.manifest or {}).get("scenes") or []) > 1:
        from app.services.arranger.seam_bed import warm_inference

        warm_inference()

    result = _create_queued_draft(
        db, user, project, bundle, body.seed, style=body.style, arrangement=arrangement
    )
    arranger_analytics.track(
        user.clerk_user_id,
        "arranger_draft_requested",
        {"kind": "new", "styled": 1 if body.style else 0},
    )
    return result


def _create_queued_draft(
    db: Session,
    user: User,
    project: Project,
    bundle: Bundle,
    seed: int,
    *,
    style: Optional[str] = None,
    arrangement: Optional[Arrangement] = None,
) -> Dict[str, Any]:
    """Contract + Draft + RenderJob in one transaction (quota already
    reserved by the caller). Shared by POST /drafts and the auto-draft hook."""
    if arrangement is None:
        arrangement = Arrangement(project_id=project.id)
        db.add(arrangement)
        db.flush()

    contract_doc = generate_contract(
        bundle.manifest, bundle.bundle_hash, seed, GENERATOR_VERSION,
        priors=duel_priors.load_priors(db, project.id),
        brief=_brief_payload(project),
    )
    if style:
        # The worker's LLM upgrade reads plan.style; the procedural fallback
        # carries it for provenance either way.
        contract_doc.setdefault("plan", {})["style"] = style
    draft = Draft(
        arrangement_id=arrangement.id,
        bundle_id=bundle.id,
        contract=contract_doc,
        contract_hash=sha256_of(contract_doc),
        seed=seed,
        generator_version=GENERATOR_VERSION,
        status="queued",
    )
    db.add(draft)
    db.flush()
    desktop_sync.attach_cloud_draft(db, draft, "generate")
    job = RenderJob(draft_id=draft.id, state="queued")
    db.add(job)
    db.commit()

    logger.info(
        "arranger.create_draft user=%s project=%s draft=%s job=%s",
        user.id, project.id, draft.id, job.id,
    )
    return {
        "draft_id": str(draft.id),
        "arrangement_id": str(arrangement.id),
        "job_id": job.id,
        "status": "queued",
    }


def _latest_refreshable_draft(db: Session, project: Project) -> Optional[Draft]:
    """The arrangement the user most recently heard (or left alone): the
    project's latest 'ready' draft, else its newest draft of any status."""
    base = (
        db.query(Draft)
        .join(Arrangement, Draft.arrangement_id == Arrangement.id)
        .filter(Arrangement.project_id == project.id)
    )
    ready = (
        base.filter(Draft.status == "ready").order_by(Draft.created_at.desc()).first()
    )
    if ready is not None:
        return ready
    return base.order_by(Draft.created_at.desc()).first()


def _create_refresh_draft(
    db: Session, user: User, project: Project, bundle: Bundle, parent: Draft
) -> Optional[Dict[str, Any]]:
    """Carry-forward draft: the parent's arrangement re-lowered onto `bundle`
    (identity-remapped matrix, SAME seed — never a random new mix; new mix
    assets auto-place at the existing seams). parent_draft_id is set, so the
    worker's LLM matrix upgrade skips this draft — the arrangement is the
    parent's, not a redesign. Quota must already be reserved. Returns None on
    any failure so callers can fall back rather than break a push."""
    try:
        parent_bundle = db.get(Bundle, parent.bundle_id)
        contract_doc = refresh_contract(
            bundle.manifest,
            bundle.bundle_hash,
            int(parent.seed or 0),
            parent.contract,
            parent_bundle.manifest if parent_bundle is not None else None,
            str(parent.id),
            GENERATOR_VERSION,
            priors=duel_priors.load_priors(db, project.id),
            brief=_brief_payload(project),
        )
        draft = Draft(
            arrangement_id=parent.arrangement_id,
            bundle_id=bundle.id,
            parent_draft_id=parent.id,
            contract=contract_doc,
            contract_hash=sha256_of(contract_doc),
            seed=parent.seed,
            generator_version=GENERATOR_VERSION,
            status="queued",
        )
        db.add(draft)
        db.flush()
        desktop_sync.attach_cloud_draft(db, draft, "refresh")
        job = RenderJob(draft_id=draft.id, state="queued")
        db.add(job)
        db.commit()
        logger.info(
            "arranger.refresh_draft user=%s project=%s parent=%s draft=%s job=%s",
            user.id, project.id, parent.id, draft.id, job.id,
        )
        return {
            "draft_id": str(draft.id),
            "arrangement_id": str(draft.arrangement_id),
            "parent_draft_id": str(parent.id),
            "job_id": job.id,
            "status": "queued",
        }
    except Exception:  # noqa: BLE001 — refresh must never break its caller
        logger.warning("arranger.refresh_draft failed", exc_info=True)
        db.rollback()
        return None


def _get_owned_draft(db: Session, user: User, draft_id: UUID) -> Draft:
    row = (
        db.query(Draft)
        .join(Arrangement, Draft.arrangement_id == Arrangement.id)
        .join(Project, Arrangement.project_id == Project.id)
        .filter(Draft.id == draft_id, Project.user_id == user.id)
        .first()
    )
    if not row:
        raise HTTPException(status_code=404, detail={"error": "draft_not_found"})
    return row


def _draft_block_ids(draft: Draft) -> List[str]:
    return [b["block_id"] for b in draft.contract.get("blocks", [])]


def _draft_seam_ids(draft: Draft) -> List[str]:
    """See remix_service.seam_ids_for — one implementation, shared with the
    worker (which stamps seam dispositions into remix contracts). Includes
    the zone sub-targets (`seam_NN:tail` / `seam_NN:head`): they carry the
    seams' own verdict policy, so every seam call site treats them alike."""
    from app.services.arranger.remix_service import (
        seam_ids_for,
        seam_subtarget_ids_for,
    )

    return seam_ids_for(draft.contract) + seam_subtarget_ids_for(draft.contract)


def _feedback_events(db: Session, draft_id: UUID) -> List[Dict[str, Any]]:
    rows = (
        db.query(FeedbackEvent)
        .filter(FeedbackEvent.draft_id == draft_id)
        .order_by(FeedbackEvent.id)
        .all()
    )
    return [{"block_id": r.block_id, "verdict": r.verdict} for r in rows]


@router.post("/drafts/{draft_id}/feedback")
def post_feedback(
    draft_id: UUID,
    body: FeedbackRequest,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
):
    """Append GOOD/BAD/LOCK/UNLOCK signals (batch — the web outbox flushes
    several at once after offline stretches)."""
    user = _get_user(db, claims)
    draft = _get_owned_draft(db, user, draft_id)
    known_blocks = set(_draft_block_ids(draft))
    known_seams = set(_draft_seam_ids(draft))

    for event in body.events:
        if event.block_id in known_seams:
            if event.verdict not in ("good", "bad"):
                raise HTTPException(
                    status_code=422,
                    detail={
                        "error": "seam_verdict_invalid",
                        "message": "seams accept only good/bad — LOCK is section-only",
                    },
                )
        elif event.block_id not in known_blocks:
            raise HTTPException(
                status_code=422,
                detail={
                    "error": "unknown_block",
                    "message": f"block_id '{event.block_id}' is not in this draft's contract",
                },
            )
    for event in body.events:
        db.add(
            FeedbackEvent(
                draft_id=draft.id,
                user_id=user.id,
                block_id=event.block_id,
                verdict=event.verdict,
                tap_time_seconds=event.tap_time_seconds,
            )
        )
    db.commit()

    verdict_counts: Dict[str, int] = {}
    for event in body.events:
        verdict_counts[event.verdict] = verdict_counts.get(event.verdict, 0) + 1
    arranger_analytics.track(
        user.clerk_user_id,
        "arranger_feedback",
        {
            "events": len(body.events),
            "good": verdict_counts.get("good", 0),
            "bad": verdict_counts.get("bad", 0),
            "lock": verdict_counts.get("lock", 0),
            "unlock": verdict_counts.get("unlock", 0),
            "seams": sum(1 for e in body.events if e.block_id in known_seams),
        },
    )

    dispositions = effective_dispositions(
        _feedback_events(db, draft.id), _draft_block_ids(draft) + _draft_seam_ids(draft)
    )
    return {"accepted": len(body.events), "dispositions": dispositions}


@router.get("/drafts/{draft_id}/feedback")
def get_feedback(
    draft_id: UUID,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
):
    user = _get_user(db, claims)
    draft = _get_owned_draft(db, user, draft_id)
    events = _feedback_events(db, draft.id)
    from app.services.arranger.feedback_carry import carry_report

    return {
        "event_count": len(events),
        "dispositions": effective_dispositions(
            events, _draft_block_ids(draft) + _draft_seam_ids(draft)
        ),
        # Inherited verdicts: what carried from the parent draft and what was
        # dropped (re-rendered layers, vanished blocks, consumed BADs). None
        # on a root draft.
        "carry": carry_report(db, draft),
    }


# ---------------------------------------------------------------------------
# Section Duels — pairwise king-of-the-hill search over ONE section.
# A duel row = one rendered clip pair (a, b) + its verdict. Sessions fold
# over (draft, block_id); winners only become a new draft on /duels/apply.
# ---------------------------------------------------------------------------


class StartDuelRequest(BaseModel):
    block_id: str = Field(min_length=1, max_length=64)
    vary: str = Field(default="auto", pattern="^(auto|everything|entry|units|hold)$")


class DuelPickRequest(BaseModel):
    winner: str = Field(pattern="^(a|b|both_bad)$")
    # P2 vary chips: how the NEXT pair (queued by this pick) should differ.
    vary: str = Field(default="auto", pattern="^(auto|everything|entry|units|hold)$")


def _draft_project(db: Session, draft: Draft) -> Project:
    arrangement = db.get(Arrangement, draft.arrangement_id)
    project = db.get(Project, arrangement.project_id) if arrangement else None
    if project is None:
        raise HTTPException(status_code=404, detail={"error": "draft_not_found"})
    return project


def _not_editable_detail(draft: Draft) -> Dict[str, str]:
    """Why a draft has no editable matrix — and the remedy that fits. A mix
    the AI designer never touched (it was disabled, unreachable, or failed)
    is not 'old'; telling the user to create a new draft was the wrong fix
    when a remix of THIS mix is what they want."""
    generator = (draft.contract or {}).get("generator") or {}
    if not generator.get("llm"):
        return {
            "error": "not_editable",
            "message": (
                "This mix was arranged without the AI designer (it was unavailable when "
                "the draft rendered), so it cannot take verbal edits — Remix it, or create "
                "a new draft."
            ),
        }
    return {
        "error": "not_editable",
        "message": "This mix predates matrix arranging — create a new draft first.",
    }


def _require_ready_draft(draft: Draft) -> None:
    if draft.status != "ready":
        raise HTTPException(
            status_code=409,
            detail={"error": "draft_not_ready", "message": "Wait for the render to finish."},
        )


def _duel_rows(db: Session, draft_id: UUID, block_id: str) -> List[Duel]:
    return (
        db.query(Duel)
        .filter(Duel.draft_id == draft_id, Duel.block_id == block_id)
        .order_by(Duel.created_at, Duel.id)
        .all()
    )


def _duel_count(db: Session, draft_id: UUID) -> int:
    return db.query(Duel).filter(Duel.draft_id == draft_id).count()


def _duel_detail(duel: Duel, storage: Optional[TigrisStorage] = None) -> Dict[str, Any]:
    out: Dict[str, Any] = {
        "duel_id": str(duel.id),
        "draft_id": str(duel.draft_id) if duel.draft_id else None,
        "block_id": duel.block_id,
        "section_handle": duel_service.section_handle_of(duel.section_key),
        "section_key": duel.section_key,
        "round": duel.round,
        "stage": duel.stage,
        "vary": duel.vary,
        "incumbent_side": duel.incumbent_side,
        "state": duel.state,
        "error": duel.error,
        "winner": duel.winner,
        "a_url": None,
        "b_url": None,
        "created_at": duel.created_at.isoformat() if duel.created_at else None,
        "rendered_at": duel.rendered_at.isoformat() if duel.rendered_at else None,
    }
    if duel.state == "ready" and storage is not None:
        expiry = settings.arranger_presign_expiry_seconds
        if duel.a_key:
            out["a_url"] = storage.presign_get(duel.a_key, expiry)
        if duel.b_key:
            out["b_url"] = storage.presign_get(duel.b_key, expiry)
    return out


def _duel_session_dict(
    db: Session, draft: Draft, block: Dict[str, Any], rows: List[Duel]
) -> Dict[str, Any]:
    folded = duel_service.fold_session(rows)
    own_hash = duel_service.recipe_hash(
        duel_service.section_recipe(draft.contract, block["block_id"])
    )
    return {
        "block_id": block["block_id"],
        "section_handle": duel_service.section_handle_of(duel_service.section_key(block)),
        "rounds": folded["rounds"],
        "incumbent_wins": folded["incumbent_wins"],
        "settled": folded["settled"],
        "champion_side": folded["champion_side"],
        "champion_differs": bool(
            folded["incumbent_hash"] and folded["incumbent_hash"] != own_hash
        ),
        "tried_modes": list(folded["tried_modes"]),
        "reroll_both": folded["reroll_both"],
        "cap": {"used": _duel_count(db, draft.id), "limit": settings.arranger_duels_per_draft},
    }


def _section_block_or_400(draft: Draft, block_id: str) -> Dict[str, Any]:
    block = next(
        (b for b in draft.contract.get("blocks") or [] if b.get("block_id") == block_id),
        None,
    )
    # S-385: the pickup bars lead in to the first section; they are not one.
    if block is None or block.get("kind") != "section" or is_pickup_block(block):
        raise HTTPException(
            status_code=400,
            detail={
                "error": "not_a_section",
                "message": f"'{block_id}' is not a section of this mix — duels run per section.",
            },
        )
    return block


def _queue_duel(
    db: Session,
    user: User,
    project: Project,
    draft: Draft,
    block: Dict[str, Any],
    vary_hint: Optional[str],
    rows: List[Duel],
) -> Duel:
    """Fold the session, pick the knob, build both recipes, insert the row.
    No warm_inference, no render quota: clips are short and unmetered (the
    per-draft cap is the spend guard — checked by the caller)."""
    folded = duel_service.fold_session(rows)
    vary = duel_service.next_vary(folded, vary_hint)
    round_no = int(folded["round_next"])
    block_id = block["block_id"]
    contract = draft.contract
    stem_refs = contract.get("stem_refs") or {}

    if folded["reroll_both"]:
        a_recipe = duel_challenger(contract, block_id, round_no, vary, "a")
        b_recipe = duel_challenger(contract, block_id, round_no, vary, "b")
        incumbent_side = None
    else:
        incumbent = folded["incumbent"]
        a_recipe = (
            deepcopy(incumbent)
            if incumbent is not None
            else duel_service.section_recipe(contract, block_id)
        )
        b_recipe = duel_challenger(
            contract, block_id, round_no, vary, "b",
            incumbent=incumbent,
            tried_modes=folded["tried_modes"],
        )
        incumbent_side = "a"

    duel = Duel(
        project_id=project.id,
        user_id=user.id,
        draft_id=draft.id,
        block_id=block_id,
        section_key=duel_service.section_key(block),
        round=round_no,
        incumbent_side=incumbent_side,
        vary=vary,
        stage=duel_service.stage_for(vary),
        a_recipe=a_recipe,
        b_recipe=b_recipe,
        a_features=duel_service.features_from_recipe(a_recipe, stem_refs),
        b_features=duel_service.features_from_recipe(b_recipe, stem_refs),
        a_hash=duel_service.recipe_hash(a_recipe),
        b_hash=duel_service.recipe_hash(b_recipe),
        state="queued",
    )
    db.add(duel)
    db.commit()
    logger.info(
        "arranger.duel_queued duel=%s draft=%s block=%s round=%d vary=%s stage=%s",
        duel.id, draft.id, block_id, round_no, vary, duel.stage,
    )
    return duel


def _get_owned_duel(db: Session, draft: Draft, duel_id: UUID) -> Duel:
    duel = db.get(Duel, duel_id)
    if duel is None or duel.draft_id != draft.id:
        raise HTTPException(status_code=404, detail={"error": "duel_not_found"})
    return duel


@router.post("/drafts/{draft_id}/duels", status_code=202)
def start_duel(
    draft_id: UUID,
    body: StartDuelRequest,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
):
    """Queue the next clip pair for one section of a READY draft: the
    standing incumbent (or the draft's own version) against a challenger
    (two fresh challengers after a both_bad). 202 with the queued duel."""
    user = _get_user(db, claims)
    draft = _get_owned_draft(db, user, draft_id)
    project = _draft_project(db, draft)
    _require_ready_draft(draft)
    block = _section_block_or_400(draft, body.block_id)
    limit = settings.arranger_duels_per_draft
    if _duel_count(db, draft.id) >= limit:
        raise HTTPException(
            status_code=429,
            detail={
                "error": "arranger_duel_limit_exceeded",
                "message": f"This mix has used all {limit} duels — apply the winners to a new mix.",
                "limit": limit,
            },
        )
    rows = _duel_rows(db, draft.id, body.block_id)
    hint = None if body.vary == "auto" else body.vary
    duel = _queue_duel(db, user, project, draft, block, hint, rows)
    return _duel_detail(duel)


@router.get("/drafts/{draft_id}/duels")
def list_duels(
    draft_id: UUID,
    block_id: str = Query(min_length=1, max_length=64),
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
    storage: TigrisStorage = Depends(get_storage),
):
    """Resume a section's session: the folded state + every duel row."""
    user = _get_user(db, claims)
    draft = _get_owned_draft(db, user, draft_id)
    block = _section_block_or_400(draft, block_id)
    rows = _duel_rows(db, draft.id, block_id)
    return {
        "session": _duel_session_dict(db, draft, block, rows),
        "duels": [_duel_detail(d, storage) for d in rows],
    }


@router.get("/drafts/{draft_id}/duels/{duel_id}")
def get_duel(
    draft_id: UUID,
    duel_id: UUID,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
    storage: TigrisStorage = Depends(get_storage),
):
    user = _get_user(db, claims)
    draft = _get_owned_draft(db, user, draft_id)
    duel = _get_owned_duel(db, draft, duel_id)
    return _duel_detail(duel, storage)


@router.post("/drafts/{draft_id}/duels/{duel_id}/pick")
def pick_duel(
    draft_id: UUID,
    duel_id: UUID,
    body: DuelPickRequest,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
    storage: TigrisStorage = Depends(get_storage),
):
    """Record the verdict (a / b / both_bad — skip is never posted) and,
    unless the section is settled or the draft capped, queue the next pair
    in the same request. Idempotent on a repeated identical verdict."""
    user = _get_user(db, claims)
    draft = _get_owned_draft(db, user, draft_id)
    project = _draft_project(db, draft)
    duel = _get_owned_duel(db, draft, duel_id)
    block = _section_block_or_400(draft, duel.block_id)

    if duel.winner is not None:
        if duel.winner != body.winner:
            raise HTTPException(
                status_code=409,
                detail={"error": "duel_already_picked", "winner": duel.winner},
            )
        rows = _duel_rows(db, draft.id, duel.block_id)
        position = next((i for i, r in enumerate(rows) if r.id == duel.id), -1)
        following = rows[position + 1] if 0 <= position < len(rows) - 1 else None
        return {
            "duel": _duel_detail(duel, storage),
            "session": _duel_session_dict(db, draft, block, rows),
            "next": _duel_detail(following, storage) if following else None,
        }
    if duel.state != "ready":
        raise HTTPException(
            status_code=409,
            detail={"error": "duel_not_ready", "state": duel.state},
        )

    duel.winner = body.winner
    duel.picked_at = datetime.utcnow()
    db.commit()

    rows = _duel_rows(db, draft.id, duel.block_id)
    folded = duel_service.fold_session(rows)
    arranger_analytics.track(
        user.clerk_user_id,
        "arranger_duel_pick",
        {
            "winner": body.winner,
            "round": duel.round,
            "stage": duel.stage,
            "vary": duel.vary,
            "streak": folded["incumbent_wins"],
            "settled": 1 if folded["settled"] else 0,
        },
    )

    following: Optional[Duel] = None
    capped = _duel_count(db, draft.id) >= settings.arranger_duels_per_draft
    if not folded["settled"] and not capped and draft.status == "ready":
        following = _queue_duel(
            db, user, project, draft, block, None if body.vary == "auto" else body.vary, rows
        )
        rows = _duel_rows(db, draft.id, duel.block_id)
    return {
        "duel": _duel_detail(duel, storage),
        "session": _duel_session_dict(db, draft, block, rows),
        "next": _duel_detail(following, storage) if following else None,
    }


def _standing_winners(db: Session, draft: Draft) -> List[Dict[str, Any]]:
    """Every section of the draft whose standing incumbent differs from the
    draft's own block, as `duel-apply` winner entries."""
    block_ids = [
        row[0]
        for row in db.query(Duel.block_id)
        .filter(Duel.draft_id == draft.id)
        .distinct()
        .all()
    ]
    winners: List[Dict[str, Any]] = []
    for block_id in sorted(block_ids):
        block = next(
            (b for b in draft.contract.get("blocks") or [] if b.get("block_id") == block_id),
            None,
        )
        if block is None or block.get("kind") != "section" or is_pickup_block(block):
            continue
        folded = duel_service.fold_session(_duel_rows(db, draft.id, block_id))
        if folded["incumbent"] is None:
            continue
        own_hash = duel_service.recipe_hash(duel_service.section_recipe(draft.contract, block_id))
        if folded["incumbent_hash"] == own_hash:
            continue
        winners.append(
            {
                "block_id": block_id,
                "duel_id": folded["incumbent_duel_id"],
                "round": folded["incumbent_round"],
                "recipe": folded["incumbent"],
            }
        )
    return winners


@router.post("/drafts/{draft_id}/duels/apply", status_code=202)
def apply_duels(
    draft_id: UUID,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
):
    """Apply ALL standing winners on this draft as ONE child draft (one
    render): the brain splices each winner's section + adjacent blends and
    patches plan.matrix so Edit/Remix/Refresh never revert it. parent_draft_id
    is set ⇒ no LLM upgrade and no pending_edit on the child."""
    user = _get_user(db, claims)
    parent = _get_owned_draft(db, user, draft_id)
    _require_ready_draft(parent)
    winners = _standing_winners(db, parent)
    if not winners:
        raise HTTPException(
            status_code=409,
            detail={
                "error": "no_duel_winners",
                "message": "No section has a standing winner that differs from this mix.",
            },
        )

    from app.services.arranger.seam_bed import warm_inference

    warm_inference()  # overlap GPU cold start with the splice + queue work

    ok, tier_or_error = quota.reserve_render(db, user)
    if not ok:
        raise HTTPException(status_code=429, detail=tier_or_error)

    bundle = db.get(Bundle, parent.bundle_id)
    contract_doc = duel_apply(
        parent.contract,
        str(parent.id),
        winners,
        GENERATOR_VERSION,
        manifest=bundle.manifest if bundle is not None else None,
    )
    child = Draft(
        arrangement_id=parent.arrangement_id,
        bundle_id=parent.bundle_id,
        parent_draft_id=parent.id,
        contract=contract_doc,
        contract_hash=sha256_of(contract_doc),
        seed=parent.seed,
        generator_version=GENERATOR_VERSION,
        status="queued",
    )
    db.add(child)
    db.flush()
    desktop_sync.attach_cloud_draft(db, child, "duel")
    job = RenderJob(draft_id=child.id, state="queued")
    db.add(job)
    db.commit()
    applied = [
        {
            "block_id": entry.get("block_id"),
            "section_handle": entry.get("section_handle"),
        }
        for entry in ((contract_doc.get("plan") or {}).get("duel") or {}).get("applied") or []
    ] or [
        {"block_id": w["block_id"], "section_handle": duel_service.section_handle_of(
            duel_service.section_key(w["recipe"]["section"]))}
        for w in winners
    ]
    logger.info(
        "arranger.duel_apply parent=%s child=%s job=%s sections=%s",
        parent.id, child.id, job.id, [a["block_id"] for a in applied],
    )
    arranger_analytics.track(
        user.clerk_user_id,
        "arranger_draft_requested",
        {"kind": "duel_apply", "sections": len(applied)},
    )
    return {
        "draft_id": str(child.id),
        "parent_draft_id": str(parent.id),
        "status": "queued",
        "applied": applied,
    }


@router.post("/drafts/{draft_id}/refresh", status_code=202)
def refresh_draft(
    draft_id: UUID,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
):
    """Carry THIS draft's arrangement onto the project's LATEST sealed
    bundle: identity-remapped matrix + same seed, re-lowered — the mix stays
    as-is except for what actually changed in the project (new mix assets
    auto-place at the existing seams). Never a random new mix."""
    user = _get_user(db, claims)
    parent = _get_owned_draft(db, user, draft_id)
    arrangement = db.get(Arrangement, parent.arrangement_id)
    project = db.get(Project, arrangement.project_id) if arrangement else None
    if project is None or project.user_id != user.id:
        raise HTTPException(status_code=404, detail={"error": "draft_not_found"})
    if parent.origin == "desktop":
        raise HTTPException(
            status_code=409,
            detail={
                "error": "desktop_draft",
                "message": "The desktop owns this arrangement and syncs new stems itself.",
            },
        )

    latest = (
        db.query(Bundle)
        .filter(Bundle.project_id == project.id, Bundle.state == "sealed")
        .order_by(Bundle.sealed_at.desc())
        .first()
    )
    if latest is None:
        raise HTTPException(
            status_code=409,
            detail={
                "error": "no_sealed_bundle",
                "message": "Push the project before refreshing drafts.",
            },
        )
    if latest.id == parent.bundle_id:
        raise HTTPException(
            status_code=409,
            detail={
                "error": "already_latest",
                "message": "This mix is already arranged from the latest sync.",
            },
        )

    from app.services.arranger.seam_bed import warm_inference

    warm_inference()  # overlap GPU cold start with contract + queue work

    ok, tier_or_error = quota.reserve_render(db, user)
    if not ok:
        raise HTTPException(status_code=429, detail=tier_or_error)

    result = _create_refresh_draft(db, user, project, latest, parent)
    if result is None:
        raise HTTPException(
            status_code=500,
            detail={"error": "refresh_failed", "message": "Could not refresh this mix."},
        )
    arranger_analytics.track(
        user.clerk_user_id, "arranger_draft_requested", {"kind": "refresh"}
    )
    return result


@router.post("/drafts/{draft_id}/remix", status_code=202)
def remix_draft(
    draft_id: UUID,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
):
    """Generate + queue a child draft honoring the parent's feedback: LOCKed
    and kept blocks copy VERBATIM (identical audio by renderer determinism);
    BAD blocks reroll with a seeded variation that differs from the parent."""
    user = _get_user(db, claims)
    parent = _get_owned_draft(db, user, draft_id)
    # A parent still rendering has a contract the user never heard (and a
    # new draft's procedural contract is about to be replaced by the LLM's);
    # a failed one has nothing to remix. Same guard /edit and /restyle have.
    _require_ready_draft(parent)

    from app.services.arranger.seam_bed import warm_inference

    warm_inference()  # overlap GPU cold start with the LLM phase

    ok, tier_or_error = quota.reserve_render(db, user)
    if not ok:
        raise HTTPException(status_code=429, detail=tier_or_error)

    dispositions = effective_dispositions(
        _feedback_events(db, parent.id),
        # Seam ids ride along so seam verdicts reach the child's remix node
        # (seam_bed's re-roll salt) on the mechanical path too — the matrix
        # path gets them stamped by the worker instead.
        _draft_block_ids(parent) + _draft_seam_ids(parent),
    )
    if ((parent.contract or {}).get("plan") or {}).get("matrix"):
        # Matrix drafts remix via the worker's LLM redesign: BAD sections get
        # re-designed with locked columns pinned MECHANICALLY; the pending
        # marker rides a COPY of the parent contract (same pattern as /edit).
        import copy as _copy

        contract_doc = _copy.deepcopy(parent.contract)
        contract_doc["plan"]["pending_edit"] = {"kind": "remix"}
    else:
        contract_doc = remix_contract(
            parent.contract, str(parent.id), dispositions, GENERATOR_VERSION,
            priors=duel_priors.load_priors(db, _draft_project(db, parent).id),
        )
    child = Draft(
        arrangement_id=parent.arrangement_id,
        bundle_id=parent.bundle_id,
        parent_draft_id=parent.id,
        contract=contract_doc,
        contract_hash=sha256_of(contract_doc),
        seed=parent.seed,
        generator_version=GENERATOR_VERSION,
        status="queued",
    )
    db.add(child)
    db.flush()
    desktop_sync.attach_cloud_draft(db, child, "remix")
    job = RenderJob(draft_id=child.id, state="queued")
    db.add(job)
    db.commit()
    logger.info(
        "arranger.remix parent=%s child=%s dispositions=%s",
        parent.id, child.id, dispositions,
    )
    rerolled = [b for b, d in dispositions.items() if d == "reroll"]
    locked = [b for b, d in dispositions.items() if d == "lock"]
    arranger_analytics.track(
        user.clerk_user_id,
        "arranger_draft_requested",
        {"kind": "remix", "rerolled": len(rerolled), "locked": len(locked)},
    )
    return {
        "draft_id": str(child.id),
        "parent_draft_id": str(parent.id),
        "job_id": job.id,
        "status": "queued",
        "rerolled_blocks": rerolled,
        "locked_blocks": locked,
    }


class EditDraftRequest(BaseModel):
    # 2000, not 500: the SPA composes ONE instruction out of per-target
    # feedback ("A1 [👎 bad]: too abrupt · B2: pads later · …"), so this cap
    # is really "how much of the arrangement may I comment on in one pass?".
    # A typical 8-section mix has 15 feedback targets (8 sections + 7 seams);
    # at 500 chars a full pass ran out after ~5 notes and the user had to
    # submit in batches — splitting one intent across two renders, where the
    # second no longer sees the mix the first was about. Nothing downstream
    # needed the smaller number: the instruction lands in the contract JSONB
    # (no column limit) and goes verbatim into the edit prompt, where 2000
    # chars is ~500 tokens beside a much larger layer table. The spend guard
    # is the render quota reserved below, which is per-edit and indifferent
    # to instruction length.
    instruction: str = Field(min_length=3, max_length=2000)


@router.post("/drafts/{draft_id}/edit", status_code=202)
def edit_draft(
    draft_id: UUID,
    body: EditDraftRequest,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
):
    """Verbal edit: queue a child draft whose contract will be the parent's
    matrix with the instruction applied as structured ops (worker-side LLM;
    see matrix_llm.apply_edit). Everything the user didn't mention stays
    byte-identical. 409 when the parent has no editable matrix."""
    import copy as _copy

    user = _get_user(db, claims)
    parent = _get_owned_draft(db, user, draft_id)

    from app.services.arranger.seam_bed import warm_inference

    warm_inference()  # overlap GPU cold start with the LLM phase
    if parent.status != "ready":
        raise HTTPException(
            status_code=409,
            detail={"error": "draft_not_ready", "message": "Wait for the mix to finish rendering."},
        )
    if not ((parent.contract or {}).get("plan") or {}).get("matrix"):
        raise HTTPException(status_code=409, detail=_not_editable_detail(parent))

    ok, tier_or_error = quota.reserve_render(db, user)
    if not ok:
        raise HTTPException(status_code=429, detail=tier_or_error)

    contract_doc = _copy.deepcopy(parent.contract)
    contract_doc["plan"]["pending_edit"] = {"instruction": body.instruction}
    child = Draft(
        arrangement_id=parent.arrangement_id,
        bundle_id=parent.bundle_id,
        parent_draft_id=parent.id,
        contract=contract_doc,
        contract_hash=sha256_of(contract_doc),
        seed=parent.seed,
        generator_version=GENERATOR_VERSION,
        status="queued",
    )
    db.add(child)
    db.flush()
    desktop_sync.attach_cloud_draft(db, child, "edit")
    job = RenderJob(draft_id=child.id, state="queued")
    db.add(job)
    db.commit()
    logger.info(
        "arranger.edit parent=%s child=%s instruction=%s",
        parent.id, child.id, body.instruction[:120],
    )
    arranger_analytics.track(
        user.clerk_user_id, "arranger_draft_requested", {"kind": "edit"}
    )
    return {
        "draft_id": str(child.id),
        "parent_draft_id": str(parent.id),
        "job_id": job.id,
        "status": "queued",
    }


class RestyleRequest(BaseModel):
    style: str = Field(min_length=3, max_length=300)


@router.post("/drafts/{draft_id}/restyle", status_code=202)
def restyle_draft(
    draft_id: UUID,
    body: RestyleRequest,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
):
    """Whole-arrangement re-design under a NEW style directive: queues a
    child whose matrix the worker regenerates with locked sections pinned."""
    import copy as _copy

    user = _get_user(db, claims)
    parent = _get_owned_draft(db, user, draft_id)

    from app.services.arranger.seam_bed import warm_inference

    warm_inference()  # overlap GPU cold start with the LLM phase
    if parent.status != "ready":
        raise HTTPException(
            status_code=409,
            detail={"error": "draft_not_ready", "message": "Wait for the mix to finish rendering."},
        )
    if not ((parent.contract or {}).get("plan") or {}).get("matrix"):
        raise HTTPException(status_code=409, detail=_not_editable_detail(parent))

    ok, tier_or_error = quota.reserve_render(db, user)
    if not ok:
        raise HTTPException(status_code=429, detail=tier_or_error)

    contract_doc = _copy.deepcopy(parent.contract)
    contract_doc["plan"]["style"] = body.style
    contract_doc["plan"]["pending_edit"] = {"kind": "redesign", "style": body.style}
    child = Draft(
        arrangement_id=parent.arrangement_id,
        bundle_id=parent.bundle_id,
        parent_draft_id=parent.id,
        contract=contract_doc,
        contract_hash=sha256_of(contract_doc),
        seed=parent.seed,
        generator_version=GENERATOR_VERSION,
        status="queued",
    )
    db.add(child)
    db.flush()
    desktop_sync.attach_cloud_draft(db, child, "restyle")
    job = RenderJob(draft_id=child.id, state="queued")
    db.add(job)
    db.commit()
    logger.info(
        "arranger.restyle parent=%s child=%s style=%s",
        parent.id, child.id, body.style[:80],
    )
    arranger_analytics.track(
        user.clerk_user_id, "arranger_draft_requested", {"kind": "restyle"}
    )
    return {
        "draft_id": str(child.id),
        "parent_draft_id": str(parent.id),
        "job_id": job.id,
        "status": "queued",
    }


def _desktop_draft_fields(db: Session, draft: Draft, project: Project) -> Dict[str, Any]:
    """A desktop draft's extra view (S-064). It is 'ready' at birth; what it
    plays is the desktop's own master when uploaded (the real mix, preferred),
    else the throttled server preview once rendered, else nothing yet.
    `catalog` (S-075) is the composition it was lowered over — the web draws
    silent lanes and unplaced scenes from it and hands it to applyOps."""
    from app.services.arranger.desktop_catalog import catalog_from_manifest

    bundle = db.get(Bundle, draft.bundle_id)
    out: Dict[str, Any] = {
        "origin": "desktop",
        "is_proposal": False,
        "parent_draft_id": str(draft.parent_draft_id) if draft.parent_draft_id else None,
        "doc_hash": draft.doc_hash,
        "contract_version": draft.contract_version,
        "preview_status": draft.preview_status,
        "master_source": draft.master_source,
        "master_report": draft.master_report,
        "playback": None,
        "contract": draft.contract,
        "catalog": catalog_from_manifest(bundle.manifest) if bundle is not None else None,
    }
    storage = get_storage()
    expiry = settings.arranger_presign_expiry_seconds
    stem = _download_filename_stem(project.title, str(draft.id))
    if draft.master_source == "desktop" and draft.master_key:
        fmt = str((draft.master_report or {}).get("format") or "wav")
        out["playback"] = "desktop_master"
        out["audio_url"] = storage.presign_get(draft.master_key, expiry)
        out[f"download_{fmt}_url"] = storage.presign_get(
            draft.master_key, expiry, download_filename=f"{stem}.{fmt}"
        )
    elif draft.audio_key:
        out["playback"] = "server_preview"
        out["audio_url"] = storage.presign_get(draft.audio_key, expiry)
        out["download_m4a_url"] = storage.presign_get(
            draft.audio_key, expiry, download_filename=f"{stem}.m4a"
        )
    if draft.peaks_key and out["playback"] == "server_preview":
        out["peaks_url"] = storage.presign_get(draft.peaks_key, expiry)
    return out


def _download_filename_stem(title: Optional[str], draft_id: str) -> str:
    """ASCII-safe basename for Content-Disposition: slugged project title
    (or 'arrangement') plus the short draft id every conversation uses."""
    slug = re.sub(r"[^A-Za-z0-9]+", "-", title or "").strip("-").lower()[:48]
    return f"{slug or 'arrangement'}-{draft_id[:8]}"


@router.get("/drafts/{draft_id}")
def get_draft(
    draft_id: UUID,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
):
    user = _get_user(db, claims)
    row = (
        db.query(Draft, Project)
        .join(Arrangement, Draft.arrangement_id == Arrangement.id)
        .join(Project, Arrangement.project_id == Project.id)
        .filter(Draft.id == draft_id, Project.user_id == user.id)
        .first()
    )
    if not row:
        raise HTTPException(status_code=404, detail={"error": "draft_not_found"})
    draft, project = row

    latest_sealed = _latest_sealed_bundle(db, project.id)
    out: Dict[str, Any] = {
        "draft_id": str(draft.id),
        "arrangement_id": str(draft.arrangement_id),
        "bundle_id": str(draft.bundle_id),
        # Informational only — an older-bundle mix stays playable forever.
        "from_latest_bundle": latest_sealed is not None
        and draft.bundle_id == latest_sealed.id,
        "status": draft.status,
        "seed": draft.seed,
        "contract_hash": draft.contract_hash,
        "generator_version": draft.generator_version,
        "renderer_version": draft.renderer_version,
        "created_at": draft.created_at.isoformat(),
        "rendered_at": draft.rendered_at.isoformat() if draft.rendered_at else None,
        "duration_seconds": draft.duration_seconds,
        "lufs": draft.lufs,
        "error": draft.error,
    }
    if draft.origin == "desktop":
        out.update(_desktop_draft_fields(db, draft, project))
        return out
    if draft.is_proposal:
        out["is_proposal"] = True
        out["proposal_source"] = draft.proposal_source
    if draft.status == "ready" and draft.audio_key:
        storage = get_storage()
        expiry = settings.arranger_presign_expiry_seconds
        out["audio_url"] = storage.presign_get(draft.audio_key, expiry)
        if draft.peaks_key:
            out["peaks_url"] = storage.presign_get(draft.peaks_key, expiry)
        # Download variants: the same objects presigned with an attachment
        # disposition, so browsers SAVE them under a real name instead of
        # navigating into a bare media view. The WAV is the full-quality
        # master (never streamed for playback); the m4a re-offers the small
        # playback file for phones.
        stem = _download_filename_stem(project.title, str(draft.id))
        if draft.master_key:
            out["download_wav_url"] = storage.presign_get(
                draft.master_key, expiry, download_filename=f"{stem}.wav"
            )
        out["download_m4a_url"] = storage.presign_get(
            draft.audio_key, expiry, download_filename=f"{stem}.m4a"
        )
        out["contract"] = draft.contract
    return out


class StemUrlsRequest(BaseModel):
    """None = presign every stem the draft's contract references."""
    content_hashes: Optional[List[str]] = None


@router.post("/drafts/{draft_id}/stem-urls")
def get_draft_stem_urls(
    draft_id: UUID,
    body: StemUrlsRequest,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
    storage: TigrisStorage = Depends(get_storage),
):
    """Presigned GETs for the per-layer stem blobs a draft's contract uses —
    the desktop 'Export Mix to Ableton' flow downloads any stems it no longer
    holds locally. Hashes are validated against the contract's stem_refs so
    this can never presign arbitrary keys."""
    user = _get_user(db, claims)
    row = (
        db.query(Draft, Project)
        .join(Arrangement, Draft.arrangement_id == Arrangement.id)
        .join(Project, Arrangement.project_id == Project.id)
        .filter(Draft.id == draft_id, Project.user_id == user.id)
        .first()
    )
    if not row:
        raise HTTPException(status_code=404, detail={"error": "draft_not_found"})
    draft, project = row
    if draft.status != "ready":
        raise HTTPException(
            status_code=409,
            detail={"error": "draft_not_ready", "message": "Wait for the render to finish."},
        )

    allowed = {
        ref.get("content_hash")
        for ref in ((draft.contract or {}).get("stem_refs") or {}).values()
        if ref.get("content_hash")
    }
    requested = body.content_hashes if body.content_hashes is not None else sorted(allowed)
    unknown = [sha for sha in requested if sha not in allowed]
    if unknown:
        raise HTTPException(
            status_code=422,
            detail={"error": "unknown_content_hash", "hashes": unknown[:10]},
        )

    expiry = settings.arranger_presign_expiry_seconds
    body = {
        "urls": {
            sha: storage.presign_get(blob_key(str(user.id), str(project.id), sha), expiry)
            for sha in requested
        },
        "expires_in_seconds": expiry,
    }
    if settings.arranger_stem_sidecars:
        # S-198: the compressed web copies, ADDED beside the WAVs (the desktop's
        # Ableton export keeps reading `urls`). Missing ones are queued: a
        # bundle sealed before sidecars heals on first use.
        fmt = settings.arranger_stem_sidecar_format
        stem_sidecars.enqueue(db, user.id, project.id, requested, fmt)
        rows = stem_sidecars.sidecar_rows(db, project.id, requested, fmt)
        done = [sha for sha in requested if sha in rows and rows[sha].state == "done"]
        body["sidecars"] = {
            "format": fmt,
            "urls": {sha: storage.presign_get(sidecar_key(str(user.id), str(project.id), sha, fmt), expiry)
                     for sha in done},
            # The web checks decoded buffer.length against these (AudioContext
            # at the source rate) and falls back to `urls` on a mismatch.
            "frames": {sha: rows[sha].frames for sha in done},
            "sample_rates": {sha: rows[sha].sample_rate for sha in done},
            "pending": [sha for sha in requested if sha in rows and rows[sha].state in ("pending", "running")],
        }
    return body


@router.get("/projects/{project_id}/duel-priors")
def get_duel_priors(
    project_id: UUID,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
):
    """Section Duels P3 readback: what the project's duel log adds up to —
    the Bradley–Terry blob the brain receives, per-section progress
    (streak / settled / champion), and the human-readable highlights."""
    user = _get_user(db, claims)
    project = _get_owned_project(db, user, project_id)
    return duel_priors.readback(db, project.id)
