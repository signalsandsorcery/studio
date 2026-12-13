"""
Request ID middleware.

Assigns a UUID to every incoming request, sets it in the logging ContextVar
so all log records emitted while handling the request carry the same ID, and
echoes it as `X-Request-ID` on the response so clients can correlate.
"""
from __future__ import annotations

from uuid import uuid4

from starlette.middleware.base import BaseHTTPMiddleware
from starlette.requests import Request
from starlette.responses import Response

from app.logging_config import request_id_ctx


class RequestIdMiddleware(BaseHTTPMiddleware):
    """Per-request UUID, propagated via ContextVar to the JSON log formatter."""

    async def dispatch(self, request: Request, call_next) -> Response:
        # Honor an upstream X-Request-ID if present (proxy chains, retries),
        # otherwise mint a fresh one.
        incoming = request.headers.get("X-Request-ID")
        request_id = incoming or str(uuid4())

        token = request_id_ctx.set(request_id)
        try:
            response = await call_next(request)
        finally:
            request_id_ctx.reset(token)

        response.headers["X-Request-ID"] = request_id
        return response
