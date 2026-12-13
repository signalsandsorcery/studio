"""
Bundle push protocol: begin (idempotent by bundle_hash, dedup plan + presigned
PUTs, storage reservation) and finalize (HEAD-verify, seal, quota commit).
Blueprint §12 "Upload protocol".

Stem bytes NEVER transit the gateway — the 10 MB body cap stays; clients PUT
directly to Tigris with the presigned URLs returned here.

D-089 (uploads that trickle over sessions, possibly days, one begin per
session): blobs persist independently of bundles — begin ADOPTS a referenced
blob already in storage under the caller's own project prefix — and
reservations are re-made at each begin, so edited sessions never stack.
Finalize reserves any shortfall itself before sealing.
"""
import logging
from datetime import datetime, timedelta
from typing import Any, Dict, List, Optional
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.orm import Session

from app.config import settings
from app.models.arranger import Blob, Bundle, BundleFile, Project, UserArrangerStorage
from app.models.user import User
from app.services.arranger import analytics as arranger_analytics, stem_sidecars
from app.services.arranger import contract, quota
from app.services.arranger.storage import TigrisStorage, blob_key

logger = logging.getLogger(__name__)


def get_or_create_project(db: Session, user: User, document_id: str, title: str) -> Project:
    project = (
        db.query(Project)
        .filter(Project.user_id == user.id, Project.document_id == document_id)
        .first()
    )
    if project:
        if title and project.title != title:
            project.title = title
            project.updated_at = datetime.utcnow()
        return project

    tier = quota.get_subscription_tier(db, user.plan)
    project_count = db.query(Project).filter(Project.user_id == user.id).count()
    if project_count >= tier.arranger_max_projects:
        raise HTTPException(
            status_code=429,
            detail={
                "error": "arranger_project_limit_exceeded",
                "message": (
                    f"Project limit reached for your {tier.display_name} plan "
                    f"({tier.arranger_max_projects}). Delete a project to connect a new one."
                ),
                "limit": tier.arranger_max_projects,
            },
        )
    project = Project(user_id=user.id, document_id=document_id, title=title or None)
    db.add(project)
    db.flush()
    return project


def _storage_verified_blobs(
    db: Session,
    storage: TigrisStorage,
    user: User,
    project: Project,
    files: List[Dict[str, Any]],
) -> set:
    """Ledgered shas referenced by this manifest that are VERIFIED present in
    storage (HEAD, size checked against the ledger row).

    The ledger is a cache of storage truth, never the authority: a row whose
    object is gone (bucket lifecycle, manual cleanup) or the wrong size is
    DEAD — delete it, release its used bytes, and let the plan re-upload the
    blob. Skipping it on trust would seal a bundle whose audio doesn't exist.
    Only shas this manifest references are HEADed, so the cost is one HEAD
    per skip candidate, not per ledger row.
    """
    referenced = {f["sha256"] for f in files}
    rows = (
        db.query(Blob)
        .filter(
            Blob.user_id == user.id,
            Blob.project_id == project.id,
            Blob.sha256.in_(referenced),
        )
        .all()
    )
    verified: set = set()
    for row in rows:
        size = storage.head_size(blob_key(str(user.id), str(project.id), row.sha256))
        if size == row.size_bytes:
            verified.add(row.sha256)
        else:
            logger.warning(
                "arranger.dead_ledger_blob user=%s project=%s sha=%s ledger_bytes=%s storage_bytes=%s",
                user.id, project.id, row.sha256, row.size_bytes, size,
            )
            quota.release_used_bytes(db, user.id, row.size_bytes)
            db.delete(row)
    return verified


def _adopt_uploaded_blobs(
    db: Session,
    storage: TigrisStorage,
    user: User,
    project: Project,
    files: List[Dict[str, Any]],
    verified: set,
) -> set:
    """D-089: blobs persist independently of bundles. A referenced, unledgered
    sha whose object is already in storage — under THIS user's THIS project
    prefix only (an earlier session's upload under any bundle) — is ledgered
    and counted as used now, so no later begin asks for it again. Verified by
    size: Tigris exposes no SHA-256 on HEAD (the ETag is an MD5), so this is
    the same trust as finalize's HEAD check. Returns every such sha — ones a
    concurrent begin ledgered first included (present, just not counted twice)."""
    declared: Dict[str, int] = {}
    for f in files:
        declared.setdefault(f["sha256"], int(f["size_bytes"]))
    ledgered = {
        sha for (sha,) in db.query(Blob.sha256).filter(
            Blob.user_id == user.id, Blob.project_id == project.id,
            Blob.sha256.in_(set(declared)))
    }
    present: set = set()
    counted = 0
    for sha, size in declared.items():
        if sha in verified or sha in ledgered:
            continue
        if storage.head_size(blob_key(str(user.id), str(project.id), sha)) != size:
            continue  # absent, or the wrong size: the plan asks for it again
        present.add(sha)
        if _ledger_once(db, user.id, project.id, sha, size):
            counted += size
    if present:
        logger.info("arranger.blobs_adopted user=%s project=%s n=%d bytes_counted=%d", user.id, project.id,
                    len(present), counted)
    return present


