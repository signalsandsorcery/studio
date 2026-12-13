"""
Google Gemini API proxy endpoint with token usage tracking.
Forwards requests to Gemini while enforcing user token limits.

Three endpoints:
  POST /v1/gemini/chat/completions
      OpenAI-compatible shape (legacy callers — `host.generateWithLLM`).
  POST /v1/gemini/v1beta/models/{model}:generateContent
      Gemini's native shape, forwarded verbatim. Used by the @google/genai
      SDK with `httpOptions.baseUrl: '<gateway>/v1/gemini'`. Required for
      function-calling (the OpenAI-shaped endpoint above does not expose
      Gemini's tool surface).
  POST /v1/gemini/v1beta/models/{model}:streamGenerateContent
      Gemini's native streaming shape. The @google/genai SDK targets this
      whenever a caller uses `models.generateContentStream(...)` (see
      pi-ai's google provider). Body and query string forward verbatim;
      response bytes stream back to the caller.
"""
import json
import logging
import re
from datetime import datetime
from typing import Literal, Any, Dict, List, Optional
import asyncio
import httpx
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from sqlalchemy.orm import Session
from google import genai
from google.genai import types
from google.genai import errors as genai_errors

from app.auth import get_current_user_claims
from app.db import get_db
from app.models.user import User
from app.services import token_usage_service
from app.config import settings
from app.llm_models import supports_thinking


logger = logging.getLogger(__name__)
router = APIRouter()

# Construct the Gemini client at import time. We don't fail-fast on a missing
# API key — Gemini is one of multiple LLM providers, so the gateway should
# still boot if it isn't configured. The accessor below raises 503 only if
# a request actually needs Gemini and the client wasn't built.
_gemini_client: Optional[genai.Client] = (
    genai.Client(
        api_key=settings.gemini_api_key,
        http_options={"timeout": 240_000},  # 4 minute timeout (ms)
    )
    if settings.gemini_api_key
    else None
)


# Clients must not have to guess whether a failure is worth retrying: the
# response detail is deliberately redacted (W5.2), so the raw error text can
# never carry that signal. This header does, explicitly.
#   "1" -> the upstream faulted in a way a retry may fix (Google 5xx, timeout,
#          transport error). "0" -> deterministic; retrying will fail again.
# Every error response out of this module sets it, so absence of the header
# means "old gateway build", not "not transient".
TRANSIENT_HEADER = "X-Upstream-Transient"

# Upstream HTTP statuses worth retrying. Read off the SDK's STRUCTURED
# `APIError.code`, never off free-text messages — message shapes are unstable
# and substring checks misfire (notably: "generate" contains "rate").
_TRANSIENT_UPSTREAM_STATUSES = frozenset({408, 500, 502, 503, 504})


def _transient_headers(is_transient: bool) -> Dict[str, str]:
    """Header dict marking a response as retryable or not."""
    return {TRANSIENT_HEADER: "1" if is_transient else "0"}


def is_transient_upstream(exc: BaseException) -> bool:
    """
    Whether an upstream Gemini failure is worth a client retry.

    Structural only: exception TYPE and the SDK's numeric `APIError.code`.
    Google 429 (RESOURCE_EXHAUSTED) is deliberately NOT transient here — it
    keeps its existing user-facing 429 mapping rather than being retried.
    """
    # NB: builtin TimeoutError is listed separately on purpose — it only became
    # an alias of asyncio.TimeoutError in Python 3.11, and this runs on 3.9.
    if isinstance(
        exc,
        (asyncio.TimeoutError, TimeoutError, httpx.TimeoutException, httpx.RequestError),
    ):
        return True
    if isinstance(exc, genai_errors.ServerError):
        return True
    if isinstance(exc, genai_errors.APIError):
        return getattr(exc, "code", None) in _TRANSIENT_UPSTREAM_STATUSES
    return False


def get_gemini_client() -> genai.Client:
    """Return the Gemini client, or raise 503 if no API key is configured."""
    if _gemini_client is None:
        # 503, but NOT transient: a missing key is a deployment config error,
        # so a retrying client must not burn its attempts on it.
        raise HTTPException(
            status_code=503,
            detail="Gemini API key not configured. Set GEMINI_API_KEY environment variable.",
            headers=_transient_headers(False),
        )
    return _gemini_client


