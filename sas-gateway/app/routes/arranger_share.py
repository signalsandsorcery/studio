"""
Opt-in public share links for desktop arrangements (S-075; J18 as amended by
sas-mgmt). The owner mints ONE link per desktop arrangement; anyone holding
it can play the lineage's HEAD mix — nothing else.

    GET    /v1/arranger/arrangements/{id}/share      owner: {"share": {token, created_at} | null}
    POST   /v1/arranger/arrangements/{id}/share      owner: 201, idempotent; ?rotate=true re-issues
    DELETE /v1/arranger/arrangements/{id}/share      owner: 204, the link 404s at once
    GET    /v1/arranger/share/{token}                PUBLIC: title, project title, the head's mix

The public route is the ONLY unauthenticated arranger route
(tests/test_arranger_share.py pins the allowlist). It is rate-limited per
client IP (Fly-Client-IP behind Fly's proxy), answers 404 share_not_found for
unknown or revoked tokens, and never lists or reveals ids.

Tokens: 256-bit from the CSPRNG. Looked up by SHA-256 (unique index), so a
DB read alone can neither enumerate nor replay links; kept for the owner
only as Fernet ciphertext under ARRANGER_SHARE_KEY (a Fly secret; comma-
separated keys rotate: the first encrypts, all decrypt).
"""
import hashlib
import logging
import re
import secrets
from datetime import datetime
from typing import Any, Dict, Optional
from uuid import UUID

from cryptography.fernet import Fernet, InvalidToken, MultiFernet
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from slowapi import Limiter
from slowapi.util import get_remote_address
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.auth import get_current_user_claims
from app.config import settings
from app.db import get_db
from app.models.arranger import Arrangement, ArrangementShare, Draft, Project
from app.routes.arranger import _get_user
from app.services.arranger import desktop_sync
from app.services.arranger.storage import get_storage

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/v1/arranger")

# secrets.token_urlsafe(32) → 43 characters; anything else is not a token.
_TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{32,128}$")
_NOT_FOUND = {"error": "share_not_found"}
_NO_STORE = {"Cache-Control": "no-store"}


def _client_ip(request: Request) -> str:
    """Fly's proxy puts the real client address in Fly-Client-IP (the socket
    peer is the proxy, which would pool every visitor into one bucket)."""
    return request.headers.get("fly-client-ip") or get_remote_address(request)


# key_style="endpoint": ONE budget per client IP across every token. slowapi's
# default ("url") keys by path, which would hand each guessed token a fresh
# budget and make the limit useless against enumeration.
share_limiter = Limiter(key_func=_client_ip, key_style="endpoint")


