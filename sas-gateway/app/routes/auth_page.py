"""
Authentication bridge page for Electron app.
Serves a simple HTML page that uses Clerk.js for authentication.
"""
import asyncio

from fastapi import APIRouter, Depends, Request
from fastapi.responses import HTMLResponse
from slowapi import Limiter
from slowapi.util import get_remote_address
from sqlalchemy.orm import Session

from app.db import get_db
from app.services import ga4_client, signup_event_service
from app.services.redirect_validation import sanitize_redirect_url
from app.services.signup_event_service import EventType

router = APIRouter()
limiter = Limiter(key_func=get_remote_address)

# This will be served at /auth/electron
AUTH_PAGE_HTML = """
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Sign in to Signals & Sorcery</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      background: #22272e;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
    }
    .container {
      max-width: 440px;
      width: 100%;
    }
    #clerk-mount {
      min-height: 200px;
    }
    .status {
      text-align: center;
      color: #aaa;
      padding: 60px 0;
    }
    .status.error { color: #f85149; }
    .spinner {
      border: 3px solid #444;
      border-top: 3px solid #4a9eff;
      border-radius: 50%;
      width: 40px;
      height: 40px;
      animation: spin 1s linear infinite;
      margin: 0 auto 16px;
    }
    @keyframes spin {
      0% { transform: rotate(0deg); }
      100% { transform: rotate(360deg); }
    }
  </style>
</head>
<body>
  <div class="container">
    <div id="clerk-mount">
      <div class="status">
        <div class="spinner"></div>
        Loading sign in...
      </div>
    </div>
  </div>

  <script>
    (function() {
      console.log('[Auth] ===== Auth bridge page loaded =====');

      // Get PKCE parameters from query string (passed from Electron)
      var params = new URLSearchParams(window.location.search);
      var codeChallenge = params.get('code_challenge');
      var state = params.get('state');

      if (!codeChallenge || !state) {
        document.getElementById('clerk-mount').innerHTML =
          '<div class="status error">Error: Missing authentication parameters</div>';
        return;
      }

      // Build the callback URL (our backend endpoint)
      var redirectUri = window.location.origin + '/auth/callback';
      console.log('[Auth] Redirect URI:', redirectUri);

      // Build Clerk's OAuth authorize URL
      // Clerk will show its own sign-in page with all enabled methods
      // (Google, Email OTP, etc.) when multiple are configured
      var authorizeParams = new URLSearchParams({
        client_id: '5fNSGqj1EA90v2uY',
        redirect_uri: redirectUri,
        response_type: 'code',
        // offline_access → Clerk issues a refresh_token so the desktop app can
        // silently refresh the short-lived id_token (requires refresh tokens
        // enabled for this OAuth client in the Clerk dashboard).
        scope: 'openid profile email offline_access',
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        state: state
      });

      var oauthUrl = 'https://clerk.signalsandsorceryapi.com/oauth/authorize?' + authorizeParams.toString();
      console.log('[Auth] Redirecting to Clerk OAuth...');

      // Redirect to Clerk's OAuth endpoint
      window.location.href = oauthUrl;
    })();
  </script>
</body>
</html>
"""


@router.get("/auth/electron", response_class=HTMLResponse)
@limiter.limit("10/minute")  # Rate limit: 10 auth page requests per minute per IP
async def electron_auth_page(
    request: Request,
    redirect_url: str = "http://127.0.0.1:43110/callback",
    funnel_id: str = "",
    db: Session = Depends(get_db),
):
    """
    Serve the authentication bridge page for Electron app.
    This page uses Clerk.js to handle authentication and redirects back to Electron.

    Rate limited to 10 requests/minute per IP to prevent bot abuse.
    """
    # Funnel stage between the app's "browser opened" and the gateway's
    # "callback received": proves the browser actually loaded the page, so
    # drop-offs here split into "browser never launched" vs "bailed on
    # Clerk's form".
    await asyncio.to_thread(
        signup_event_service.record_event,
        db,
        EventType.AUTH_PAGE_SERVED,
        funnel_id=funnel_id or None,
        request=request,
    )
    ga4_client.fire_and_forget(
        ga4_client.anon_client_id(funnel_id or None),
        EventType.AUTH_PAGE_SERVED,
        {"funnel_id": funnel_id or ""},
    )

    # Store redirect URL and funnel_id in cookies so the callback endpoint can
    # forward them back to the Electron app after the Clerk OAuth redirect.
    # Only loopback /callback URLs may round-trip — anything else is an open
    # redirect carrying the OAuth code and collapses to the fixed default.
    response = HTMLResponse(content=AUTH_PAGE_HTML)
    response.set_cookie(
        key="sas_redirect_url",
        value=sanitize_redirect_url(redirect_url),
        max_age=600,
        httponly=True,
    )
    if funnel_id:
        response.set_cookie(key="sas_funnel_id", value=funnel_id, max_age=600, httponly=True)
    return response