class ChatMessage(BaseModel):
    """Chat message model matching OpenAI's format for compatibility."""
    role: str  # 'system', 'user', 'assistant'
    content: str


class JsonSchemaDefinition(BaseModel):
    """JSON Schema definition for structured output."""
    name: str
    description: Optional[str] = None
    schema_: Dict[str, Any] = None  # Will be populated from 'schema' alias
    strict: Optional[bool] = None

    def __init__(self, **data):
        # Handle 'schema' key from JSON by renaming to 'schema_'
        if 'schema' in data and 'schema_' not in data:
            data['schema_'] = data.pop('schema')
        super().__init__(**data)


class ResponseFormat(BaseModel):
    """Response format configuration for structured outputs."""
    type: str  # 'json_object', 'json_schema', or 'text'
    json_schema: Optional[JsonSchemaDefinition] = None


class GeminiChatCompletionRequest(BaseModel):
    """Request model for Gemini chat completions."""
    model: str
    messages: List[ChatMessage]
    temperature: Optional[float] = 1.0
    max_tokens: Optional[int] = None
    top_p: Optional[float] = None
    include_thoughts: Optional[bool] = False  # Gemini-specific: include reasoning
    response_format: Optional[ResponseFormat] = None  # Structured output format
    # Thinking depth for thinking-capable models (app registry policy sends
    # `low` for single-part MIDI). None = Google's default for the model.
    thinking_level: Optional[Literal["minimal", "low", "medium", "high"]] = None


class UsageInfo(BaseModel):
    """Token usage information returned with the response."""
    tier: str
    tier_display_name: str
    daily_used: int
    daily_limit: int
    daily_remaining: int
    monthly_used: int
    monthly_limit: int
    monthly_remaining: int


class GeminiChatCompletionResponse(BaseModel):
    """Response model that includes Gemini's response and usage metadata."""
    # Response fields (OpenAI-compatible format)
    id: str
    object: str
    created: int
    model: str
    choices: List[Dict[str, Any]]
    usage: Dict[str, Any]

    # Optional Gemini-specific fields
    reasoning: Optional[str] = None

    # Our custom usage metadata
    usage_info: UsageInfo


def convert_messages_to_gemini_format(messages: List[ChatMessage]) -> tuple[str, List[types.Content]]:
    """
    Convert OpenAI-style messages to Gemini format.

    Gemini handles system prompts differently - they go in the config.
    Returns (system_instruction, contents).
    """
    system_instruction = None
    contents = []

    for msg in messages:
        if msg.role == "system":
            # Gemini uses system_instruction in config, not as a message
            system_instruction = msg.content
        elif msg.role == "user":
            contents.append(types.Content(
                role="user",
                parts=[types.Part(text=msg.content)]
            ))
        elif msg.role == "assistant":
            contents.append(types.Content(
                role="model",
                parts=[types.Part(text=msg.content)]
            ))

    return system_instruction, contents


def estimate_tokens(text: str) -> int:
    """
    Estimate token count for billing purposes.
    Gemini doesn't always return token counts, so we estimate.
    Rough estimate: 1 token ≈ 4 characters.
    """
    return len(text) // 4