def _hash(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _fernet() -> Optional[MultiFernet]:
    raw = settings.arranger_share_key
    if not raw:
        return None
    try:
        keys = [Fernet(k.strip().encode()) for k in raw.split(",") if k.strip()]
    except ValueError:
        logger.error("arranger.share: ARRANGER_SHARE_KEY is not a valid Fernet key list")
        return None
    return MultiFernet(keys) if keys else None


def _owned_desktop_arrangement(db: Session, user, arrangement_id: UUID) -> Arrangement:
    arrangement = (
        db.query(Arrangement)
        .join(Project, Arrangement.project_id == Project.id)
        .filter(Arrangement.id == arrangement_id, Project.user_id == user.id)
        .first()
    )
    if arrangement is None:
        raise HTTPException(status_code=404, detail={"error": "arrangement_not_found"})
    if arrangement.origin != "desktop":
        raise HTTPException(status_code=409, detail={
            "error": "not_desktop_arrangement",
            "message": "Only desktop arrangements can be shared.",
        })
    return arrangement


def _active(db: Session, arrangement_id: UUID) -> Optional[ArrangementShare]:
    return (
        db.query(ArrangementShare)
        .filter(ArrangementShare.arrangement_id == arrangement_id,
                ArrangementShare.revoked_at.is_(None))
        .first()
    )


def _view(share: ArrangementShare, fernet: Optional[MultiFernet]) -> Dict[str, Any]:
    token: Optional[str] = None
    if fernet is not None:
        try:
            token = fernet.decrypt(share.token_ciphertext.encode()).decode()
        except InvalidToken:
            # The key it was sealed under is gone: the link still works for
            # whoever has it, but the owner must rotate to see a token again.
            logger.warning("arranger.share: token for share %s is unreadable under the current key", share.id)
    return {"token": token, "created_at": share.created_at.isoformat()}


# ---------------------------------------------------------------------------
# The owner's link
# ---------------------------------------------------------------------------

@router.get("/arrangements/{arrangement_id}/share")
def get_share_link(
    arrangement_id: UUID,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
):
    user = _get_user(db, claims)
    arrangement = _owned_desktop_arrangement(db, user, arrangement_id)
    share = _active(db, arrangement.id)
    return {"share": _view(share, _fernet()) if share else None}


@router.post("/arrangements/{arrangement_id}/share", status_code=201)
def mint_share_link(
    arrangement_id: UUID,
    rotate: bool = False,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
):
    """The arrangement's live link, minted on first call (idempotent).
    `?rotate=true` revokes the live one and issues a new token."""
    user = _get_user(db, claims)
    arrangement = _owned_desktop_arrangement(db, user, arrangement_id)
    fernet = _fernet()
    if fernet is None:
        raise HTTPException(status_code=503, detail={
            "error": "share_links_unconfigured",
            "message": "Share links are not configured on this server.",
        })
    live = _active(db, arrangement.id)
    if live is not None and not rotate:
        return {"share": _view(live, fernet)}
    if live is not None:
        live.revoked_at = datetime.utcnow()
        db.flush()  # the old one is dead before the new one exists (one live link)
    token = secrets.token_urlsafe(32)
    share = ArrangementShare(arrangement_id=arrangement.id, user_id=user.id, token_hash=_hash(token),
                             token_ciphertext=fernet.encrypt(token.encode()).decode())
    db.add(share)
    try:
        db.commit()
    except IntegrityError:
        db.rollback()  # a concurrent mint won: that link is the answer
        live = _active(db, arrangement.id)
        if live is None:
            raise
        return {"share": _view(live, fernet)}
    logger.info("arranger.share_minted arrangement=%s rotate=%s", arrangement.id, rotate)
    return {"share": {"token": token, "created_at": share.created_at.isoformat()}}


@router.delete("/arrangements/{arrangement_id}/share", status_code=204)
def revoke_share_link(
    arrangement_id: UUID,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
):
    user = _get_user(db, claims)
    arrangement = _owned_desktop_arrangement(db, user, arrangement_id)
    live = _active(db, arrangement.id)
    if live is not None:
        live.revoked_at = datetime.utcnow()
        db.commit()
        logger.info("arranger.share_revoked arrangement=%s", arrangement.id)
    return Response(status_code=204)


# ---------------------------------------------------------------------------
# The public route
# ---------------------------------------------------------------------------

@router.get("/share/{token}")
@share_limiter.limit(lambda: settings.arranger_share_rate_limit)
def play_shared_arrangement(
    token: str,
    request: Request,
    response: Response,
    db: Session = Depends(get_db),
):
    """NO authentication. What a player needs for the lineage's head at
    request time: titles, the playable mix (the desktop master, else the
    server preview), its peaks (preview only), duration and loudness."""
    if not _TOKEN_RE.match(token):
        raise HTTPException(status_code=404, detail=_NOT_FOUND, headers=_NO_STORE)
    share = (
        db.query(ArrangementShare)
        .filter(ArrangementShare.token_hash == _hash(token), ArrangementShare.revoked_at.is_(None))
        .first()
    )
    arrangement = db.get(Arrangement, share.arrangement_id) if share else None
    if arrangement is None:
        raise HTTPException(status_code=404, detail=_NOT_FOUND, headers=_NO_STORE)
    project = db.get(Project, arrangement.project_id)
    head = db.get(Draft, arrangement.head_draft_id) if arrangement.head_draft_id else None

    response.headers.update(_NO_STORE)
    body: Dict[str, Any] = {
        "title": arrangement.title or "Untitled arrangement",
        "project_title": project.title if project else None,
        "playback": None,
        "updated_at": head.created_at.isoformat() if head and head.created_at else None,
    }
    if head is None:
        return body
    expiry = settings.arranger_share_url_seconds
    # Resolved only now: an unknown token is a 404 even while storage is down.
    storage = get_storage() if (head.master_key or head.audio_key) else None
    if head.master_source == "desktop" and head.master_key:
        body["playback"] = "desktop_master"
        body["audio_url"] = storage.presign_get(head.master_key, expiry)
        report = head.master_report or {}
        loudness = {k: report[k] for k in ("lufs_i", "true_peak") if report.get(k) is not None}
        if loudness:
            body["master_report"] = loudness
    elif head.audio_key:
        body["playback"] = "server_preview"
        body["audio_url"] = storage.presign_get(head.audio_key, expiry)
        if head.peaks_key:
            body["peaks_url"] = storage.presign_get(head.peaks_key, expiry)
    if body["playback"] and head.duration_seconds is not None:
        body["duration_seconds"] = head.duration_seconds
    if (body["playback"] is None and settings.arranger_preview_mode == "on_demand"
            and settings.arranger_preview_enabled and head.origin == "desktop"):
        # S-198: opening the link asks for the head's preview — at most once
        # per head (request_preview acts only on a never-attempted head).
        # The page polls while it reads "queued" / "rendering".
        result = desktop_sync.request_preview(db, head.id, anonymous=True)
        body["preview_status"] = result.get("preview_status")
    return body
