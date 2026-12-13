"""
Project purge: DB rows + object-store prefix + quota release, in a safe order
(objects first — if the prefix delete fails, no DB state has changed yet).

Child rows are deleted explicitly (not via DB cascade) so behavior is
identical on Postgres and the SQLite test database, which does not enforce
FK cascades by default. Postgres cascades would cover this anyway; the
explicit deletes make the path engine-independent.
"""
import logging
from typing import Any, Dict

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.models.arranger import (
    Arrangement,
    Blob,
    Bundle,
    BundleFile,
    Draft,
    FeedbackEvent,
    Project,
    ProjectSnapshot,
    RenderJob,
)
from app.services.arranger import quota
from app.services.arranger.storage import TigrisStorage, project_prefix

logger = logging.getLogger(__name__)


def purge_project(db: Session, storage: TigrisStorage, project: Project) -> Dict[str, Any]:
    """Delete a project's objects, rows, and storage accounting. Commits."""
    freed_bytes = (
        db.query(func.coalesce(func.sum(Blob.size_bytes), 0))
        .filter(Blob.project_id == project.id)
        .scalar()
        or 0
    )
    reserved_bytes = (
        db.query(func.coalesce(func.sum(Bundle.bytes_reserved), 0))
        .filter(Bundle.project_id == project.id)
        .scalar()
        or 0
    )

    # Objects first — a failure here leaves the DB untouched and the delete
    # retryable.
    objects_deleted = storage.delete_prefix(
        project_prefix(str(project.user_id), str(project.id))
    )

    draft_ids = (
        select(Draft.id)
        .join(Arrangement, Draft.arrangement_id == Arrangement.id)
        .where(Arrangement.project_id == project.id)
    )
    bundle_ids = select(Bundle.id).where(Bundle.project_id == project.id)

    db.query(FeedbackEvent).filter(FeedbackEvent.draft_id.in_(draft_ids)).delete(
        synchronize_session=False
    )
    db.query(RenderJob).filter(RenderJob.draft_id.in_(draft_ids)).delete(
        synchronize_session=False
    )
    db.query(Draft).filter(Draft.id.in_(draft_ids)).delete(synchronize_session=False)
    db.query(Arrangement).filter(Arrangement.project_id == project.id).delete(
        synchronize_session=False
    )
    db.query(BundleFile).filter(BundleFile.bundle_id.in_(bundle_ids)).delete(
        synchronize_session=False
    )
    db.query(Bundle).filter(Bundle.project_id == project.id).delete(
        synchronize_session=False
    )
    db.query(Blob).filter(Blob.project_id == project.id).delete(
        synchronize_session=False
    )
    db.query(ProjectSnapshot).filter(ProjectSnapshot.project_id == project.id).delete(
        synchronize_session=False
    )

    quota.release_used_bytes(db, project.user_id, int(freed_bytes))
    if reserved_bytes:
        quota.release_storage_bytes(db, project.user_id, int(reserved_bytes))

    project_id = str(project.id)
    db.delete(project)
    db.commit()

    logger.info(
        "arranger.purge_project project=%s freed_bytes=%s objects=%d",
        project_id, freed_bytes, objects_deleted,
    )
    return {
        "deleted": True,
        "project_id": project_id,
        "freed_bytes": int(freed_bytes),
        "objects_deleted": objects_deleted,
    }
