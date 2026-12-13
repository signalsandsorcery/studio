"""
LLM MODEL REGISTRY — the ONLY place in sas-gateway that names a Google model.

Every gateway-chosen model (arranger matrix + verbal edits, Lyria clips) is
a role here; ``app/config.py`` takes its defaults from these constants so an
env override (``ARRANGER_LLM_MODEL=…``) still works. No other module may
carry a ``gemini-…`` / ``lyria-…`` literal (guarded by
``tests/test_llm_models.py``).

The desktop app picks its own MIDI / classification models and sends the id
through the proxy verbatim (``sas-app/src/shared/config/llm-models.ts`` is
the mirror registry there). The proxy does NOT allow-list ids — a retired
id fails at Google, not here.

Ledger (last audited 2026-09-16 against ai.google.dev/gemini-api/docs):

  role            model id                status     $/1M in / out   shutdown
  PRO             gemini-3.1-pro-preview  preview    2.00 / 12.00    none announced
  FLASH_LITE      gemini-3.5-flash-lite   GA 07-21   0.30 /  2.50    none announced
  LYRIA_CLIP      lyria-3-clip-preview    preview    per clip        none announced

  Not adopted: gemini-3.8-flash (GA 2026-09-02, 0.75/3.75 through
  2026-12-31 then doubles; thinking low/medium/high). Strongest Flash and
  far cheaper than Pro, but arrangement-grid quality on it is unmeasured —
  A/B against PRO before switching. lyria-3.5 (GA 2026-09-03) makes
  full-length songs; the app wants 30 s clips/loops, so the Clip model stays
  (Google positions the two as complementary, not a migration).

  Retired: gemini-2.0-flash (shut down 2026-06-01), gemini-3-pro-preview
  (shut down 2026-06-25). gemini-2.5-flash/-pro stay live but are unused.

Thinking: every current Gemini 3.x model thinks by default (Pro = high,
Flash-Lite = minimal). google-genai >= 1.51 accepts
``ThinkingConfig(thinking_level=…)``. The chat-completions proxy forwards the
request's optional ``thinking_level`` (and ``include_thoughts``) for
thinking-capable models (``gemini_proxy.py``); the desktop app's registry
policy sends ``low`` for single-part MIDI, and a request without one runs at
Google's default level for the model. The native ``:generateContent``
passthrough forwards the request body verbatim. The gateway's own
arranger calls (``matrix_llm.py``) set no thinking config, so PRO runs at
Google's default level there (``app/config.py`` notes these calls routinely
take 2-3 minutes).
"""

# ── Text models ────────────────────────────────────────────────────────────
GEMINI_PRO = "gemini-3.1-pro-preview"
GEMINI_FLASH_LITE = "gemini-3.5-flash-lite"

# ── Music models ───────────────────────────────────────────────────────────
LYRIA_CLIP = "lyria-3-clip-preview"

# ── Roles (what each gateway feature uses) ─────────────────────────────────
MODEL_ROLES = {
    # LLM matrix arranger: one big layers×bars grid per NEW draft.
    "arranger_matrix": GEMINI_PRO,
    # Verbal edits: small map-names→ids + pick-an-op calls.
    "arranger_edit": GEMINI_FLASH_LITE,
    # /v1/lyria: 30-second clips for mix assets / textures.
    "lyria_clip": LYRIA_CLIP,
}

# Every id the gateway itself may send to Google — the live probe
# (``scripts/probe_models.py``) checks each one still resolves.
GATEWAY_MODEL_IDS = tuple(dict.fromkeys(MODEL_ROLES.values()))

# Ids the desktop app is known to send through the proxy (mirror of the
# app registry; kept so the probe covers the whole platform).
APP_MODEL_IDS = (GEMINI_PRO, GEMINI_FLASH_LITE)


def supports_thinking(model: str) -> bool:
    """True for models that accept a ``ThinkingConfig``.

    Gemini 2.5 and every Gemini 3.x text model think; 2.0 and older did
    not, and the media models (Lyria, image, TTS, live) take no thinking
    config at all. Structural family check, not a substring guess — the
    old ``"3-pro" in model`` test silently missed ``gemini-3.1-pro-preview``.
    """
    name = model.lower()
    if not name.startswith("gemini-"):
        return False
    rest = name[len("gemini-"):]
    major = rest.split("-", 1)[0].split(".", 1)[0]
    if not major.isdigit():
        return False
    if int(major) >= 3:
        return not any(tag in rest for tag in ("-image", "-tts", "-live", "-transcribe", "-embedding"))
    return rest.startswith("2.5")
