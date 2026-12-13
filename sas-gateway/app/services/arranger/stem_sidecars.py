"""S-198: enqueueing compressed STEM SIDECARS (the worker makes them; see
app/worker/sidecar.py). Inert unless ARRANGER_STEM_SIDECARS is on."""
import logging
from typing import Any, Dict, Iterable, List
from uuid import UUID

from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.config import settings
from app.models.arranger import StemSidecar

logger = logging.getLogger(__name__)


def wav_shas(manifest: Dict[str, Any]) -> List[str]:
    """The bundle's WAV blobs: stems, J14 cold/tail sidecars, assets — never MIDI."""
    return sorted({f["sha256"] for f in manifest.get("files") or []
                   if str(f.get("logical_path", "")).lower().endswith(".wav") and f.get("sha256")})


def enqueue(db: Session, user_id: UUID, project_id: UUID, shas: Iterable[str],
            fmt: str = None) -> int:
    """Queue one row per (project, sha, format) not yet known. Commits.
    Returns how many were queued."""
    if not settings.arranger_stem_sidecars:
        return 0
    fmt = fmt or settings.arranger_stem_sidecar_format
    wanted = set(shas)
    if not wanted:
        return 0
    known = {
        sha for (sha,) in db.query(StemSidecar.sha256).filter(
            StemSidecar.project_id == project_id, StemSidecar.format == fmt,
            StemSidecar.sha256.in_(wanted))
    }
    new = sorted(wanted - known)
    for sha in new:
        db.add(StemSidecar(user_id=user_id, project_id=project_id, sha256=sha, format=fmt, state="pending"))
    try:
        db.commit()
    except IntegrityError:  # a concurrent seal queued the same rows
        db.rollback()
        return 0
    if new:
        logger.info("arranger.sidecars_queued project=%s format=%s n=%d", project_id, fmt, len(new))
    return len(new)


def sidecar_rows(db: Session, project_id: UUID, shas: Iterable[str], fmt: str) -> Dict[str, StemSidecar]:
    rows = db.query(StemSidecar).filter(
        StemSidecar.project_id == project_id, StemSidecar.format == fmt,
        StemSidecar.sha256.in_(set(shas)))
    return {row.sha256: row for row in rows}
