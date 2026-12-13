"""
Tests for the JWKS cache hardening in app.auth.

The cache must:
1. Force-refresh exactly once when a token references a `kid` it hasn't seen,
   so a Clerk key rotation doesn't brick the gateway until restart.
2. Serve from cache while the entry is fresh and the kid IS known, so JWKS
   isn't refetched on every request.
"""
from unittest.mock import AsyncMock, patch

import pytest

from app import auth


@pytest.fixture(autouse=True)
def reset_jwks_cache():
    """Reset module-level JWKS cache between tests."""
    auth._jwks_cache = None
    auth._jwks_cache_expires_at = 0.0
    yield
    auth._jwks_cache = None
    auth._jwks_cache_expires_at = 0.0


def _jwks_with_kids(*kids):
    return {"keys": [{"kid": k, "kty": "RSA", "n": "x", "e": "AQAB"} for k in kids]}


class TestJwksRefreshOnKidMiss:
    @pytest.mark.asyncio
    @patch("app.auth.jwt.decode")
    @patch("app.auth.jwk.construct")
    @patch("app.auth.jwt.get_unverified_header")
    @patch("app.auth.get_jwks", new_callable=AsyncMock)
    async def test_unknown_kid_triggers_one_refresh_then_succeeds(
        self,
        mock_get_jwks,
        mock_unverified_header,
        mock_jwk_construct,
        mock_decode,
    ):
        """A token with a kid not in the cache should trigger force_refresh=True
        once, find the kid in the refreshed JWKS, and successfully decode."""
        mock_unverified_header.return_value = {"kid": "new-key-id"}

        # First call: cache only knows the old key. Second (force_refresh=True)
        # call: cache has been rotated and includes the new key.
        mock_get_jwks.side_effect = [
            _jwks_with_kids("old-key-id"),
            _jwks_with_kids("old-key-id", "new-key-id"),
        ]

        # jwk.construct().to_pem().decode() chain
        mock_jwk_construct.return_value.to_pem.return_value.decode.return_value = "PEM"
        mock_decode.return_value = {
            "sub": "user_123",
            "email": "u@example.com",
            "aud": "test-aud",
        }

        payload = await auth.verify_clerk_token("fake.jwt.token")

        assert payload == {
            "sub": "user_123",
            "email": "u@example.com",
            "aud": "test-aud",
        }
        # Exactly two get_jwks calls: cached, then force_refresh.
        assert mock_get_jwks.call_count == 2
        # Second call must be force_refresh=True.
        assert mock_get_jwks.call_args_list[1].kwargs.get("force_refresh") is True
        # jwt.decode runs once: only the retry succeeds.
        mock_decode.assert_called_once()

    @pytest.mark.asyncio
    @patch("app.auth.jwt.decode")
    @patch("app.auth.jwk.construct")
    @patch("app.auth.jwt.get_unverified_header")
    @patch("app.auth.get_jwks", new_callable=AsyncMock)
    async def test_unknown_kid_after_refresh_returns_401(
        self,
        mock_get_jwks,
        mock_unverified_header,
        mock_jwk_construct,
        mock_decode,
    ):
        """If the kid is still missing after the force-refresh, the request
        should fail with 401 — not loop forever or 500."""
        from fastapi import HTTPException

        mock_unverified_header.return_value = {"kid": "ghost-key-id"}
        mock_get_jwks.side_effect = [
            _jwks_with_kids("old-key-id"),
            _jwks_with_kids("old-key-id"),  # still no ghost-key-id
        ]
        mock_jwk_construct.return_value.to_pem.return_value.decode.return_value = "PEM"

        with pytest.raises(HTTPException) as exc_info:
            await auth.verify_clerk_token("fake.jwt.token")

        assert exc_info.value.status_code == 401
        # Force-refresh attempted exactly once.
        assert mock_get_jwks.call_count == 2
        # jwt.decode never called because we never found a key.
        mock_decode.assert_not_called()

    @pytest.mark.asyncio
    @patch("app.auth.jwt.decode")
    @patch("app.auth.jwk.construct")
    @patch("app.auth.jwt.get_unverified_header")
    @patch("app.auth.get_jwks", new_callable=AsyncMock)
    async def test_known_kid_does_not_force_refresh(
        self,
        mock_get_jwks,
        mock_unverified_header,
        mock_jwk_construct,
        mock_decode,
    ):
        """A token whose kid is in the cache should NOT trigger a force refresh."""
        mock_unverified_header.return_value = {"kid": "known-key-id"}
        mock_get_jwks.return_value = _jwks_with_kids("known-key-id")
        mock_jwk_construct.return_value.to_pem.return_value.decode.return_value = "PEM"
        mock_decode.return_value = {"sub": "user_456", "aud": "test-aud"}

        payload = await auth.verify_clerk_token("fake.jwt.token")

        assert payload == {"sub": "user_456", "aud": "test-aud"}
        # Exactly one call, no force_refresh.
        assert mock_get_jwks.call_count == 1
        kwargs = mock_get_jwks.call_args.kwargs
        assert kwargs.get("force_refresh") is None or kwargs.get("force_refresh") is False


class TestAudienceClaimRequired:
    """python-jose SKIPS audience validation when the token has no aud claim
    at all, so verify_clerk_token must reject aud-less tokens itself — a
    plain Clerk web session token (no aud) must not authenticate. Verified
    against prod 2026-08-05: without this check an aud-less session token
    sailed straight through to a 200."""

    @pytest.mark.asyncio
    @patch("app.auth.jwt.decode")
    @patch("app.auth.jwk.construct")
    @patch("app.auth.jwt.get_unverified_header")
    @patch("app.auth.get_jwks", new_callable=AsyncMock)
    async def test_token_without_aud_claim_is_rejected(
        self,
        mock_get_jwks,
        mock_unverified_header,
        mock_jwk_construct,
        mock_decode,
    ):
        from fastapi import HTTPException

        mock_unverified_header.return_value = {"kid": "known-key-id"}
        mock_get_jwks.return_value = _jwks_with_kids("known-key-id")
        mock_jwk_construct.return_value.to_pem.return_value.decode.return_value = "PEM"
        # jose "successfully" decodes a token with no aud claim — the module
        # must still refuse it.
        mock_decode.return_value = {"sub": "user_789", "sid": "sess_1"}

        with pytest.raises(HTTPException) as exc_info:
            await auth.verify_clerk_token("fake.jwt.token")

        assert exc_info.value.status_code == 401
        assert "audience" in exc_info.value.detail.lower()
