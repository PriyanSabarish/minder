"""Bulbul v4 Pro TTS routes: cached REST, HTTP streaming, parallel multi-take, and linter."""

from __future__ import annotations

from fastapi import APIRouter, Depends
from fastapi.responses import StreamingResponse

from app.dependencies import get_bulbul_service
from app.schemas import (
    BULBUL_EMOTION_TAGS,
    BULBUL_PRO_SPEAKER_GROUPS,
    BULBUL_SOUND_TAGS,
    LintScriptRequest,
    TTSRequest,
    TTSResponse,
    TTSStreamRequest,
    TTSTakesRequest,
    TTSTakesResponse,
    TagLintResult,
)
from app.services.bulbul import BulbulService, lint_bulbul_script

router = APIRouter(prefix="/api/tts", tags=["tts"])


@router.post("", response_model=TTSResponse)
async def synthesize_tts(
    req: TTSRequest,
    service: BulbulService = Depends(get_bulbul_service),
) -> TTSResponse:
    """Primary cached bulbul:v4-pro REST synthesis returning audio + request_id + warnings."""
    return await service.synthesize(req)


@router.post("/stream")
async def stream_tts(
    req: TTSStreamRequest,
    service: BulbulService = Depends(get_bulbul_service),
) -> StreamingResponse:
    """HTTP streaming bulbul:v4-pro synthesis (audio/mpeg), forwarding x-tts-warnings."""
    chunk_iter, content_type, x_tts_warnings = await service.open_stream(req)
    headers: dict[str, str] = {"Cache-Control": "no-store"}
    if x_tts_warnings:
        headers["x-tts-warnings"] = x_tts_warnings
    return StreamingResponse(
        chunk_iter,
        media_type=content_type,
        headers=headers,
    )


@router.post("/takes", response_model=TTSTakesResponse)
async def synthesize_takes(
    req: TTSTakesRequest,
    service: BulbulService = Depends(get_bulbul_service),
) -> TTSTakesResponse:
    """Generate 2-3 concurrent bulbul:v4-pro takes via asyncio.gather."""
    return await service.synthesize_takes(req)


@router.post("/lint", response_model=TagLintResult)
async def lint_script(req: LintScriptRequest) -> TagLintResult:
    """Validate a bulbul:v4-pro script against the 12-tag & 500-char rules."""
    return lint_bulbul_script(req.text)


@router.get("/voices")
async def list_voices() -> dict[str, object]:
    """Return official grouped bulbul:v4-pro speakers and the 12 allowed tags."""
    return {
        "speaker_groups": {
            group: list(voices) for group, voices in BULBUL_PRO_SPEAKER_GROUPS.items()
        },
        "emotion_tags": [f"<{tag}>" for tag in BULBUL_EMOTION_TAGS],
        "sound_tags": [f"[{tag}]" for tag in BULBUL_SOUND_TAGS],
    }