def _ledger_once(db: Session, user_id: UUID, project_id: UUID, sha: str, size: int) -> bool:
    """Ledger one blob and count its bytes as used — exactly once, even when
    two begins adopt it at the same instant (INSERT … ON CONFLICT DO NOTHING;
    only the inserter counts, atomically). True if this call ledgered it."""
    insert = pg_insert if db.bind.dialect.name == "postgresql" else sqlite_insert
    inserted = db.execute(
        insert(Blob)
        .values(user_id=user_id, project_id=project_id, sha256=sha, size_bytes=size,
                created_at=datetime.utcnow())
        .on_conflict_do_nothing(index_elements=["user_id", "project_id", "sha256"])
        .returning(Blob.sha256)  # a row only if THIS call inserted (rowcount isn't reliable here)
    ).scalar_one_or_none()
    if inserted is None:
        return False
    quota.get_or_create_storage_row(db, user_id)
    db.execute(
        update(UserArrangerStorage)
        .where(UserArrangerStorage.user_id == user_id)
        .values(bytes_used=UserArrangerStorage.bytes_used + size, updated_at=datetime.utcnow())
    )
    return True


def _release_stale_reservations(db: Session, user: User, keep: Optional[UUID] = None) -> int:
    """D-089: reservations are re-made at each begin. The user's OTHER
    uploading bundles whose upload URLs have expired (begun longer ago than the
    presign expiry) give their reservation back — they stay resumable, and a
    re-begin re-reserves; their finalize reserves any shortfall itself. A
    bundle another device is uploading with live URLs keeps its reservation.
    Returns the bytes released (no commit)."""
    cutoff = datetime.utcnow() - timedelta(seconds=settings.arranger_presign_expiry_seconds)
    stale = (
        db.query(Bundle)
        .join(Project, Bundle.project_id == Project.id)
        .filter(Project.user_id == user.id, Bundle.state == "uploading",
                Bundle.bytes_reserved > 0, Bundle.created_at < cutoff)
        .all()
    )
    released = 0
    for bundle in stale:
        if keep is not None and bundle.id == keep:
            continue
        quota.release_storage_bytes(db, user.id, bundle.bytes_reserved)
        released += bundle.bytes_reserved
        logger.info("arranger.reservation_released user=%s bundle=%s bytes=%d", user.id, bundle.id,
                    bundle.bytes_reserved)
        bundle.bytes_reserved = 0
    return released


def _fit_reservation(
    db: Session, user: User, bundle: Bundle, files: List[Dict[str, Any]], verified: set
) -> None:
    """Fit the bundle's reservation to every blob the plan will (re-)upload:
    top it up (429 when quota is out), or give the excess back once earlier
    uploads were adopted."""
    needed = 0
    seen: set = set()
    for f in files:
        sha = f["sha256"]
        if sha in verified or sha in seen:
            continue
        seen.add(sha)
        needed += int(f["size_bytes"])
    if needed < bundle.bytes_reserved:
        quota.release_storage_bytes(db, user.id, bundle.bytes_reserved - needed)
        bundle.bytes_reserved = needed
        return
    if needed == bundle.bytes_reserved:
        return
    ok, tier_or_error = quota.reserve_storage_bytes(db, user, needed - bundle.bytes_reserved)
    if not ok:
        raise HTTPException(status_code=429, detail=tier_or_error)
    bundle.bytes_reserved = needed