@router.post("/v1/gemini/chat/completions", response_model=GeminiChatCompletionResponse)
async def gemini_chat_completions_proxy(
    request: GeminiChatCompletionRequest,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db)
):
    """
    Proxy endpoint for Gemini chat completions.

    This endpoint:
    1. Verifies user authentication via Clerk JWT
    2. Gets or creates the user record
    3. Checks daily and monthly token limits
    4. Forwards the request to Gemini
    5. Tracks token usage
    6. Returns the response with usage metadata

    Required header:
        Authorization: Bearer <clerk_jwt_token>

    Request body:
        model: Gemini model id chosen by the app (see app/llm_models.py for the registry)
        messages: List of chat messages (OpenAI format for compatibility)
        temperature: Optional temperature (default 1.0)
        max_tokens: Optional max output tokens
        top_p: Optional top_p
        include_thoughts: Optional, if True includes reasoning in response (Gemini 2.5+ only)

    Returns:
        OpenAI-compatible response + usage_info with tier and limit details

    Raises:
        401: Invalid or missing authentication
        429: Token limit exceeded (daily or monthly)
        503: Gemini API key not configured
        500: Internal server error
    """
    # Get the Gemini client (validates API key is configured)
    client = get_gemini_client()

    # 1. Get or create user (run in thread pool to not block event loop)
    clerk_user_id = claims["sub"]
    email = claims.get("email")

    def get_or_create_user():
        user = db.query(User).filter(User.clerk_user_id == clerk_user_id).first()
        if not user:
            # Create new user with free plan
            user = User(
                clerk_user_id=clerk_user_id,
                email=email,
                plan="free",
                status="active"
            )
            db.add(user)
            db.commit()
            db.refresh(user)
        elif email and user.email != email:
            # Update email if it changed (important for super admin check)
            user.email = email
            db.commit()
            db.refresh(user)
        return user

    user = await asyncio.to_thread(get_or_create_user)

    # 2. Check token limits (run in thread pool to not block event loop)
    def check_limits():
        return token_usage_service.check_token_limits(db, user)

    daily_usage, monthly_usage, tier = await asyncio.to_thread(check_limits)

    try:
        # 3. Convert messages and prepare Gemini request
        system_instruction, contents = convert_messages_to_gemini_format(request.messages)

        # Build generation config
        generation_config_params = {}
        if request.temperature is not None:
            generation_config_params["temperature"] = request.temperature
        if request.max_tokens is not None:
            generation_config_params["max_output_tokens"] = request.max_tokens
        if request.top_p is not None:
            generation_config_params["top_p"] = request.top_p

        # Add thinking config for thinking-capable models (registry predicate) if requested
        thinking_config = None
        is_thinking_model = supports_thinking(request.model)
        if is_thinking_model and (request.include_thoughts or request.thinking_level):
            thinking_config = types.ThinkingConfig(
                include_thoughts=bool(request.include_thoughts),
                thinking_level=request.thinking_level,
            )

        # Add response format config for structured outputs
        response_mime_type = None
        response_schema = None
        if request.response_format is not None:
            if request.response_format.type in ("json_object", "json_schema"):
                response_mime_type = "application/json"
            if request.response_format.json_schema is not None:
                # Gemini uses response_schema directly
                response_schema = request.response_format.json_schema.schema_

        # Build the full config
        config = types.GenerateContentConfig(
            system_instruction=system_instruction,
            thinking_config=thinking_config,
            response_mime_type=response_mime_type,
            response_schema=response_schema,
            **generation_config_params
        )

        # 4. Make async call to Gemini
        logger.info(
            "Gemini generation start: model=%s messages=%d thinking=%s",
            request.model, len(request.messages), request.thinking_level,
            extra={"event_type": "gemini_request_start"},
        )
        response = await asyncio.wait_for(client.aio.models.generate_content(
            model=request.model,
            contents=contents,
            config=config
        ), timeout=240)  # 4 minute timeout

        # 5. Extract response text and reasoning
        if hasattr(response, 'candidates') and response.candidates:
            candidate = response.candidates[0]
            logger.debug(
                "Gemini response candidate parts: %s",
                len(candidate.content.parts) if hasattr(candidate, 'content') and hasattr(candidate.content, 'parts') and candidate.content.parts else 0,
            )

        response_text = response.text if response.text else ""
        reasoning = None

        # Extract reasoning if available (Gemini 2.5+ or 3+ with thinking enabled)
        if request.include_thoughts and response.candidates and is_thinking_model:
            candidate = response.candidates[0]
            if hasattr(candidate, 'content') and hasattr(candidate.content, 'parts') and candidate.content.parts:
                for part in candidate.content.parts:
                    if hasattr(part, 'thought') and part.thought:
                        reasoning = part.text
                        break

        # 6. Calculate token usage
        # Gemini provides usage_metadata on the response
        prompt_tokens = 0
        completion_tokens = 0

        if hasattr(response, 'usage_metadata') and response.usage_metadata:
            prompt_tokens = getattr(response.usage_metadata, 'prompt_token_count', 0) or 0
            completion_tokens = getattr(response.usage_metadata, 'candidates_token_count', 0) or 0
        else:
            # Fallback to estimation if usage metadata not available
            input_text = system_instruction or ""
            for msg in request.messages:
                input_text += msg.content
            prompt_tokens = estimate_tokens(input_text)
            completion_tokens = estimate_tokens(response_text)

        total_tokens = prompt_tokens + completion_tokens

        # 7. Record token usage (run in thread pool to not block event loop)
        def record_usage():
            token_usage_service.record_token_usage(db, daily_usage, monthly_usage, total_tokens)

        await asyncio.to_thread(record_usage)

        # 8. Get updated usage info (run in thread pool to not block event loop)
        def get_usage_info():
            return token_usage_service.get_user_usage_info(db, user)

        usage_info = await asyncio.to_thread(get_usage_info)

        # 9. Return response in OpenAI-compatible format
        return GeminiChatCompletionResponse(
            id=f"gemini-{int(datetime.utcnow().timestamp())}",
            object="chat.completion",
            created=int(datetime.utcnow().timestamp()),
            model=request.model,
            choices=[{
                "index": 0,
                "message": {
                    "role": "assistant",
                    "content": response_text
                },
                "finish_reason": "stop"
            }],
            usage={
                "prompt_tokens": prompt_tokens,
                "completion_tokens": completion_tokens,
                "total_tokens": total_tokens
            },
            reasoning=reasoning,
            usage_info=UsageInfo(**usage_info)
        )

    except asyncio.TimeoutError:
        logger.error(
            "Gemini API timeout (240s)",
            extra={"event_type": "gemini_timeout"},
        )
        raise HTTPException(
            status_code=504,
            detail="Gemini API request timed out after 4 minutes",
            headers=_transient_headers(True),
        )

    except HTTPException:
        # Already-classified failures (limit checks, nested helpers) pass
        # through untouched — re-classifying them would rewrite their status.
        raise

    except Exception as e:
        upstream_code = getattr(e, "code", None) if isinstance(e, genai_errors.APIError) else None
        transient = is_transient_upstream(e)
        logger.error(
            "Gemini proxy error %s (upstream_code=%s, transient=%s): %s",
            type(e).__name__, upstream_code, transient, e,
            extra={"event_type": "gemini_error"},
        )

        # Auth and quota keep their specific user-facing mappings. Prefer the
        # SDK's structured status code; fall back to message inspection only
        # for exceptions that carry no code (word-boundary matched, so
        # "generate" no longer reads as "rate").
        error_message = str(e)
        if upstream_code in (401, 403) or (
            upstream_code is None
            and ("API key" in error_message or "authentication" in error_message.lower())
        ):
            raise HTTPException(
                status_code=401,
                detail="Gemini authentication failed",
                headers=_transient_headers(False),
            )
        if upstream_code == 429 or (
            upstream_code is None
            and re.search(r"\b(quota|rate limit|rate-limit)\b", error_message, re.IGNORECASE)
        ):
            raise HTTPException(
                status_code=429,
                detail="Gemini rate limit exceeded",
                headers=_transient_headers(False),
            )

        # Transient upstream faults answer 503 (semantically "upstream
        # unavailable") AND carry the header, so clients retry on structure
        # rather than parsing a redacted string. Everything else stays a 500.
        # The raw error_message stays in the server log, never the response
        # body, since it can carry internal/request detail (W5.2).
        if transient:
            raise HTTPException(
                status_code=503,
                detail="Upstream model temporarily unavailable. Please retry.",
                headers=_transient_headers(True),
            )

        raise HTTPException(
            status_code=500,
            detail="Failed to process Gemini request.",
            headers=_transient_headers(False),
        )


