"""
Health check endpoint for monitoring and auto-restart.
"""
from fastapi import APIRouter, Request
from pydantic import BaseModel
from slowapi import Limiter
from slowapi.util import get_remote_address

router = APIRouter()
limiter = Limiter(key_func=get_remote_address)


class HealthResponse(BaseModel):
    """Health check response."""
    status: str
    service: str


@router.get("/health")
@limiter.limit("60/minute")  # Rate limit: 60 health checks per minute per IP
async def health_check(request: Request) -> HealthResponse:
    """
    Health check endpoint for monitoring.
    Returns 200 OK if service is healthy.

    Used by:
    - Fly.io health checks for auto-restart
    - Monitoring systems
    - Load balancers

    Rate limited to 60 requests/minute per IP to prevent abuse.
    """
    return HealthResponse(status="ok", service="sas-gateway")