def _upload_plan(
    db: Session,
    storage: TigrisStorage,
    user: User,
    project: Project,
    bundle: Bundle,
    files: List[Dict[str, Any]],
    verified: set,
) -> Dict[str, Any]:
    """Presigned PUTs for every file not verified present in storage."""
    upload = []
    skipped = []
    seen: set = set()
    for f in files:
        sha = f["sha256"]
        if sha in seen:
            continue  # same content under two logical paths — one upload suffices
        seen.add(sha)
        if sha in verified:
            skipped.append(sha)
            continue
        upload.append(
            {
                "sha256": sha,
                "size_bytes": f["size_bytes"],
                "url": storage.presign_put(
                    blob_key(str(user.id), str(project.id), sha),
                    f["size_bytes"],
                    settings.arranger_presign_expiry_seconds,
                ),
            }
        )
    return {
        "bundle_id": str(bundle.id),
        "project_id": str(project.id),
        "state": bundle.state,
        "bundle_hash": bundle.bundle_hash,
        "upload": upload,
        "skipped": skipped,
        "expires_in_seconds": settings.arranger_presign_expiry_seconds,
    }


def begin_push(
    db: Session,
    storage: TigrisStorage,
    user: User,
    document_id: str,
    title: str,
    manifest: Dict[str, Any],
) -> Dict[str, Any]:
    try:
        contract.validate_manifest(manifest)
    except contract.ManifestError as e:
        raise HTTPException(status_code=422, detail={"error": "invalid_manifest",
                                                     "message": str(e)})

    bundle_hash = contract.sha256_of(manifest)
    files = contract.manifest_files(manifest)
    bytes_total = contract.manifest_total_bytes(manifest)

    tier = quota.get_subscription_tier(db, user.plan)
    if bytes_total > tier.arranger_max_bundle_bytes:
        raise HTTPException(
            status_code=413,
            detail={
                "error": "arranger_bundle_too_large",
                "message": (
                    f"This push declares {bytes_total} bytes; your "
                    f"{tier.display_name} plan allows {tier.arranger_max_bundle_bytes} "
                    "bytes per push."
                ),
                "bytes_total": bytes_total,
                "bytes_limit": tier.arranger_max_bundle_bytes,
            },
        )

    project = get_or_create_project(db, user, document_id, title)

    # Idempotent replay: same manifest → same bundle row — locked, so two
    # begins resuming one bundle (a retried background upload) take turns.
    bundle = (
        db.query(Bundle)
        .filter(Bundle.project_id == project.id, Bundle.bundle_hash == bundle_hash)
        .with_for_update().populate_existing()
        .first()
    )

    # Every path below verifies the skip candidates against STORAGE, not just
    # the ledger — dead ledger rows are pruned so their blobs re-upload.
    verified = _storage_verified_blobs(db, storage, user, project, files)
    verified |= _adopt_uploaded_blobs(db, storage, user, project, files, verified)
    _release_stale_reservations(db, user, keep=bundle.id if bundle else None)
    if bundle:
        if bundle.state == "sealed":
            if all(f["sha256"] in verified for f in files):
                db.commit()  # persist any (unrelated) ledger pruning
                return {
                    "bundle_id": str(bundle.id),
                    "project_id": str(project.id),
                    "state": "sealed",
                    "bundle_hash": bundle_hash,
                    "upload": [],
                    "skipped": [f["sha256"] for f in files],
                    "expires_in_seconds": 0,
                }
            # A sealed bundle whose blobs died in storage is NOT sealed in any
            # honest sense — reopen it so the client re-uploads and re-seals.
            # Existing drafts keep their rows; only bundle state flips.
            logger.warning(
                "arranger.sealed_bundle_reopened user=%s bundle=%s missing=%d",
                user.id, bundle.id,
                sum(1 for f in files if f["sha256"] not in verified),
            )
            bundle.state = "uploading"
            bundle.sealed_at = None
        # Resume an in-flight push (or the reopened bundle above): fresh plan,
        # reservation fitted to what is still missing.
        _fit_reservation(db, user, bundle, files, verified)
        db.commit()
        return _upload_plan(db, storage, user, project, bundle, files, verified)

    # New push: reserve storage for the bytes we don't already hold.
    dedup_seen: set = set()
    missing_bytes = 0
    for f in files:
        if f["sha256"] in verified or f["sha256"] in dedup_seen:
            continue
        dedup_seen.add(f["sha256"])
        missing_bytes += int(f["size_bytes"])

    ok, tier_or_error = quota.reserve_storage_bytes(db, user, missing_bytes)
    if not ok:
        raise HTTPException(status_code=429, detail=tier_or_error)

    bundle = Bundle(
        project_id=project.id,
        bundle_hash=bundle_hash,
        manifest=manifest,
        state="uploading",
        bytes_total=bytes_total,
        bytes_reserved=missing_bytes,
        file_count=len(files),
        sample_rate=int(manifest["project"]["canonical_sample_rate"]),
        manifest_version=str(manifest["manifest_version"]),
    )
    db.add(bundle)
    db.flush()
    for f in files:
        db.add(
            BundleFile(
                bundle_id=bundle.id,
                logical_path=f["logical_path"],
                sha256=f["sha256"],
                kind=f["kind"],
                size_bytes=int(f["size_bytes"]),
            )
        )
    db.commit()
    logger.info(
        "arranger.begin_push user=%s project=%s bundle=%s files=%d missing_bytes=%d",
        user.id, project.id, bundle.id, len(files), missing_bytes,
    )
    return _upload_plan(db, storage, user, project, bundle, files, verified)