# -----------------------------------------------------------------------------
# Native Gemini passthrough — forwards Gemini-native generateContent requests
# verbatim to Google. Used by the @google/genai SDK routed through the gateway.
# -----------------------------------------------------------------------------

GEMINI_NATIVE_TIMEOUT_SECONDS = 240.0
GEMINI_NATIVE_UPSTREAM = "https://generativelanguage.googleapis.com"


@router.post("/v1/gemini/v1beta/models/{model}:generateContent")
async def gemini_native_proxy(
    model: str,
    request: Request,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
):
    """
    Native Gemini API passthrough.

    Accepts Gemini's native generateContent request body and returns Gemini's
    native response unchanged. The gateway adds Clerk JWT authentication, token
    usage tracking, and central API key injection. This endpoint is what the
    @google/genai SDK targets when configured with
    `httpOptions.baseUrl: '<gateway>/v1/gemini'` — the SDK constructs paths
    of the form `/v1beta/models/{model}:generateContent` under that base.

    Required header:
        Authorization: Bearer <clerk_jwt_token>

    Path:
        /v1/gemini/v1beta/models/{model}:generateContent

    Request body: Gemini's native generateContent request (contents, tools,
        generationConfig, systemInstruction, safetySettings, etc.).

    Response: Gemini's native generateContent response (candidates,
        usageMetadata, etc.) — passed through verbatim. Token usage is
        tracked silently from `usageMetadata` on 2xx responses.

    Raises:
        400: Body is not valid JSON or not an object
        401: Invalid or missing authentication
        429: Token limit exceeded (daily or monthly)
        502: Upstream Gemini network error
        503: Gemini API key not configured on the gateway
        504: Upstream Gemini timeout (4 minutes)
    """
    if not settings.gemini_api_key:
        raise HTTPException(
            status_code=503,
            detail="Gemini API key not configured. Set GEMINI_API_KEY environment variable."
        )

    # 1. Get or create user
    clerk_user_id = claims["sub"]
    email = claims.get("email")

    def get_or_create_user():
        user = db.query(User).filter(User.clerk_user_id == clerk_user_id).first()
        if not user:
            user = User(
                clerk_user_id=clerk_user_id,
                email=email,
                plan="free",
                status="active",
            )
            db.add(user)
            db.commit()
            db.refresh(user)
        elif email and user.email != email:
            user.email = email
            db.commit()
            db.refresh(user)
        return user

    user = await asyncio.to_thread(get_or_create_user)

    # 2. Check token limits (raises 429 if exceeded)
    def check_limits():
        return token_usage_service.check_token_limits(db, user)

    daily_usage, monthly_usage, _tier = await asyncio.to_thread(check_limits)

    # 3. Read body verbatim
    try:
        body = await request.json()
    except ValueError:
        raise HTTPException(status_code=400, detail="Request body must be valid JSON")

    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="Request body must be a JSON object")

    # 4. Forward to Gemini
    target_url = f"{GEMINI_NATIVE_UPSTREAM}/v1beta/models/{model}:generateContent"

    logger.info(
        "Gemini native generation start: model=%s",
        model,
        extra={"event_type": "gemini_native_request_start"},
    )

    try:
        async with httpx.AsyncClient(timeout=GEMINI_NATIVE_TIMEOUT_SECONDS) as upstream:
            upstream_response = await upstream.post(
                target_url,
                json=body,
                headers={
                    "x-goog-api-key": settings.gemini_api_key,
                    "Content-Type": "application/json",
                },
            )
    except httpx.TimeoutException:
        logger.error(
            "Gemini native API timeout (%ss)",
            GEMINI_NATIVE_TIMEOUT_SECONDS,
            extra={"event_type": "gemini_native_timeout"},
        )
        raise HTTPException(
            status_code=504,
            detail="Gemini API request timed out after 4 minutes",
            headers=_transient_headers(True),
        )
    except httpx.RequestError as exc:
        logger.error(
            "Gemini native upstream error: %s",
            exc,
            extra={"event_type": "gemini_native_upstream_error"},
        )
        raise HTTPException(
            status_code=502,
            detail=f"Gemini upstream error: {exc}",
            headers=_transient_headers(True),
        )

    # 5. Track token usage when response is parseable JSON with usageMetadata.
    #    Errors and unexpected shapes are tolerated — the response still passes
    #    through verbatim so the caller can decide how to react.
    response_bytes = upstream_response.content
    if upstream_response.status_code == 200:
        try:
            response_data = upstream_response.json()
        except ValueError:
            response_data = None

        if isinstance(response_data, dict):
            usage_meta = response_data.get("usageMetadata") or {}
            prompt_tokens = usage_meta.get("promptTokenCount") or 0
            completion_tokens = usage_meta.get("candidatesTokenCount") or 0
            total_tokens = prompt_tokens + completion_tokens

            if total_tokens > 0:
                def record_usage():
                    token_usage_service.record_token_usage(
                        db, daily_usage, monthly_usage, total_tokens
                    )

                await asyncio.to_thread(record_usage)

    # 6. Return native Gemini response shape verbatim
    return Response(
        content=response_bytes,
        status_code=upstream_response.status_code,
        media_type="application/json",
    )


