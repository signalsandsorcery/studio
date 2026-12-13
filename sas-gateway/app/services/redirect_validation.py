"""
Loopback redirect-URL validation for the Electron OAuth bridge.

The desktop app hands /auth/electron a redirect_url pointing at its loopback
callback server, and the value round-trips through a cookie to /auth/callback.
Cookies are attacker-influenced input — without validation this is an open
redirect that carries OAuth authorization codes to an arbitrary origin. The
only legitimate destination is the app's loopback callback server, so anything
else collapses to the fixed default.
"""
import re
from typing import Optional

# The Electron app's callback server binds 127.0.0.1:43110 (fixed port).
DEFAULT_REDIRECT_URL = "http://127.0.0.1:43110/callback"

# http (not https — this is loopback), 127.0.0.1 or localhost, any port,
# exactly the /callback path. No userinfo, no query, no fragment, no trailing
# slash — the app never sends anything else.
_LOOPBACK_CALLBACK_RE = re.compile(r"^http://(127\.0\.0\.1|localhost):\d{1,5}/callback$")


def sanitize_redirect_url(candidate: Optional[str]) -> str:
    """Return `candidate` if it is a loopback /callback URL, else the default."""
    if candidate and _LOOPBACK_CALLBACK_RE.fullmatch(candidate):
        return candidate
    return DEFAULT_REDIRECT_URL
