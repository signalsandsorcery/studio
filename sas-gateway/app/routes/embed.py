"""
Text-embedding endpoint for semantic patch search.

POST /v1/embed/text maps free-text queries into the CLAP joint text/audio space the
patch index pack was built in. The client does the actual ranking locally (cosine
over its installed index pack); this endpoint exists solely so the Electron app
never has to bundle an ML runtime.

Runtime: `tokenizers` + `onnxruntime` over the fp32 text-tower export from
sas-patch-service (exact parity with the index's torch reference, ~6 ms/query CPU).
No torch, no GPU. The endpoint is inert (503) until EMBED_MODEL_PATH and
EMBED_TOKENIZER_PATH are configured.
"""
import asyncio
import logging
import threading
from typing import List

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from app.auth import get_current_user_claims
from app.config import settings

logger = logging.getLogger(__name__)

router = APIRouter()

MAX_TEXT_CHARS = 500
MAX_TOKENS = 77  # CLAP's RoBERTa text tower context (matches index-build tokenization)

_runtime_lock = threading.Lock()
_runtime = None  # (session, tokenizer) once loaded


def get_embed_runtime():
    """Lazily load the ONNX session + tokenizer; raise 503 when not configured.

    Mirrors the get_gemini_client() pattern: configuration absence is a service
    state, not a request error.
    """
    global _runtime
    if _runtime is not None:
        return _runtime
    with _runtime_lock:
        if _runtime is not None:
            return _runtime
        if not settings.embed_model_path or not settings.embed_tokenizer_path:
            raise HTTPException(
                status_code=503,
                detail="Text embedding is not configured (EMBED_MODEL_PATH / EMBED_TOKENIZER_PATH)",
            )
        try:
            import numpy as np  # noqa: F401 — fail here, not mid-request
            import onnxruntime
            from tokenizers import Tokenizer

            session = onnxruntime.InferenceSession(
                settings.embed_model_path, providers=["CPUExecutionProvider"]
            )
            tokenizer = Tokenizer.from_file(settings.embed_tokenizer_path)
            # RoBERTa: pad token '<pad>' id 1. Pad within batch, truncate at the
            # tower's context length — identical to how index queries were embedded.
            tokenizer.enable_padding(pad_id=1, pad_token="<pad>")
            tokenizer.enable_truncation(max_length=MAX_TOKENS)
            _runtime = (session, tokenizer)
            logger.info(
                "embed runtime loaded",
                extra={"event_type": "embed_runtime_loaded", "model": settings.embed_model_id},
            )
        except HTTPException:
            raise
        except Exception as e:
            logger.error(
                "embed runtime failed to load: %s", e,
                extra={"event_type": "embed_runtime_load_failed"},
            )
            raise HTTPException(status_code=503, detail="Text embedding runtime unavailable")
    return _runtime


class EmbedTextRequest(BaseModel):
    texts: List[str] = Field(..., min_length=1, max_length=16)


class EmbedTextResponse(BaseModel):
    model: str
    dims: int
    vectors: List[List[float]]


@router.post("/v1/embed/text", response_model=EmbedTextResponse)
async def embed_text(
    request: EmbedTextRequest,
    claims: dict = Depends(get_current_user_claims),
):
    """Embed query texts into the patch-index vector space (L2-normalized)."""
    for t in request.texts:
        if not t.strip():
            raise HTTPException(status_code=400, detail="Empty text")
        if len(t) > MAX_TEXT_CHARS:
            raise HTTPException(
                status_code=400, detail=f"Text too long (max {MAX_TEXT_CHARS} chars)"
            )

    session, tokenizer = get_embed_runtime()

    def run() -> List[List[float]]:
        import numpy as np

        encodings = tokenizer.encode_batch(request.texts)
        input_ids = np.asarray([e.ids for e in encodings], dtype=np.int64)
        attention_mask = np.asarray([e.attention_mask for e in encodings], dtype=np.int64)
        out = session.run(None, {"input_ids": input_ids, "attention_mask": attention_mask})[0]
        return [[float(x) for x in row] for row in out]

    vectors = await asyncio.to_thread(run)
    return EmbedTextResponse(
        model=settings.embed_model_id,
        dims=len(vectors[0]) if vectors else 0,
        vectors=vectors,
    )
