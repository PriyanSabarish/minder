"""Saaras v4 STT and Mayura v1 parallel 3-script comparison routes."""

from __future__ import annotations

import json

from fastapi import APIRouter, Depends, File, Form, UploadFile

from app.dependencies import get_speech_service, get_store
from app.schemas import (
    STTResponse,
    SaarasMode,
    ScriptCompareRequest,
    ScriptCompareResponse,
)
from app.services.speech import SpeechService, normalize_audio_mime_type
from app.services.store import SQLiteStore

router = APIRouter(prefix="/api", tags=["speech"])


def _parse_keyterms_form(raw: str | None) -> list[str]:
    if not raw or not raw.strip():
        return []
    text = raw.strip()
    if text.startswith("["):
        try:
            parsed = json.loads(text)
            if isinstance(parsed, list):
                return [str(item).strip() for item in parsed if str(item).strip()]
        except json.JSONDecodeError:
            pass
    return [part.strip() for part in text.split(",") if part.strip()]


@router.post("/stt", response_model=STTResponse)
async def transcribe_audio(
    file: UploadFile = File(...),
    mode: SaarasMode = Form(default="codemix"),
    language_code: str | None = Form(default=None),
    keyterms: str | None = Form(default=None),
    include_task_keyterms: bool = Form(default=True),
    service: SpeechService = Depends(get_speech_service),
    store: SQLiteStore = Depends(get_store),
) -> STTResponse:
    """Transcribe browser audio via saaras:v4 (codemix + up to 50 dynamic keyterms)."""
    audio_bytes = await file.read()
    explicit_terms = _parse_keyterms_form(keyterms)
    dynamic_terms = store.get_dynamic_keyterms() if include_task_keyterms else []

    return await service.transcribe_audio(
        audio_bytes=audio_bytes,
        filename=file.filename or "recording.webm",
        content_type=normalize_audio_mime_type(file.content_type),
        mode=mode,
        language_code=language_code,
        keyterms=explicit_terms,
        dynamic_keyterms=dynamic_terms,
    )


@router.post("/script/compare", response_model=ScriptCompareResponse)
async def compare_scripts(
    req: ScriptCompareRequest,
    service: SpeechService = Depends(get_speech_service),
) -> ScriptCompareResponse:
    """Run Mayura v1 concurrently across roman, fully-native, and spoken-form-in-native."""
    return await service.compare_scripts(req)
