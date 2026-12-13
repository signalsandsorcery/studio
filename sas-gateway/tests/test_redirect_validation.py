"""
Unit tests for sanitize_redirect_url — the open-redirect guard on the OAuth
bridge. The redirect_url round-trips through a client-controlled cookie, so
anything that isn't a loopback /callback URL must collapse to the default.
"""
import pytest

from app.services.redirect_validation import DEFAULT_REDIRECT_URL, sanitize_redirect_url


@pytest.mark.parametrize(
    "url",
    [
        "http://127.0.0.1:43110/callback",
        "http://localhost:43110/callback",
        "http://127.0.0.1:51234/callback",
        "http://localhost:1/callback",
    ],
)
def test_loopback_callbacks_pass_through(url):
    assert sanitize_redirect_url(url) == url


@pytest.mark.parametrize(
    "url",
    [
        None,
        "",
        "https://evil.example/steal",
        "http://evil.example/callback",
        "https://127.0.0.1:43110/callback",          # wrong scheme
        "http://127.0.0.1:43110/callback/extra",     # path suffix
        "http://127.0.0.1:43110/callback?x=1",       # query string
        "http://127.0.0.1:43110/callback#frag",      # fragment
        "http://127.0.0.1.evil.com:43110/callback",  # host-suffix trick
        "http://user@127.0.0.1:43110/callback",      # userinfo trick
        "http://127.0.0.1/callback",                 # missing port
        "http://[::1]:43110/callback",               # IPv6 not in allowlist
        "javascript:alert(1)",
        "http://localhost:43110/callbackevil",
    ],
)
def test_everything_else_collapses_to_default(url):
    assert sanitize_redirect_url(url) == DEFAULT_REDIRECT_URL
