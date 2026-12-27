"""Saaras v4 STT (codemix + dynamic keyterms) and Mayura v1 parallel 3-script comparator."""

from __future__ import annotations

import asyncio
import time
from typing import Any

from sarvamai import AsyncSarvamAI

from app.config import Settings
from app.errors import SarvamUpstreamError, translate_sarvam_error
from app.schemas import (
    MAYURA_MODEL,
    SAARAS_MAX_KEYTERMS,
    SAARAS_MODEL,
    MayuraOutputScript,
    STTResponse,
    SaarasMode,
    ScriptCompareRequest,
    ScriptCompareResponse,
    ScriptVariantResult,
)

MAYURA_OUTPUT_SCRIPTS: tuple[MayuraOutputScript, ...] = (
    "roman",
    "fully-native",
    "spoken-form-in-native",
)


def normalize_audio_mime_type(content_type: str | None) -> str:
    """Strip codec parameters (e.g. ';codecs=opus') rejected by Saaras v4."""
    return (content_type or "audio/webm").split(";", 1)[0].strip().lower() or "audio/webm"


def merge_keyterms(
    explicit_keyterms: list[str] | None,
    dynamic_keyterms: list[str] | None = None,
    *,
    max_items: int = SAARAS_MAX_KEYTERMS,
) -> list[str]:
    """Deduplicate and cap keyterms to Saaras v4's 50-item limit."""
    merged: list[str] = []
    seen: set[str] = set()
    for source in (explicit_keyterms or [], dynamic_keyterms or []):
        for term in source:
            cleaned = term.strip()
            if not cleaned:
                continue
            key = cleaned.lower()
            if key not in seen:
                seen.add(key)
                merged.append(cleaned)
                if len(merged) >= max_items:
                    return merged
    return merged


class SpeechService:
    """Async wrapper over saaras:v4 STT and mayura:v1 3-script translation."""

    def __init__(self, settings: Settings, *, client: Any | None = None) -> None:
        self._settings = settings
        self._injected_client = client
        self._cached_client: Any | None = None

    def _get_client(self) -> Any:
        if self._injected_client is not None:
            return self._injected_client
        if self._cached_client is not None:
            return self._cached_client
        if not self._settings.sarvam_api_key:
            raise SarvamUpstreamError(
                status_code=403,
                code="invalid_api_key_error",
                message="SARVAM_API_KEY is not configured on the backend.",
            )
        self._cached_client = AsyncSarvamAI(
            api_subscription_key=self._settings.sarvam_api_key,
            timeout=self._settings.speech_timeout_seconds,
        )
        return self._cached_client

    async def transcribe_audio(
        self,
        *,
        audio_bytes: bytes,
        filename: str,
        content_type: str | None = None,
        mode: SaarasMode = "codemix",
        language_code: str | None = None,
        keyterms: list[str] | None = None,
        dynamic_keyterms: list[str] | None = None,
    ) -> STTResponse:
        if not audio_bytes:
            raise SarvamUpstreamError(
                status_code=400,
                code="empty_audio_file",
                message="Uploaded audio file is empty.",
                param="file",
            )

        final_keyterms = merge_keyterms(keyterms, dynamic_keyterms)
        clean_mime = normalize_audio_mime_type(content_type)
        client = self._get_client()

        kwargs: dict[str, Any] = {
            "file": (
                filename or "recording.webm",
                audio_bytes,
                clean_mime,
            ),
            "model": SAARAS_MODEL,
            "mode": mode,
        }
        if language_code and language_code != "unknown":
            kwargs["language_code"] = language_code
        if final_keyterms:
            kwargs["keyterms"] = final_keyterms

        t0 = time.perf_counter()
        try:
            response = await client.speech_to_text.transcribe(**kwargs)
        except Exception as exc:
            raise translate_sarvam_error(exc) from exc
        latency_ms = round((time.perf_counter() - t0) * 1000, 1)

        lang_prob = getattr(response, "language_probability", None)
        return STTResponse(
            request_id=str(getattr(response, "request_id", "") or ""),
            transcript=str(getattr(response, "transcript", "") or "").strip(),
            language_code=str(getattr(response, "language_code", "unknown") or "unknown"),
            language_probability=float(lang_prob) if lang_prob is not None else None,
            mode=mode,
            keyterms_used=final_keyterms,
            latency_ms=latency_ms,
        )

    async def _translate_one(
        self,
        client: Any,
        req: ScriptCompareRequest,
        output_script: MayuraOutputScript,
    ) -> ScriptVariantResult:
        kwargs: dict[str, Any] = {
            "input": req.text,
            "source_language_code": req.source_language_code,
            "target_language_code": req.target_language_code,
            "mode": req.mode,
            "model": MAYURA_MODEL,
            "output_script": output_script,
            "numerals_format": req.numerals_format,
        }
        if req.speaker_gender:
            kwargs["speaker_gender"] = req.speaker_gender

        t0 = time.perf_counter()
        try:
            response = await client.text.translate(**kwargs)
        except Exception as exc:
            raise translate_sarvam_error(exc) from exc
        latency_ms = round((time.perf_counter() - t0) * 1000, 1)

        return ScriptVariantResult(
            output_script=output_script,
            translated_text=str(getattr(response, "translated_text", "") or "").strip(),
            request_id=str(getattr(response, "request_id", "") or ""),
            latency_ms=latency_ms,
        )

    async def compare_scripts(
        self, req: ScriptCompareRequest
    ) -> ScriptCompareResponse:
        client = self._get_client()
        t0 = time.perf_counter()
        results = await asyncio.gather(
            *(
                self._translate_one(client, req, script)
                for script in MAYURA_OUTPUT_SCRIPTS
            )
        )
        total_latency_ms = round((time.perf_counter() - t0) * 1000, 1)
        variants = {result.output_script: result for result in results}

        return ScriptCompareResponse(
            source_text=req.text,
            source_language_code=req.source_language_code,
            target_language_code=req.target_language_code,
            mode=req.mode,
            variants=variants,
            total_latency_ms=total_latency_ms,
        )
