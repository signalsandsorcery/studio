"""
Google Lyria 3 music generation proxy endpoint with audio usage tracking.
Forwards requests to Gemini API while enforcing user audio generation limits.
"""
import asyncio
import base64
import logging
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session
from google import genai
from google.genai import types

from app.auth import get_current_user_claims
from app.db import get_db
from app.models.user import User
from app.services import audio_usage_service
from app.config import settings
from app.llm_models import LYRIA_CLIP


logger = logging.getLogger(__name__)
router = APIRouter()

# Lyria 3 model + Gemini client. Constructed at import time when the API key
# is set; otherwise left as None and the accessor raises 503 on first use.
LYRIA_MODEL = LYRIA_CLIP
_lyria_client: Optional[genai.Client] = (
    genai.Client(
        api_key=settings.gemini_api_key,
        http_options={"timeout": 240_000},  # 4 minute timeout (ms)
    )
    if settings.gemini_api_key
    else None
)


def get_lyria_client() -> genai.Client:
    """Return the Gemini client for Lyria 3, or raise 503 if no API key is configured."""
    if _lyria_client is None:
        raise HTTPException(
            status_code=503,
            detail="Gemini API key not configured. Set GEMINI_API_KEY environment variable."
        )
    return _lyria_client


class LyriaMusicGenerationRequest(BaseModel):
    """Request model for Lyria 3 music generation."""
    bpm: int = Field(..., ge=60, le=200, description="Beats per minute (60-200)")
    key: str = Field(..., description="Musical key (e.g., 'C major', 'A minor')")
    chords: List[str] = Field(default_factory=list, description="Chord progression (e.g., ['Cmaj7', 'Dm7', 'G7'])")
    description: str = Field(..., min_length=1, max_length=1000, description="Description of desired audio")
    bar_count: Optional[int] = Field(None, ge=1, le=64, description="Number of bars (e.g., 4, 8, 16)")
    time_sig: Optional[str] = Field("4/4", description="Time signature (e.g., '4/4', '3/4', '6/8')")
    negative_prompt: Optional[str] = Field(None, max_length=500, description="What to avoid in the generation")


class AudioUsageInfo(BaseModel):
    """Audio generation usage information returned with the response."""
    tier: str
    tier_display_name: str
    daily_used: int
    daily_limit: int
    daily_remaining: int
    monthly_used: int
    monthly_limit: int
    monthly_remaining: int


class LyriaMusicGenerationResponse(BaseModel):
    """Response model for Lyria 3 music generation."""
    audio_content: str  # base64-encoded WAV
    mime_type: str = "audio/wav"
    duration_seconds: int = 30
    sample_rate: int = 48000
    prompt_used: str  # The constructed prompt sent to Lyria
    audio_usage_info: AudioUsageInfo


def build_lyria_prompt(
    bpm: int,
    key: str,
    chords: List[str],
    description: str,
    bar_count: Optional[int] = None,
    time_sig: str = "4/4"
) -> str:
    """
    Build a rich prompt for Lyria 3 from the user's musical parameters.

    Args:
        bpm: Beats per minute
        key: Musical key (e.g., 'C major')
        chords: List of chord names
        description: User's description of desired audio
        bar_count: Number of bars (optional)
        time_sig: Time signature (default '4/4')

    Returns:
        Constructed prompt string
    """
    chord_str = ", ".join(chords) if chords else ""

    parts = [description]
    parts.append(f"{bpm} BPM in {key}")
    parts.append(f"{time_sig} time signature")

    if bar_count:
        parts.append(f"{bar_count} bars")

    if chord_str:
        parts.append(f"Chord progression: {chord_str}")

    return ". ".join(parts) + "."


