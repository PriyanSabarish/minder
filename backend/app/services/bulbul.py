"""Bulbul v4 Pro TTS service: 12-tag linter, 500-char guard, disk+memory cache,
REST synthesis, HTTP streaming (x-tts-warnings), and parallel multi-take generation.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import os
import re
import time
import uuid
from collections import OrderedDict
from dataclasses import dataclass
from pathlib import Path
from typing import Any, AsyncIterator

import httpx
from sarvamai import AsyncSarvamAI

from app.config import Settings
from app.errors import SarvamUpstreamError, translate_sarvam_error
from app.schemas import (
    BULBUL_EMOTION_TAGS,
    BULBUL_MAX_CHARS,
    BULBUL_MODEL,
    BULBUL_SOUND_TAGS,
    TagLintIssue,
    TagLintResult,
    TTSRequest,
    TTSStreamRequest,
    TTSResponse,
    TTSTakesRequest,
    TTSTakesResponse,
)

_EMOTION_SET = frozenset(BULBUL_EMOTION_TAGS)
_SOUND_SET = frozenset(BULBUL_SOUND_TAGS)
_SOUND_LOWER_MAP = {tag.lower(): tag for tag in BULBUL_SOUND_TAGS}

_ANGLE_TAG_RE = re.compile(r"<(/?)([A-Za-z0-9_:-]+)(\s+[^>]*)?>")
_BRACKET_TAG_RE = re.compile(r"\[([^\]]+)\]")
_STAGE_DIR_RE = re.compile(
    r"\((?:whisper(?:ing|s)?|sigh(?:ing|s)?|laugh(?:ing|s)?|cry(?:ing|s)?|"
    r"cough(?:ing|s)?|shout(?:ing|s)?|angry|angrily|sad|sadly|happy|softly|"
    r"sarcastically|gasp(?:ing|s)?|chuckle(?:s|ing)?|pause)\)",
    re.IGNORECASE,
)
_MARKDOWN_RE = re.compile(r"(\*\*|__|`)")
_ELLIPSIS_RE = re.compile(r"\.{2,}|…")
_REPEATED_ELLIPSIS_RE = re.compile(r"(?:\.{2,}|…)(?:\s*(?:\.{2,}|…))+|\.{4,}")
_SENTENCE_SPLIT_RE = re.compile(r"[.!?।。\n]+")
_MEMORY_CACHE_MAX_ENTRIES = 64

_CODEC_CONTENT_TYPE: dict[str, str] = {
    "wav": "audio/wav",
    "mp3": "audio/mpeg",
    "aac": "audio/aac",
    "flac": "audio/flac",
    "opus": "audio/opus",
    "linear16": "audio/L16",
    "mulaw": "audio/basic",
    "alaw": "audio/alaw",
}


def lint_bulbul_script(text: str, *, max_chars: int = BULBUL_MAX_CHARS) -> TagLintResult:
    """Validate text against official bulbul:v4-pro 12-tag & 500-char rules."""
    issues: list[TagLintIssue] = []
    emotion_tags_found: list[str] = []
    sound_tags_found: list[str] = []
    open_emotions: list[str] = []

    char_count = len(text)
    if char_count == 0 or not text.strip():
        issues.append(
            TagLintIssue(
                severity="error",
                code="empty_text",
                message="Script text is empty.",
            )
        )
    elif char_count > max_chars:
        issues.append(
            TagLintIssue(
                severity="error",
                code="text_too_long",
                message=(
                    f"Script is {char_count} characters, exceeding the {max_chars}-character "
                    "bulbul:v4-pro limit (tags included)."
                ),
            )
        )

    # 1. Inspect <...> angle-bracket tags
    for match in _ANGLE_TAG_RE.finditer(text):
        full_token = match.group(0)
        is_closing = bool(match.group(1))
        name = match.group(2)
        attrs = (match.group(3) or "").strip()
        lower_name = name.lower()

        if attrs:
            issues.append(
                TagLintIssue(
                    severity="error",
                    code="unsupported_markup",
                    message=(
                        f"Tag '{full_token}' has attributes (SSML/HTML); "
                        "use only the 12 official Bulbul tags."
                    ),
                    token=full_token,
                )
            )
            continue

        if lower_name in _EMOTION_SET:
            if name != lower_name:
                expected = f"</{lower_name}>" if is_closing else f"<{lower_name}>"
                issues.append(
                    TagLintIssue(
                        severity="error",
                        code="tag_case_mismatch",
                        message=(
                            f"Emotion tag '{full_token}' must be lowercase ('{expected}')."
                        ),
                        token=full_token,
                    )
                )
            elif is_closing:
                if lower_name in open_emotions:
                    open_emotions.remove(lower_name)
                else:
                    issues.append(
                        TagLintIssue(
                            severity="warning",
                            code="unmatched_closing_tag",
                            message=(
                                f"Closing tag '{full_token}' has no matching opening "
                                f"'<{lower_name}>' tag."
                            ),
                            token=full_token,
                        )
                    )
            else:
                emotion_tags_found.append(full_token)
                open_emotions.append(lower_name)
        else:
            issues.append(
                TagLintIssue(
                    severity="error",
                    code="unsupported_emotion_tag",
                    message=(
                        f"Tag '{full_token}' is not one of the 8 supported emotion tags "
                        "and may be read aloud or cause warnings."
                    ),
                    token=full_token,
                )
            )

    # 2. Inspect [...] square-bracket tags
    for match in _BRACKET_TAG_RE.finditer(text):
        full_token = match.group(0)
        inner = match.group(1).strip()

        if inner.startswith("/"):
            issues.append(
                TagLintIssue(
                    severity="error",
                    code="closed_sound_tag",
                    message=(
                        f"Sound tag '{full_token}' must never be closed; "
                        "closed sound tags are read aloud as words."
                    ),
                    token=full_token,
                )
            )
        elif inner in _SOUND_SET:
            sound_tags_found.append(full_token)
        elif inner.lower() in _SOUND_LOWER_MAP:
            canonical = _SOUND_LOWER_MAP[inner.lower()]
            issues.append(
                TagLintIssue(
                    severity="error",
                    code="tag_case_mismatch",
                    message=(
                        f"Sound tag '{full_token}' must be uppercase ('[{canonical}]')."
                    ),
                    token=full_token,
                )
            )
        else:
            issues.append(
                TagLintIssue(
                    severity="error",
                    code="unsupported_sound_tag",
                    message=(
                        f"Sound tag '{full_token}' is unsupported and will be read aloud. "
                        "Allowed: [LAUGH], [CRY], [SIGH], [COUGH]."
                    ),
                    token=full_token,
                )
            )

    # 3. Parenthetical stage directions & Markdown warnings
    for match in _STAGE_DIR_RE.finditer(text):
        issues.append(
            TagLintIssue(
                severity="warning",
                code="stage_direction_markup",
                message=(
                    f"Parenthetical '{match.group(0)}' will be spoken aloud; "
                    "use one of the 12 official tags instead."
                ),
                token=match.group(0),
            )
        )

    if _MARKDOWN_RE.search(text):
        issues.append(
            TagLintIssue(
                severity="warning",
                code="markdown_markup",
                message="Markdown formatting characters (**, __, `) should not be sent to Bulbul.",
            )
        )

    # 4. Per-sentence density check (docs: at most 1 emotion & 1-2 sounds per sentence)
    # Treat ellipsis ('...') as a hesitation pause rather than a sentence boundary.
    text_for_sentences = _ELLIPSIS_RE.sub(" ", text)
    for sentence in _SENTENCE_SPLIT_RE.split(text_for_sentences):
        if not sentence.strip():
            continue
        sent_emotions = [
            m.group(0)
            for m in _ANGLE_TAG_RE.finditer(sentence)
            if not m.group(1) and not (m.group(3) or "").strip() and m.group(2) in _EMOTION_SET
        ]
        sent_sounds = [
            m.group(0)
            for m in _BRACKET_TAG_RE.finditer(sentence)
            if m.group(1).strip() in _SOUND_SET
        ]
        if len(sent_emotions) > 1:
            issues.append(
                TagLintIssue(
                    severity="warning",
                    code="too_many_emotions_per_sentence",
                    message=(
                        "Use at most one emotion tag per sentence for reliable delivery."
                    ),
                )
            )
        if len(sent_sounds) > 2:
            issues.append(
                TagLintIssue(
                    severity="warning",
                    code="too_many_sounds_per_sentence",
                    message="Use at most two sound tags per sentence.",
                )
            )

    # 5. <whisper> multi-sentence fade warning
    whisper_idx = text.find("<whisper>")
    if whisper_idx != -1:
        after_whisper = text[whisper_idx + len("<whisper>") :]
        close_idx = after_whisper.find("</whisper>")
        whisper_span = after_whisper[:close_idx] if close_idx != -1 else after_whisper
        cleaned_span = _ELLIPSIS_RE.sub(
            " ", _ANGLE_TAG_RE.sub("", _BRACKET_TAG_RE.sub("", whisper_span))
        )
        whisper_sentences = [
            s.strip()
            for s in _SENTENCE_SPLIT_RE.split(cleaned_span)
            if s.strip()
        ]
        if len(whisper_sentences) > 1:
            issues.append(
                TagLintIssue(
                    severity="warning",
                    code="whisper_fade_risk",
                    message=(
                        "<whisper> fades across multiple sentences; send one sentence per "
                        "request for strongest whisper clarity."
                    ),
                    token="<whisper>",
                )
            )

    # 6. Verify spoken words remain after stripping tags (tag-only text causes 400)
    without_tags = _BRACKET_TAG_RE.sub("", _ANGLE_TAG_RE.sub("", text))
    spoken_text_present = bool(re.search(r"\w", without_tags, re.UNICODE))
    if char_count > 0 and not spoken_text_present:
        issues.append(
            TagLintIssue(
                severity="error",
                code="no_spoken_text",
                message="Script contains only tags/punctuation with no spoken words.",
            )
        )

    sanitized = _sanitize_bulbul_text(text, max_chars=max_chars)
    valid = not any(issue.severity == "error" for issue in issues)

    return TagLintResult(
        valid=valid,
        char_count=char_count,
        max_chars=max_chars,
        spoken_text_present=spoken_text_present,
        emotion_tags_found=emotion_tags_found,
        sound_tags_found=sound_tags_found,
        issues=issues,
        sanitized_text=sanitized,
    )


def _sanitize_bulbul_text(text: str, *, max_chars: int = BULBUL_MAX_CHARS) -> str:
    """Normalize valid tags, drop invalid tags/markdown, and safely clamp length."""

    def _clean_angle(match: re.Match[str]) -> str:
        is_closing = bool(match.group(1))
        name = match.group(2).lower()
        attrs = (match.group(3) or "").strip()
        if not attrs and name in _EMOTION_SET:
            return f"</{name}>" if is_closing else f"<{name}>"
        return ""

    def _clean_bracket(match: re.Match[str]) -> str:
        inner = match.group(1).strip()
        if inner.startswith("/"):
            return ""
        canonical = _SOUND_LOWER_MAP.get(inner.lower())
        return f"[{canonical}]" if canonical else ""

    cleaned = _ANGLE_TAG_RE.sub(_clean_angle, text)
    cleaned = _BRACKET_TAG_RE.sub(_clean_bracket, cleaned)
    cleaned = _STAGE_DIR_RE.sub("", cleaned)
    cleaned = _MARKDOWN_RE.sub("", cleaned)
    cleaned = _REPEATED_ELLIPSIS_RE.sub("...", cleaned)
    cleaned = re.sub(r"[ \t]{2,}", " ", cleaned).strip()

    if len(cleaned) <= max_chars:
        return cleaned

    # Clamp cleanly on word boundary without leaving a truncated tag fragment
    truncated = cleaned[:max_chars].rstrip()
    last_space = truncated.rfind(" ")
    if last_space > max_chars // 2:
        truncated = truncated[:last_space].rstrip()
    # Strip any trailing incomplete < or [ tag
    truncated = re.sub(r"[<\[][^>\]]*$", "", truncated).rstrip()
    return truncated


@dataclass
class _CachedClip:
    audio_bytes: bytes
    content_type: str
    request_id: str
    warnings: list[str]
    latency_ms: float
    speaker: str
    language_code: str


class BulbulService:
    """Async wrapper over bulbul:v4-pro REST, HTTP stream, and parallel takes."""

    def __init__(
        self,
        settings: Settings,
        *,
        client: Any | None = None,
        http_client_factory: Any | None = None,
        max_memory_entries: int = _MEMORY_CACHE_MAX_ENTRIES,
    ) -> None:
        self._settings = settings
        self._injected_client = client
        self._cached_client: Any | None = None
        self._http_client_factory = http_client_factory
        self._max_memory_entries = max(1, max_memory_entries)
        self._memory_cache: OrderedDict[str, _CachedClip] = OrderedDict()
        self._take_counters: dict[str, int] = {}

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
            timeout=self._settings.bulbul_timeout_seconds,
        )
        return self._cached_client

    @staticmethod
    def build_cache_key(req: TTSRequest) -> str:
        payload = {
            "model": BULBUL_MODEL,
            "text": req.text,
            "language_code": req.language_code,
            "speaker": req.speaker,
            "pace": req.pace,
            "pitch": req.pitch,
            "loudness": req.loudness,
            "speech_sample_rate": req.speech_sample_rate,
            "output_audio_codec": req.output_audio_codec,
            "dict_id": req.dict_id,
        }
        canonical = json.dumps(payload, sort_keys=True, ensure_ascii=False)
        return hashlib.sha256(canonical.encode("utf-8")).hexdigest()

    def _disk_paths(self, key: str, codec: str) -> tuple[Path, Path]:
        cache_dir = self._settings.audio_cache_dir
        cache_dir.mkdir(parents=True, exist_ok=True)
        return cache_dir / f"{key}.{codec}", cache_dir / f"{key}.meta.json"

    def _put_memory(self, key: str, clip: _CachedClip) -> None:
        self._memory_cache[key] = clip
        self._memory_cache.move_to_end(key)
        while len(self._memory_cache) > self._max_memory_entries:
            self._memory_cache.popitem(last=False)

    def _read_cache(self, key: str, codec: str) -> _CachedClip | None:
        if key in self._memory_cache:
            self._memory_cache.move_to_end(key)
            return self._memory_cache[key]
        audio_path, meta_path = self._disk_paths(key, codec)
        if audio_path.exists() and meta_path.exists():
            try:
                meta = json.loads(meta_path.read_text(encoding="utf-8"))
                clip = _CachedClip(
                    audio_bytes=audio_path.read_bytes(),
                    content_type=meta.get(
                        "content_type",
                        _CODEC_CONTENT_TYPE.get(codec, "audio/wav"),
                    ),
                    request_id=meta.get("request_id", ""),
                    warnings=list(meta.get("warnings") or []),
                    latency_ms=float(meta.get("latency_ms", 0.0)),
                    speaker=meta.get("speaker", ""),
                    language_code=meta.get("language_code", "en-IN"),
                )
                self._put_memory(key, clip)
                return clip
            except (OSError, json.JSONDecodeError, ValueError):
                return None
        return None

    def _write_cache(self, key: str, codec: str, clip: _CachedClip) -> None:
        self._put_memory(key, clip)
        audio_path, meta_path = self._disk_paths(key, codec)
        nonce = uuid.uuid4().hex[:8]
        tmp_audio = audio_path.with_name(f"{audio_path.name}.{nonce}.tmp")
        tmp_meta = meta_path.with_name(f"{meta_path.name}.{nonce}.tmp")
        meta_payload = {
            "content_type": clip.content_type,
            "request_id": clip.request_id,
            "warnings": clip.warnings,
            "latency_ms": clip.latency_ms,
            "speaker": clip.speaker,
            "language_code": clip.language_code,
        }
        try:
            tmp_audio.write_bytes(clip.audio_bytes)
            os.replace(tmp_audio, audio_path)
            tmp_meta.write_text(
                json.dumps(meta_payload, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
            os.replace(tmp_meta, meta_path)
        finally:
            for tmp in (tmp_audio, tmp_meta):
                if tmp.exists():
                    try:
                        tmp.unlink()
                    except OSError:
                        pass

    @staticmethod
    def _normalize_warnings(raw_warnings: Any) -> list[str]:
        if not raw_warnings:
            return []
        if isinstance(raw_warnings, list):
            return [str(w) for w in raw_warnings]
        return [str(raw_warnings)]

    @staticmethod
    def _build_sarvam_kwargs(req: TTSRequest | TTSStreamRequest) -> dict[str, Any]:
        """Build kwargs containing ONLY bulbul:v4-pro supported parameters.

        Deliberately omits temperature, enable_preprocessing, enable_cached_responses.
        """
        kwargs: dict[str, Any] = {
            "text": req.text,
            "language_code": req.language_code,
            "model": BULBUL_MODEL,
            "speaker": req.speaker,
            "pace": req.pace,
            "pitch": req.pitch,
            "loudness": req.loudness,
            "speech_sample_rate": req.speech_sample_rate,
            "output_audio_codec": req.output_audio_codec,
        }
        if req.dict_id:
            kwargs["dict_id"] = req.dict_id
        return kwargs

    async def synthesize(
        self,
        req: TTSRequest,
        *,
        take_number: int | None = None,
        write_cache: bool = True,
    ) -> TTSResponse:
        lint = lint_bulbul_script(req.text)
        if not lint.spoken_text_present:
            raise SarvamUpstreamError(
                status_code=400,
                code="invalid_request_error",
                message="Script contains only tags with no spoken words.",
                param="text",
            )

        cache_key = self.build_cache_key(req)
        if not req.force_new_take:
            cached = self._read_cache(cache_key, req.output_audio_codec)
            if cached is not None:
                return TTSResponse(
                    audio_base64=base64.b64encode(cached.audio_bytes).decode("ascii"),
                    content_type=cached.content_type,
                    request_id=cached.request_id,
                    warnings=cached.warnings,
                    latency_ms=0.0,
                    cached=True,
                    take_number=take_number or self._take_counters.get(cache_key, 1),
                    speaker=req.speaker,
                    language_code=req.language_code,
                    lint=lint,
                )

        client = self._get_client()
        kwargs = self._build_sarvam_kwargs(req)
        t0 = time.perf_counter()
        try:
            response = await client.text_to_speech.convert(**kwargs)
        except Exception as exc:
            raise translate_sarvam_error(exc) from exc
        latency_ms = round((time.perf_counter() - t0) * 1000, 1)

        audios = getattr(response, "audios", None) or []
        if not audios:
            raise SarvamUpstreamError(
                status_code=502,
                code="empty_audio_response",
                message="bulbul:v4-pro returned an empty audios array.",
                request_id=getattr(response, "request_id", None),
            )

        audio_b64 = audios[0]
        audio_bytes = base64.b64decode(audio_b64)
        content_type = _CODEC_CONTENT_TYPE.get(req.output_audio_codec, "audio/wav")
        request_id = str(getattr(response, "request_id", "") or "")
        warnings = self._normalize_warnings(getattr(response, "warnings", None))

        next_take = take_number
        if next_take is None:
            next_take = self._take_counters.get(cache_key, 0) + 1
        self._take_counters[cache_key] = max(
            self._take_counters.get(cache_key, 0), next_take
        )

        if write_cache:
            clip = _CachedClip(
                audio_bytes=audio_bytes,
                content_type=content_type,
                request_id=request_id,
                warnings=warnings,
                latency_ms=latency_ms,
                speaker=req.speaker,
                language_code=req.language_code,
            )
            self._write_cache(cache_key, req.output_audio_codec, clip)

        return TTSResponse(
            audio_base64=audio_b64,
            content_type=content_type,
            request_id=request_id,
            warnings=warnings,
            latency_ms=latency_ms,
            cached=False,
            take_number=next_take,
            speaker=req.speaker,
            language_code=req.language_code,
            lint=lint,
        )

    async def synthesize_takes(self, req: TTSTakesRequest) -> TTSTakesResponse:
        lint = lint_bulbul_script(req.text)
        if not lint.spoken_text_present:
            raise SarvamUpstreamError(
                status_code=400,
                code="invalid_request_error",
                message="Script contains only tags with no spoken words.",
                param="text",
            )

        single_req = TTSRequest(
            text=req.text,
            language_code=req.language_code,
            speaker=req.speaker,
            pace=req.pace,
            pitch=req.pitch,
            loudness=req.loudness,
            speech_sample_rate=req.speech_sample_rate,
            output_audio_codec=req.output_audio_codec,
            dict_id=req.dict_id,
            force_new_take=True,
        )

        t0 = time.perf_counter()
        # Only take 1 persists to the shared cache key to avoid concurrent disk races
        takes = await asyncio.gather(
            *(
                self.synthesize(
                    single_req,
                    take_number=i + 1,
                    write_cache=(i == 0),
                )
                for i in range(req.num_takes)
            )
        )
        total_latency_ms = round((time.perf_counter() - t0) * 1000, 1)
        return TTSTakesResponse(
            takes=list(takes),
            total_latency_ms=total_latency_ms,
            lint=lint,
        )

    async def open_stream(
        self, req: TTSStreamRequest
    ) -> tuple[AsyncIterator[bytes], str, str | None]:
        """Open bulbul:v4-pro HTTP stream, returning (chunk_iter, content_type, x-tts-warnings)."""
        if not self._settings.streaming_enabled:
            raise SarvamUpstreamError(
                status_code=400,
                code="streaming_disabled",
                message="Bulbul HTTP streaming is disabled in backend configuration.",
            )

        lint = lint_bulbul_script(req.text)
        if not lint.spoken_text_present:
            raise SarvamUpstreamError(
                status_code=400,
                code="invalid_request_error",
                message="Script contains only tags with no spoken words.",
                param="text",
            )

        if not self._settings.sarvam_api_key and self._http_client_factory is None:
            raise SarvamUpstreamError(
                status_code=403,
                code="invalid_api_key_error",
                message="SARVAM_API_KEY is not configured on the backend.",
            )

        payload = self._build_sarvam_kwargs(req)
        headers = {
            "api-subscription-key": self._settings.sarvam_api_key,
            "Content-Type": "application/json",
        }
        url = f"{self._settings.sarvam_base_url}/text-to-speech/stream"

        http_client: httpx.AsyncClient = (
            self._http_client_factory()
            if self._http_client_factory is not None
            else httpx.AsyncClient(timeout=self._settings.bulbul_timeout_seconds)
        )

        try:
            stream_cm = http_client.stream("POST", url, headers=headers, json=payload)
            response = await stream_cm.__aenter__()
        except Exception as exc:
            await http_client.aclose()
            raise translate_sarvam_error(exc) from exc

        if response.status_code != 200:
            try:
                await response.aread()
                http_err = httpx.HTTPStatusError(
                    f"HTTP {response.status_code}",
                    request=response.request,
                    response=response,
                )
                raise translate_sarvam_error(http_err)
            finally:
                await stream_cm.__aexit__(None, None, None)
                await http_client.aclose()

        content_type = response.headers.get("content-type") or _CODEC_CONTENT_TYPE.get(
            req.output_audio_codec, "audio/mpeg"
        )
        x_tts_warnings = response.headers.get("x-tts-warnings")

        async def _iter_chunks() -> AsyncIterator[bytes]:
            try:
                async for chunk in response.aiter_bytes():
                    if chunk:
                        yield chunk
            finally:
                await stream_cm.__aexit__(None, None, None)
                await http_client.aclose()

        return _iter_chunks(), content_type, x_tts_warnings