# -----------------------------------------------------------------------------
# Native Gemini streaming passthrough.
#
# Mirrors the :generateContent endpoint above but streams the upstream response
# back chunk-for-chunk. This is the path the @google/genai SDK takes whenever
# the caller uses `models.generateContentStream(...)` — pi-ai's google provider
# always picks this path, so without this route any pi-ai integration through
# the gateway would 404.
#
# Body and query string forward verbatim; the SDK adds `?alt=sse` to opt into
# Server-Sent Events. Token usage is extracted best-effort from the final SSE
# event (or last array element when alt=json) after the stream completes — if
# the parse fails, the request still succeeds, the user just doesn't get
# charged for that turn (same forgiving stance as :generateContent).
# -----------------------------------------------------------------------------


def _extract_total_tokens_from_stream_bytes(buf: bytes) -> int:
    """
    Best-effort extraction of `usageMetadata.totalTokenCount` from a buffered
    Gemini streaming response. Handles both `?alt=sse` (lines like
    `data: {json}\\n\\n`) and the default JSON-array shape. Returns 0 when no
    usage metadata is present or the buffer can't be parsed cleanly.
    """
    if not buf:
        return 0

    text = buf.decode("utf-8", errors="replace")
    last_usage: Optional[dict] = None

    # SSE branch: scan for `data:` lines, take the last parseable one.
    if "data:" in text:
        for line in text.splitlines():
            stripped = line.strip()
            if not stripped.startswith("data:"):
                continue
            payload = stripped[len("data:"):].strip()
            if not payload or payload == "[DONE]":
                continue
            try:
                parsed = json.loads(payload)
            except json.JSONDecodeError:
                continue
            if isinstance(parsed, dict) and isinstance(parsed.get("usageMetadata"), dict):
                last_usage = parsed["usageMetadata"]
        if last_usage is not None:
            prompt = last_usage.get("promptTokenCount") or 0
            completion = last_usage.get("candidatesTokenCount") or 0
            return int(prompt) + int(completion)

    # JSON-array branch: try to parse the buffer as `[{...}, {...}, ...]`.
    try:
        parsed_array = json.loads(text)
    except json.JSONDecodeError:
        return 0
    if isinstance(parsed_array, list):
        for item in reversed(parsed_array):
            if isinstance(item, dict) and isinstance(item.get("usageMetadata"), dict):
                meta = item["usageMetadata"]
                prompt = meta.get("promptTokenCount") or 0
                completion = meta.get("candidatesTokenCount") or 0
                return int(prompt) + int(completion)
    return 0


