"""
Structured JSON logging for sas-gateway.

Replaces ad-hoc print() statements with stdlib `logging` configured to emit
one JSON object per line on stdout. Fly.io captures stdout, so this gives us
queryable structured logs without any new dependencies.

Each record carries the request ID set by the request_id middleware, which
makes it possible to trace a single request through auth verification, the
upsert in /v1/me, and any downstream LLM proxy call.
"""
from __future__ import annotations

import json
import logging
import sys
from contextvars import ContextVar
from typing import Optional

# Set by app.middleware.request_id.RequestIdMiddleware on every incoming request.
# Reads/writes are O(1) and async-safe under FastAPI's worker model.
request_id_ctx: ContextVar[Optional[str]] = ContextVar("request_id", default=None)


class JsonFormatter(logging.Formatter):
    """Format each LogRecord as a single JSON line."""

    def format(self, record: logging.LogRecord) -> str:
        payload: dict = {
            "ts": self.formatTime(record, datefmt="%Y-%m-%dT%H:%M:%S"),
            "level": record.levelname,
            "logger": record.name,
            "msg": record.getMessage(),
        }
        request_id = request_id_ctx.get()
        if request_id:
            payload["request_id"] = request_id

        # Anything passed via `logger.info("msg", extra={"foo": "bar"})` is
        # attached as an attribute on the record. We surface a known set of
        # extras so structured fields stay queryable.
        for key in ("event_type", "user_id", "funnel_id", "error_code", "duration_ms"):
            if hasattr(record, key):
                payload[key] = getattr(record, key)

        if record.exc_info:
            payload["exc_info"] = self.formatException(record.exc_info)

        return json.dumps(payload, default=str)


def configure_logging(level: str = "INFO") -> None:
    """
    Idempotent root logger configuration.

    Safe to call multiple times — replaces handlers each call so reload-friendly
    workflows (uvicorn --reload, pytest) don't accumulate duplicate handlers.
    """
    root = logging.getLogger()
    root.setLevel(level)

    # Drop any existing handlers (uvicorn installs its own; we want JSON only).
    for handler in list(root.handlers):
        root.removeHandler(handler)

    handler = logging.StreamHandler(sys.stdout)
    handler.setFormatter(JsonFormatter())
    root.addHandler(handler)

    # Silence the noisier libraries unless we explicitly opt in.
    for noisy in ("httpx", "httpcore", "urllib3"):
        logging.getLogger(noisy).setLevel("WARNING")
