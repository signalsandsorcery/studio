"""
Auth callback handler for OAuth PKCE flow.
"""
import asyncio
import logging

from fastapi import APIRouter, Depends, Request
from fastapi.responses import RedirectResponse
from slowapi import Limiter
from slowapi.util import get_remote_address
from sqlalchemy.orm import Session

from app.db import get_db
from app.services import ga4_client, signup_event_service
from app.services.redirect_validation import sanitize_redirect_url
from app.services.signup_event_service import EventType

logger = logging.getLogger(__name__)
router = APIRouter()
limiter = Limiter(key_func=get_remote_address)


@router.get("/auth/callback")
@limiter.limit("20/minute")  # Rate limit: 20 callback requests per minute per IP
async def auth_callback(
    request: Request,
    code: str = None,
    error: str = None,
    state: str = None,
    funnel_id: str = None,
    db: Session = Depends(get_db),
):
    """
    Handle OAuth callback from Clerk.
    Receives authorization code and passes it to Electron app.

    Rate limited to 20 requests/minute per IP to prevent bot abuse.

    Phase B4: each branch records a SignupEvent and fires a GA4 event so we
    can build a funnel of "callbacks attempted -> callbacks succeeded -> users
    created" without joining log files. The optional `funnel_id` query param
    is forwarded by the Electron app and gives us cross-surface correlation
    when present.
    """
    # /auth/electron already sanitizes the cookie value, but the cookie itself
    # is client-controlled — re-validate here so a forged cookie can't turn
    # this redirect into an open redirect carrying the OAuth code.
    redirect_url = sanitize_redirect_url(request.cookies.get("sas_redirect_url"))
    # funnel_id is lost during the Clerk OAuth redirect (Clerk doesn't forward
    # unknown query params). Recover it from the cookie set by /auth/electron.
    if not funnel_id:
        funnel_id = request.cookies.get("sas_funnel_id")
    ga_client_id = ga4_client.anon_client_id(funnel_id)

    # --- Branch 1: OAuth provider returned an explicit error -----------------
    if error:
        await asyncio.to_thread(
            signup_event_service.record_event,
            db,
            EventType.AUTH_CALLBACK_ERROR,
            funnel_id=funnel_id,
            error_code=error,
            request=request,
        )
        ga4_client.fire_and_forget(
            ga_client_id,
            EventType.AUTH_CALLBACK_ERROR,
            {"error_code": error, "funnel_id": funnel_id or ""},
        )
        return RedirectResponse(url=f"{redirect_url}?error={error}")

    # --- Branch 2: OAuth provider returned no code (malformed callback) ------
    if not code:
        await asyncio.to_thread(
            signup_event_service.record_event,
            db,
            EventType.AUTH_CALLBACK_ERROR,
            funnel_id=funnel_id,
            error_code="no_code",
            request=request,
        )
        ga4_client.fire_and_forget(
            ga_client_id,
            EventType.AUTH_CALLBACK_ERROR,
            {"error_code": "no_code", "funnel_id": funnel_id or ""},
        )
        return RedirectResponse(url=f"{redirect_url}?error=no_code")

    # --- Branch 3: success — forward code (and funnel_id) to Electron --------
    await asyncio.to_thread(
        signup_event_service.record_event,
        db,
        EventType.AUTH_CALLBACK_RECEIVED,
        funnel_id=funnel_id,
        request=request,
    )
    ga4_client.fire_and_forget(
        ga_client_id,
        EventType.AUTH_CALLBACK_RECEIVED,
        {"funnel_id": funnel_id or ""},
    )

    callback_url = f"{redirect_url}?code={code}"
    if state:
        callback_url += f"&state={state}"
    if funnel_id:
        callback_url += f"&funnel_id={funnel_id}"
    return RedirectResponse(url=callback_url)
