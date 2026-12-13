from fastapi import FastAPI, Request, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from slowapi import Limiter, _rate_limit_exceeded_handler
from slowapi.util import get_remote_address
from slowapi.errors import RateLimitExceeded

from app.config import settings
from app.logging_config import configure_logging
from app.middleware.request_id import RequestIdMiddleware
from app.routes import health, me, auth_page, auth_callback, embed, gemini_proxy, lyria_proxy, admin, webhook_clerk, arranger, arranger_share, arranger_sync

# Configure structured JSON logging on stdout before anything else logs.
configure_logging(level="DEBUG" if settings.debug else "INFO")

app = FastAPI(
    title="SAS Gateway",
    description="FastAPI backend for auth, MIDI, audio generation, and database services",
    version="0.1.0"
)

# Request ID middleware must be added BEFORE other middleware so it wraps them
# (Starlette runs middleware in reverse order of addition).
app.add_middleware(RequestIdMiddleware)

# Configure rate limiting to prevent bot abuse
limiter = Limiter(key_func=get_remote_address)
app.state.limiter = limiter
app.add_exception_handler(RateLimitExceeded, _rate_limit_exceeded_handler)

# Configure CORS to allow only specific origins (Electron app)
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins,  # Use specific origins from config
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# Middleware to limit request body size (prevent DoS via large payloads)
@app.middleware("http")
async def limit_request_size(request: Request, call_next):
    """Limit request body size to 10MB to prevent memory exhaustion attacks."""
    max_size = 10 * 1024 * 1024  # 10MB
    if request.headers.get("content-length"):
        content_length = int(request.headers["content-length"])
        if content_length > max_size:
            raise HTTPException(
                status_code=413,
                detail=f"Request body too large. Maximum size: {max_size} bytes"
            )
    return await call_next(request)

# Include routers
app.include_router(health.router, tags=["health"])
app.include_router(me.router, tags=["auth"])
app.include_router(auth_page.router, tags=["auth"])
app.include_router(auth_callback.router, tags=["auth"])
app.include_router(embed.router, tags=["embed"])
app.include_router(gemini_proxy.router, tags=["gemini"])
app.include_router(lyria_proxy.router, tags=["lyria"])
app.include_router(admin.router, tags=["admin"])
app.include_router(webhook_clerk.router, tags=["webhooks"])
app.include_router(arranger.router, tags=["arranger"])
app.include_router(arranger_sync.router, tags=["arranger"])
app.include_router(arranger_share.router, tags=["arranger"])


# ---------------------------------------------------------------------------
# Gateway-hosted arranger SPA (blueprint Phase 2/3 embed surface). Served
# same-origin with /v1/arranger/* so the web app needs no CORS at all; the
# desktop app embeds this URL in the right-deck ArrangerPanel. Deep links
# (/arranger/p/<id>) fall back to index.html (client-side routing).
# ---------------------------------------------------------------------------
import os as _os

from fastapi.responses import FileResponse


@app.get("/arranger")
@app.get("/arranger/{spa_path:path}")
def arranger_webapp(spa_path: str = ""):
    root = settings.arranger_webapp_dir
    index = _os.path.join(root, "index.html")
    if not _os.path.isfile(index):
        raise HTTPException(status_code=404, detail="arranger web app not bundled")
    candidate = _os.path.normpath(_os.path.join(root, spa_path))
    if (
        spa_path
        and candidate.startswith(_os.path.abspath(root) + _os.sep)
        and _os.path.isfile(candidate)
    ):
        return FileResponse(candidate)
    return FileResponse(index)