def finalize_push(
    db: Session, storage: TigrisStorage, user: User, bundle_id: UUID
) -> Dict[str, Any]:
    bundle = (
        db.query(Bundle)
        .join(Project, Bundle.project_id == Project.id)
        .filter(Bundle.id == bundle_id, Project.user_id == user.id)
        .first()
    )
    if not bundle:
        raise HTTPException(status_code=404, detail={"error": "bundle_not_found"})
    if bundle.state == "sealed":
        return {"bundle_id": str(bundle.id), "state": "sealed"}
    if bundle.state in ("expired", "failed"):
        raise HTTPException(
            status_code=409,
            detail={"error": "bundle_not_finalizable", "state": bundle.state},
        )

    project = db.get(Project, bundle.project_id)
    bundle_files = (
        db.query(BundleFile).filter(BundleFile.bundle_id == bundle.id).all()
    )
    ledger = {
        b.sha256
        for b in db.query(Blob).filter(
            Blob.user_id == user.id, Blob.project_id == project.id
        )
    }

    missing: List[Dict[str, Any]] = []
    new_blob_bytes = 0
    verified: set = set()
    for bf in bundle_files:
        if bf.sha256 in ledger or bf.sha256 in verified:
            continue
        size = storage.head_size(blob_key(str(user.id), str(project.id), bf.sha256))
        if size is None:
            missing.append({"sha256": bf.sha256, "reason": "not_uploaded"})
        elif size != bf.size_bytes:
            missing.append(
                {"sha256": bf.sha256, "reason": "size_mismatch",
                 "expected": bf.size_bytes, "actual": size}
            )
        else:
            verified.add(bf.sha256)
            new_blob_bytes += bf.size_bytes

    if missing:
        raise HTTPException(
            status_code=409,
            detail={"error": "bundle_incomplete", "missing": missing},
        )

    if new_blob_bytes > bundle.bytes_reserved:
        # D-089: a bundle whose reservation a later begin released — reserve
        # the shortfall before sealing, never commit unreserved bytes.
        ok, tier_or_error = quota.reserve_storage_bytes(db, user, new_blob_bytes - bundle.bytes_reserved)
        if not ok:
            raise HTTPException(status_code=429, detail=tier_or_error)
        bundle = db.get(Bundle, bundle.id)
        bundle.bytes_reserved = new_blob_bytes

    for sha in verified:
        size = next(bf.size_bytes for bf in bundle_files if bf.sha256 == sha)
        db.add(Blob(user_id=user.id, project_id=project.id, sha256=sha, size_bytes=size))

    quota.commit_storage_bytes(db, user.id, new_blob_bytes, bundle.bytes_reserved)
    bundle.bytes_reserved = 0
    bundle.state = "sealed"
    bundle.sealed_at = datetime.utcnow()
    db.commit()
    logger.info(
        "arranger.finalize_push user=%s bundle=%s new_blob_bytes=%d",
        user.id, bundle.id, new_blob_bytes,
    )
    # Fired here, at the actual state transition, so idempotent re-seal
    # replays (line above) never double-count a push.
    arranger_analytics.track(
        user.clerk_user_id,
        "arranger_push_sealed",
        {
            "blobs": len(bundle_files),
            "new_blobs": len(verified),
            "new_mb": round(new_blob_bytes / 1_000_000, 1),
        },
    )
    # S-198: compressed web copies of the bundle's WAVs (inert unless on).
    stem_sidecars.enqueue(db, user.id, project.id, stem_sidecars.wav_shas(bundle.manifest))
    return {"bundle_id": str(bundle.id), "state": "sealed"}
