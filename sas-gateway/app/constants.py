"""
Application constants - Single source of truth for token limits.
Modify these values to update tier limits across the entire application.
"""
import os

# Token Limits (in tokens)
# These values are used both for database seeding and runtime validation
TOKEN_LIMITS = {
    "free": {
        "daily": 100_000,
        "monthly": 3_000_000,  # 100k * 30 days
        "display_name": "Free",
    },
    "paid": {
        "daily": 150_000,
        "monthly": 4_500_000,  # 150k * 30 days
        "display_name": "Paid",
    },
}

# Default tier for new users
DEFAULT_TIER = "free"

# Model ids live ONLY in app/llm_models.py (single registry, guarded by
# tests/test_llm_models.py). The proxy forwards whatever id the app sends.

# Available LLM providers
LLM_PROVIDERS = ["gemini"]

# Super admin emails - users with unlimited access (no rate limits).
# Configured via the SUPER_ADMIN_EMAILS env var (comma-separated). Empty = no super admins.
SUPER_ADMIN_EMAILS = [
    e.strip() for e in os.getenv("SUPER_ADMIN_EMAILS", "").split(",") if e.strip()
]
