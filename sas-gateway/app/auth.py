"""
JWT authentication using Clerk's JWKS endpoint.
"""
import asyncio
import logging
from typing import Optional
from fastapi import Depends, HTTPException, status
from fastapi.security import HTTPBearer, HTTPAuthorizationCredentials
from jose import jwt, JWTError, jwk
from jose.utils import base64url_decode
import httpx

from app.config import settings


logger = logging.getLogger(__name__)

# Security scheme for Bearer token
security = HTTPBearer()

# JWKS cache: contents + expiry timestamp + lock to serialize fetches.
# A Clerk key rotation must be picked up without restarting the process, so we
# expire the cache periodically AND force a refresh if a token references a
# kid we haven't seen before (see _KidNotFoundError below).
_JWKS_TTL_SECONDS = 3600  # 1 hour
_jwks_cache: Optional[dict] = None
_jwks_cache_expires_at: float = 0.0
_jwks_lock = asyncio.Lock()


class _KidNotFoundError(Exception):
    """Raised when a token's kid is not present in the current JWKS cache.

    Caught by verify_clerk_token to trigger a single forced JWKS refresh
    and a retry — recovers automatically from a Clerk key rotation.
    """


async def get_jwks(force_refresh: bool = False) -> dict:
    """
    Fetch JWKS from Clerk's endpoint, with TTL-based caching and a lock.

    Args:
        force_refresh: If True, bypass the cache and fetch fresh JWKS.
            Used to recover from a Clerk key rotation when a token's kid
            is not present in the current cache.
    """
    global _jwks_cache, _jwks_cache_expires_at

    loop = asyncio.get_running_loop()
    if not force_refresh and _jwks_cache is not None and loop.time() < _jwks_cache_expires_at:
        return _jwks_cache

    async with _jwks_lock:
        # Re-check inside the lock — another coroutine may have refreshed
        # while we were waiting.
        if not force_refresh and _jwks_cache is not None and loop.time() < _jwks_cache_expires_at:
            return _jwks_cache

        async with httpx.AsyncClient(timeout=10.0) as client:
            response = await client.get(settings.clerk_jwks_url)
            response.raise_for_status()
            _jwks_cache = response.json()
            _jwks_cache_expires_at = loop.time() + _JWKS_TTL_SECONDS
            return _jwks_cache


def get_signing_key(token: str, jwks: dict) -> str:
    """
    Get the signing key from JWKS based on the token's kid header.

    Raises:
        HTTPException: If the token header is malformed or missing kid.
        _KidNotFoundError: If the kid is not present in the supplied JWKS.
            verify_clerk_token catches this and triggers a forced refresh.
    """
    try:
        # Get the unverified header to extract 'kid'
        unverified_header = jwt.get_unverified_header(token)
        kid = unverified_header.get("kid")

        if not kid:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Token missing 'kid' in header"
            )

        # Find the key in JWKS
        for key in jwks.get("keys", []):
            if key.get("kid") == kid:
                # Convert JWK to PEM format
                return jwk.construct(key).to_pem().decode("utf-8")

        raise _KidNotFoundError(kid)
    except JWTError as e:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail=f"Invalid token header: {str(e)}"
        )


async def verify_clerk_token(token: str) -> dict:
    """
    Verify a JWT token issued by Clerk.

    Returns:
        dict: The decoded token payload containing user claims

    Raises:
        HTTPException: If token is invalid or expired
    """
    # RSA verification + key construction is sync CPU work; offload it
    # so it doesn't block the event loop on every authenticated request.
    def _decode_in_thread(jwks_arg: dict) -> dict:
        signing_key = get_signing_key(token, jwks_arg)
        payload = jwt.decode(
            token,
            signing_key,
            algorithms=["RS256"],
            audience=settings.clerk_audience,
            issuer=settings.clerk_issuer,
            options={'verify_at_hash': False}  # Skip at_hash validation (we don't have access_token)
        )
        # python-jose skips audience validation entirely when the token carries
        # no aud claim at all, so a plain Clerk session token (which has none)
        # would otherwise pass. Every legitimate caller sends aud: the desktop
        # app's OIDC id_token and the web SPA's JWT-template token both carry
        # the OAuth client id.
        if "aud" not in payload:
            raise jwt.JWTClaimsError("Missing audience claim")
        return payload

    try:
        # Log token prefix for debugging (never log full token!)
        logger.debug("Verifying JWT", extra={"event_type": "jwt_verify_start"})

        # Fetch JWKS
        jwks = await get_jwks()
        logger.debug("JWKS fetched: %d keys", len(jwks.get("keys", [])))

        try:
            payload = await asyncio.to_thread(_decode_in_thread, jwks)
        except _KidNotFoundError as exc:
            # Possible Clerk key rotation: refresh the JWKS once and retry.
            logger.info(
                "JWKS kid miss (%s), forcing refresh", exc,
                extra={"event_type": "jwks_kid_miss_refresh"},
            )
            jwks = await get_jwks(force_refresh=True)
            try:
                payload = await asyncio.to_thread(_decode_in_thread, jwks)
            except _KidNotFoundError:
                raise HTTPException(
                    status_code=status.HTTP_401_UNAUTHORIZED,
                    detail="Unable to find appropriate key in JWKS"
                )

        logger.info(
            "JWT verified",
            extra={"event_type": "jwt_verify_success", "user_id": payload.get("sub")},
        )
        return payload

    except jwt.ExpiredSignatureError as e:
        logger.warning("JWT expired: %s", e, extra={"event_type": "jwt_expired"})
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Token has expired"
        )
    except jwt.JWTClaimsError as e:
        logger.warning(
            "JWT claims error: %s (expected aud=%s iss=%s)",
            e, settings.clerk_audience, settings.clerk_issuer,
            extra={"event_type": "jwt_claims_error"},
        )
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail=f"Invalid token claims: {str(e)}"
        )
    except JWTError as e:
        logger.warning(
            "JWT error %s: %s", type(e).__name__, e,
            extra={"event_type": "jwt_error"},
        )
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail=f"Invalid token: {str(e)}"
        )
    except HTTPException:
        raise  # Preserve original status code (e.g., 401 from get_signing_key)
    except Exception as e:
        logger.exception(
            "JWT verification unexpected error %s", type(e).__name__,
            extra={"event_type": "jwt_unexpected_error"},
        )
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Token verification failed: {str(e)}"
        )


async def get_current_user_claims(
    credentials: HTTPAuthorizationCredentials = Depends(security)
) -> dict:
    """
    FastAPI dependency to extract and verify JWT token from request.

    Usage:
        @app.get("/protected")
        async def protected_route(claims: dict = Depends(get_current_user_claims)):
            user_id = claims["sub"]
            email = claims.get("email")
            ...

    Returns:
        dict: Decoded JWT payload with user claims
    """
    token = credentials.credentials
    claims = await verify_clerk_token(token)
    return claims