@router.post("/v1/gemini/v1beta/models/{model}:streamGenerateContent")
async def gemini_native_stream_proxy(
    model: str,
    request: Request,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db),
):
    """
    Streaming variant of the native Gemini passthrough.

    Required header:
        Authorization: Bearer <clerk_jwt_token>

    Path:
        /v1/gemini/v1beta/models/{model}:streamGenerateContent

    Query:
        Forwarded verbatim. The @google/genai SDK appends `?alt=sse` for
        Server-Sent Events; omitting it returns Gemini's chunked JSON-array
        shape. Either way the bytes pass through unchanged.

    Request body: Gemini's native generateContent request body (same as the
        non-streaming endpoint).

    Response: streamed chunks from Gemini, content-type echoed from upstream
        (`text/event-stream` for SSE, `application/json` for the array shape).

    Errors:
        400: Body is not valid JSON
        401: Invalid or missing authentication
        429: Token limit exceeded (daily or monthly)
        502: Upstream Gemini network error
        503: Gemini API key not configured on the gateway
        504: Upstream Gemini timeout (4 minutes)
        Any 4xx/5xx returned by Gemini is forwarded with its body.
    """
    if not settings.gemini_api_key:
        raise HTTPException(
            status_code=503,
            detail="Gemini API key not configured. Set GEMINI_API_KEY environment variable."
        )

    # 1. Get or create user
    clerk_user_id = claims["sub"]
    email = claims.get("email")

    def get_or_create_user():
        user = db.query(User).filter(User.clerk_user_id == clerk_user_id).first()
        if not user:
            user = User(
                clerk_user_id=clerk_user_id,
                email=email,
                plan="free",
                status="active",
            )
            db.add(user)
            db.commit()
            db.refresh(user)
        elif email and user.email != email:
            user.email = email
            db.commit()
            db.refresh(user)
        return user

    user = await asyncio.to_thread(get_or_create_user)

    # 2. Check token limits (raises 429 if exceeded)
    def check_limits():
        return token_usage_service.check_token_limits(db, user)

    daily_usage, monthly_usage, _tier = await asyncio.to_thread(check_limits)

    # 3. Read body verbatim
    try:
        body = await request.json()
    except ValueError:
        raise HTTPException(status_code=400, detail="Request body must be valid JSON")

    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="Request body must be a JSON object")

    # 4. Forward query string verbatim (e.g., ?alt=sse).
    forwarded_params = dict(request.query_params)

    target_url = f"{GEMINI_NATIVE_UPSTREAM}/v1beta/models/{model}:streamGenerateContent"

    logger.info(
        "Gemini native stream start: model=%s alt=%s",
        model,
        forwarded_params.get("alt", "json"),
        extra={"event_type": "gemini_native_stream_request_start"},
    )

    # 5. Open the upstream stream. We use AsyncClient.send(stream=True) so we
    #    can inspect the status code before committing to a streamed response —
    #    a non-200 from Gemini gets returned as a single non-streamed body
    #    instead of being mistakenly relayed under a 200 status.
    upstream_client = httpx.AsyncClient(timeout=GEMINI_NATIVE_TIMEOUT_SECONDS)
    try:
        upstream_request = upstream_client.build_request(
            "POST",
            target_url,
            json=body,
            params=forwarded_params,
            headers={
                "x-goog-api-key": settings.gemini_api_key,
                "Content-Type": "application/json",
            },
        )
        upstream_response = await upstream_client.send(upstream_request, stream=True)
    except httpx.TimeoutException:
        await upstream_client.aclose()
        logger.error(
            "Gemini native stream timeout (%ss)",
            GEMINI_NATIVE_TIMEOUT_SECONDS,
            extra={"event_type": "gemini_native_stream_timeout"},
        )
        raise HTTPException(
            status_code=504,
            detail="Gemini API request timed out after 4 minutes",
            headers=_transient_headers(True),
        )
    except httpx.RequestError as exc:
        await upstream_client.aclose()
        logger.error(
            "Gemini native stream upstream error: %s",
            exc,
            extra={"event_type": "gemini_native_stream_upstream_error"},
        )
        raise HTTPException(
            status_code=502,
            detail=f"Gemini upstream error: {exc}",
            headers=_transient_headers(True),
        )

    # 5a. Non-200 from Gemini — drain the body and forward as a normal response.
    if upstream_response.status_code != 200:
        try:
            error_bytes = await upstream_response.aread()
        finally:
            await upstream_response.aclose()
            await upstream_client.aclose()
        return Response(
            content=error_bytes,
            status_code=upstream_response.status_code,
            media_type=upstream_response.headers.get("content-type", "application/json"),
        )

    upstream_content_type = upstream_response.headers.get(
        "content-type", "text/event-stream"
    )

    # 5b. 200: stream chunks back to the client. We tee bytes into an
    #     accumulator so we can extract usageMetadata after the stream ends.
    async def relay_stream():
        accumulator = bytearray()
        try:
            async for chunk in upstream_response.aiter_raw():
                accumulator.extend(chunk)
                yield chunk
        finally:
            try:
                await upstream_response.aclose()
            finally:
                await upstream_client.aclose()

            try:
                total_tokens = _extract_total_tokens_from_stream_bytes(bytes(accumulator))
            except Exception:  # noqa: BLE001 — best-effort, never fail the stream
                logger.debug(
                    "Failed to extract usage from streaming response",
                    exc_info=True,
                )
                total_tokens = 0

            if total_tokens > 0:
                def record_usage():
                    token_usage_service.record_token_usage(
                        db, daily_usage, monthly_usage, total_tokens
                    )

                try:
                    await asyncio.to_thread(record_usage)
                except Exception:  # noqa: BLE001
                    logger.warning(
                        "Failed to record streaming usage (%s tokens)",
                        total_tokens,
                        exc_info=True,
                    )

    return StreamingResponse(
        relay_stream(),
        status_code=200,
        media_type=upstream_content_type,
    )