async def call_lyria_api(prompt: str, negative_prompt: Optional[str] = None) -> str:
    """
    Call the Lyria 3 API via Gemini SDK to generate music.

    Args:
        prompt: The music description prompt
        negative_prompt: Ignored. Lyria 3 does not support negative prompts
            (per Google's docs); the field is kept on the request schema for
            backward compatibility but is not forwarded to the model.

    Returns:
        Base64-encoded WAV audio data

    Raises:
        HTTPException: If API call fails
    """
    client = get_lyria_client()

    logger.info(
        "Lyria call: model=%s prompt_prefix=%s", LYRIA_MODEL, prompt[:100],
        extra={"event_type": "lyria_request_start"},
    )

    try:
        response = await asyncio.wait_for(
            client.aio.models.generate_content(
                model=LYRIA_MODEL,
                contents=prompt,
                config=types.GenerateContentConfig(
                    response_modalities=["AUDIO"],
                ),
            ),
            timeout=180,  # 3 minute timeout
        )
    except asyncio.TimeoutError:
        logger.error("Lyria API timeout (180s)", extra={"event_type": "lyria_timeout"})
        raise HTTPException(status_code=504, detail="Lyria API request timed out")
    except Exception as e:
        error_message = str(e)
        logger.error(
            "Lyria API error %s: %s", type(e).__name__, error_message,
            extra={"event_type": "lyria_error"},
        )

        if "API key" in error_message or "authentication" in error_message.lower():
            raise HTTPException(status_code=401, detail="Lyria API authentication failed")
        if "quota" in error_message.lower() or "rate" in error_message.lower():
            raise HTTPException(status_code=429, detail="Lyria API rate limit exceeded")
        if "invalid" in error_message.lower() or "400" in error_message:
            raise HTTPException(status_code=400, detail=f"Invalid request to Lyria API: {error_message}")

        raise HTTPException(
            status_code=502,
            detail=f"Lyria API error: {error_message}"
        )

    # Extract audio content from Gemini response
    if not response.candidates:
        raise HTTPException(status_code=502, detail="Lyria API returned no candidates")

    candidate = response.candidates[0]
    if not hasattr(candidate, 'content') or not candidate.content or not candidate.content.parts:
        raise HTTPException(status_code=502, detail="Lyria API returned no audio content")

    # Find the audio part in the response
    for part in candidate.content.parts:
        if hasattr(part, 'inline_data') and part.inline_data:
            audio_data = part.inline_data.data
            if isinstance(audio_data, bytes):
                return base64.b64encode(audio_data).decode('utf-8')
            # Already base64-encoded string
            return audio_data

    raise HTTPException(status_code=502, detail="Lyria API returned no audio data in response")


@router.post("/v1/lyria/generate", response_model=LyriaMusicGenerationResponse)
async def lyria_music_generation_proxy(
    request: LyriaMusicGenerationRequest,
    claims: dict = Depends(get_current_user_claims),
    db: Session = Depends(get_db)
):
    """
    Proxy endpoint for Lyria 3 music generation.

    This endpoint:
    1. Verifies user authentication via Clerk JWT
    2. Gets or creates the user record
    3. Checks daily and monthly audio generation limits
    4. Builds a rich prompt from the musical parameters
    5. Forwards the request to Lyria 3 via Gemini API
    6. Tracks audio generation usage
    7. Returns the audio with usage metadata

    Required header:
        Authorization: Bearer <clerk_jwt_token>

    Request body:
        bpm: Beats per minute (60-200)
        key: Musical key (e.g., 'C major', 'A minor')
        chords: List of chord names (e.g., ['Cmaj7', 'Dm7', 'G7'])
        description: Description of desired audio
        bar_count: Optional number of bars
        time_sig: Optional time signature (default '4/4')
        negative_prompt: Optional description of what to avoid

    Returns:
        Base64-encoded WAV audio (30 seconds, 48kHz) + audio_usage_info

    Raises:
        401: Invalid or missing authentication
        429: Audio generation limit exceeded (daily or monthly)
        503: Gemini API key not configured
        502: Lyria API error
    """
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

    # 2. Reserve audio generation slot (atomic check + increment)
    # This prevents race conditions by reserving BEFORE calling the API
    def reserve_generation():
        return audio_usage_service.reserve_audio_generation(db, user)

    success, result = await asyncio.to_thread(reserve_generation)

    if not success:
        # result contains the error detail dict
        raise HTTPException(status_code=429, detail=result)

    # result is the tier on success
    tier = result

    # 3. Build prompt
    prompt = build_lyria_prompt(
        bpm=request.bpm,
        key=request.key,
        chords=request.chords,
        description=request.description,
        bar_count=request.bar_count,
        time_sig=request.time_sig or "4/4"
    )

    logger.info(
        "Lyria generation start for user %s", clerk_user_id,
        extra={"event_type": "lyria_generation_start", "user_id": clerk_user_id},
    )

    try:
        # 4. Call Lyria API (usage already reserved atomically in step 2)
        audio_content = await call_lyria_api(prompt, request.negative_prompt)

        # 5. Get updated usage info (usage was recorded in reserve_audio_generation)
        def get_usage_info():
            return audio_usage_service.get_user_audio_usage_info(db, user)

        usage_info = await asyncio.to_thread(get_usage_info)

        # 6. Return response
        return LyriaMusicGenerationResponse(
            audio_content=audio_content,
            mime_type="audio/wav",
            duration_seconds=30,
            sample_rate=48000,
            prompt_used=prompt,
            audio_usage_info=AudioUsageInfo(**usage_info)
        )

    except HTTPException:
        raise
    except Exception as e:
        logger.exception(
            "Lyria unexpected error %s: %s", type(e).__name__, e,
            extra={"event_type": "lyria_unexpected_error"},
        )
        # Generic client message — full details are in the server log above;
        # str(e) on an unexpected error can carry internal detail (W5.2).
        raise HTTPException(
            status_code=500,
            detail="Failed to generate audio.",
        )
