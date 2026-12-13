"""
Application configuration using Pydantic Settings.
Loads from environment variables.
"""
from typing import List, Literal, Optional
from pydantic_settings import BaseSettings, SettingsConfigDict

from app.llm_models import GEMINI_FLASH_LITE, GEMINI_PRO


class Settings(BaseSettings):
    """Application settings loaded from environment variables."""

    # Database
    database_url: str

    # Clerk Authentication
    clerk_issuer: str
    clerk_jwks_url: str
    clerk_audience: str = "sas-api"
    clerk_secret_key: str

    # Clerk Billing
    # Signing secret for the Clerk Billing webhook endpoint (svix). Set via Fly secret.
    clerk_webhook_secret: Optional[str] = None
    # Clerk plan ID for the paid tier. Webhook handler matches against this to flip
    # users.plan to 'paid'. Plan IDs are immutable; slugs can be renamed.
    clerk_paid_plan_id: str = "cplan_3C2NVRkqR1Zplm70bSm5M4zqRm6"

    # Google Gemini — the sole LLM provider (OpenAI/GPT support removed).
    gemini_api_key: Optional[str] = None

    # Google Vertex AI (legacy — Lyria 3 now uses Gemini API key above)
    vertex_ai_project_id: Optional[str] = None
    vertex_ai_location: str = "us-central1"
    # Base64-encoded service account JSON for production environments (e.g., Fly.io)
    # If not set, uses GOOGLE_APPLICATION_CREDENTIALS env var or default credentials
    google_application_credentials_json: Optional[str] = None

    # Semantic patch search — CLAP text-tower query embeddings (ONNX, CPU-only).
    # Both paths must be set for /v1/embed/text to activate; the endpoint returns
    # 503 otherwise. Artifacts are produced by sas-patch-service
    # (scripts/export_text_onnx.py): clap-text-fp32.onnx + tokenizer/tokenizer.json.
    embed_model_path: Optional[str] = None
    embed_tokenizer_path: Optional[str] = None
    # Identifier reported to clients; MUST match the model the patch index pack was
    # built with (vectors from different models are not comparable).
    embed_model_id: str = "laion/larger_clap_music_and_speech+text-fp32-onnx"

    # Admin
    admin_password: str

    # Application
    app_name: str = "Signals & Sorcery Gateway"
    debug: bool = False

    # Analytics — GA4 Measurement Protocol for server-side signup events.
    # Measurement ID is the shared microsite property; the API secret is
    # generated in GA Admin and set as a Fly secret. If unset, ga4_client
    # no-ops with a single startup warning.
    ga4_measurement_id: str = "G-B2QMDKHWHF"
    ga4_mp_api_secret: Optional[str] = None

    # Arranger — Tigris object storage (S3-compatible). `fly storage create`
    # injects BUCKET_NAME / AWS_ENDPOINT_URL_S3 / AWS_ACCESS_KEY_ID /
    # AWS_SECRET_ACCESS_KEY into the machine env; boto3 reads the credential
    # pair natively, we pass bucket + endpoint explicitly. Unset locally →
    # /v1/arranger/* storage-dependent routes return 503.
    bucket_name: Optional[str] = None
    aws_endpoint_url_s3: Optional[str] = None
    arranger_presign_expiry_seconds: int = 3600

    # Arranger render worker (process group 'worker'; see fly.toml).
    arranger_data_dir: str = "/data"
    arranger_audio_tool_path: str = "/app/vendor/sas-audio-tool"
    arranger_ffmpeg_path: str = "ffmpeg"

    # The TS musical brain (bundled generator.mjs; blueprint §3). Absent →
    # Python flat-generator fallback, so tests/dev run without node.
    arranger_generator_js_path: str = "/app/vendor/generator.mjs"
    arranger_node_path: str = "node"

    # Local Arranger sync (S-064): the shared contract package's ops engine
    # (contract_cli/build.sh → vendor/contract.mjs). NO fallback — absent →
    # the sync endpoints answer 503. Pin a version to refuse a stale bundle.
    arranger_contract_js_path: str = "/app/vendor/contract.mjs"
    arranger_contract_version: Optional[str] = None
    arranger_contract_timeout_seconds: float = 20.0
    # Untrusted-input caps for desktop docs/ops (sync_validation.py).
    arranger_sync_max_ops: int = 500
    arranger_sync_max_ops_bytes: int = 256 * 1024
    arranger_sync_max_doc_bytes: int = 1024 * 1024
    # ops-since / a 409's ops_since walk at most this many drafts back; further
    # behind, the client re-reads the head doc instead of replaying.
    arranger_sync_max_ops_since_drafts: int = 200
    # Desktop master uploads: per-object cap (bytes).
    arranger_master_max_bytes: int = 2 * 1024 ** 3
    # Throttled server previews of desktop drafts: the latest checkpoint only,
    # once its arrangement has been quiet this long.
    arranger_preview_enabled: bool = True
    arranger_preview_quiet_seconds: int = 120
    # S-198 (web parity P3): "quiet" renders every quiet head (above);
    # "on_demand" renders only when the owner asks (POST /drafts/{id}/preview)
    # or the head's share link is opened. Default "quiet" = today's behaviour.
    arranger_preview_mode: Literal["quiet", "on_demand"] = "quiet"
    # S-198: compressed STEM SIDECARS for the web's Web Audio engine (phones,
    # cellular). Off by default; made at seal by the worker, verified before
    # upload, exempt from the storage quota (a derived cache).
    arranger_stem_sidecars: bool = False
    # Opus-in-WebM is the measured phone default (S-198: ~1 MB per layer-
    # minute vs FLAC's ~7; exact trims in Chrome/Android and Safari WebM);
    # FLAC is the lossless option. The web falls back to the WAV.
    arranger_stem_sidecar_format: Literal["flac", "opus"] = "opus"
    arranger_stem_sidecar_opus_kbps: int = 128
    # S-199: a device's drafts closer together than this coalesce into one
    # entry of GET /arrangements/{id}/versions.
    arranger_versions_quiet_seconds: int = 600
    # S-199: device-snapshot proposals kept per arrangement (abuse bound).
    arranger_max_device_snapshots: int = 50
    # Public share links (S-075): the Fernet key(s) the owner-readable token
    # is encrypted under — a Fly secret, comma-separated for rotation (the
    # first encrypts, all decrypt). Unset → links can't be minted (503).
    arranger_share_key: Optional[str] = None
    # Per client IP on the public GET /v1/arranger/share/{token}.
    arranger_share_rate_limit: str = "30/minute"
    # How long the public route's presigned audio/peaks URLs live.
    arranger_share_url_seconds: int = 900

    # Gateway-hosted arranger SPA (vendor/webapp, built by the web package's
    # `bundle:gateway` script). Same-origin with the API → no CORS. Absent →
    # /arranger returns 404 (dev/tests without a bundle).
    arranger_webapp_dir: str = "/app/vendor/webapp"
    arranger_worker_poll_seconds: float = 2.0
    arranger_worker_heartbeat_seconds: int = 15
    arranger_worker_reap_seconds: int = 180
    # Section Duels: per-draft cap on duel rows (clip pairs are unmetered
    # against the render quota — this is the spend guard).
    arranger_duels_per_draft: int = 40

    # LLM matrix arranger (blueprint §6 hybrid): the worker upgrades NEW
    # drafts' contracts with one Gemini call — the arrangement as a labeled
    # layers×bars grid, validated + lowered by the TS brain. Any failure →
    # the procedural contract stands; remixes never call the LLM. Kill
    # switch: ARRANGER_LLM_ENABLED=0.
    arranger_llm_enabled: bool = True
    arranger_llm_model: str = GEMINI_PRO
    # Verbal-edit calls are small (map names → ids + pick among 3 ops), so a
    # faster/cheaper model is used here independently of the matrix model.
    arranger_edit_model: str = GEMINI_FLASH_LITE
    # Pro-tier models routinely take 2-3 minutes to emit a full layers×bars
    # grid; the worker heartbeats on a separate thread, so a long call can't
    # get the job reaped.
    arranger_llm_timeout_seconds: int = 240

    # AI seam beds (hybrid transitions): the worker fulfills blend-block
    # bed_requests by calling the sas-inference GPU service (Cloud Run) in a
    # pre-render step, one concurrent request per seam. Every failure path
    # leaves the contract un-bedded (renders exactly as today). Kill switch:
    # ARRANGER_AI_SEAMS=0 (default OFF until the live ear verify).
    arranger_ai_seams: bool = False
    # Mix-asset placement (brain-0.11.0): the brain places pushed one-shot
    # asset stems (asset_kind-tagged) as real hits/risers at seams. Kill
    # switch: ARRANGER_MIX_ASSETS=0 — placement stops, but asset stems stay
    # excluded from lanes either way (never regress to loop-tiling them).
    arranger_mix_assets: bool = True
    # Alt-track groups (brain-0.12.0): stems sharing an alt_group_id are
    # interchangeable ALTERNATIVES of one part — the brain plays exactly one
    # member per bar and alternates WHICH one across sections. Kill switch:
    # ARRANGER_ALT_TRACKS=0 strips the fields in the brain CLI before ANY
    # mode runs, restoring byte-identical pre-0.12.0 output.
    arranger_alt_tracks: bool = True
    # brain-0.17.0: same-role slot stems become alternatives by default, and
    # peak sections (drop/chorus/swell) play one member of every slot.
    arranger_implicit_alts: bool = True
    arranger_peak_fill: bool = True
    # Cloud Run base URL. Unset → the feature is inert everywhere.
    sas_inference_url: Optional[str] = None
    # Per-request budget; generation is seconds warm but the first request
    # after scale-to-zero waits out a 30-90s cold start inside the request.
    # The worker heartbeats on a separate thread, so long calls can't get
    # the job reaped (same posture as arranger_llm_timeout_seconds).
    sas_inference_timeout_seconds: int = 300
    # App-level shared secret (X-SAS-Auth), second layer behind Cloud Run IAM.
    sas_inference_shared_secret: Optional[str] = None
    # Base64-encoded JSON key of the invoker service account — the ONLY
    # identity with run.invoker on the service. Used to mint short-lived
    # Google ID tokens (audience = sas_inference_url).
    sas_inference_sa_key_b64: Optional[str] = None

    # CORS - Allow Electron app to make requests
    cors_origins: List[str] = [
        "http://localhost:*",
        "http://127.0.0.1:*",
        "app://*",  # Electron app protocol
    ]

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        case_sensitive=False,
    )


# Global settings instance
settings = Settings()
