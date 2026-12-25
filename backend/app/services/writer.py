"""Sarvam 105B Conversational service: tagged roast writer, 60s smallest step,
and natural-language reminder parser.

Uses model='sarvam-105b-conversations' on /v2/chat/completions with explicit
max_tokens and n=1 (reasoning always off).
"""

from __future__ import annotations

import json
import re
import time
from typing import Any

from sarvamai import AsyncSarvamAI

from app.config import Settings
from app.errors import SarvamUpstreamError, translate_sarvam_error
from app.schemas import (
    CHAT_MODEL,
    WRITER_MAX_CHARS,
    ParseReminderRequest,
    ParseReminderResponse,
    RoastRequest,
    RoastResponse,
    StepRequest,
    StepResponse,
)
from app.services.bulbul import lint_bulbul_script

_VOICE_PACK_STYLE: dict[str, str] = {
    "deadpan_en": "Deadpan, witty Indian-English friend who calls out excuses cleanly.",
    "hinglish_drama": (
        "Expressive dramatic Hinglish friend/mom energy mixing Hindi and English naturally."
    ),
    "tanglish_banter": (
        "Warm, cheeky Tanglish friend mixing Tamil and English naturally."
    ),
    "gentle_only": "Warm, calm, encouraging friend who never mocks or shames.",
}

_JSON_FENCE_RE = re.compile(r"^```(?:json)?\s*|\s*```$", re.IGNORECASE)


def _extract_json_object(raw_text: str) -> dict[str, Any]:
    cleaned = _JSON_FENCE_RE.sub("", raw_text.strip()).strip()
    try:
        parsed = json.loads(cleaned)
        if isinstance(parsed, dict):
            return parsed
    except json.JSONDecodeError:
        pass
    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start != -1 and end > start:
        try:
            parsed = json.loads(cleaned[start : end + 1])
            if isinstance(parsed, dict):
                return parsed
        except json.JSONDecodeError:
            pass
    return {}


class WriterService:
    """Async wrapper over sarvam-105b-conversations (/v2/chat/completions)."""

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
            timeout=self._settings.chat_timeout_seconds,
        )
        return self._cached_client

    async def _complete(
        self,
        *,
        system_prompt: str,
        user_prompt: str,
        max_tokens: int,
        temperature: float = 0.6,
    ) -> tuple[str, dict[str, int], float]:
        client = self._get_client()
        t0 = time.perf_counter()
        try:
            response = await client.chat.completions_v2(
                model=CHAT_MODEL,
                messages=[
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": user_prompt},
                ],
                temperature=temperature,
                top_p=1,
                max_tokens=max_tokens,
                n=1,
            )
        except Exception as exc:
            raise translate_sarvam_error(exc) from exc
        latency_ms = round((time.perf_counter() - t0) * 1000, 1)

        choices = getattr(response, "choices", None) or []
        content = ""
        if choices and getattr(choices[0], "message", None):
            content = (choices[0].message.content or "").strip()

        usage_obj = getattr(response, "usage", None)
        usage: dict[str, int] = {}
        if usage_obj is not None:
            for field in ("prompt_tokens", "completion_tokens", "total_tokens"):
                val = getattr(usage_obj, field, None)
                if val is not None:
                    usage[field] = int(val)

        return content, usage, latency_ms

    @staticmethod
    def _finalize_script(raw_script: str, fallback: str) -> tuple[str, Any]:
        candidate = raw_script.strip().strip('"').strip("'")
        if not candidate:
            candidate = fallback
        lint = lint_bulbul_script(candidate, max_chars=WRITER_MAX_CHARS)
        if not lint.valid or not lint.spoken_text_present:
            candidate = lint.sanitized_text or fallback
            lint = lint_bulbul_script(candidate, max_chars=WRITER_MAX_CHARS)
        if not lint.spoken_text_present:
            candidate = fallback
            lint = lint_bulbul_script(candidate, max_chars=WRITER_MAX_CHARS)
        return candidate, lint

    async def generate_roast(self, req: RoastRequest) -> RoastResponse:
        effective_tone = "gentle" if req.roast_level == 0 else req.tone_mode
        style = _VOICE_PACK_STYLE.get(req.voice_pack, _VOICE_PACK_STYLE["deadpan_en"])
        script_rule = (
            "Write Indic words in their native script (e.g., Devanagari for Hindi, Tamil script for Tamil) "
            "and English words in English."
            if req.native_script and req.language_code != "en-IN"
            else "Write naturally in clean conversational text."
        )

        if effective_tone == "gentle":
            tone_rule = (
                "Tone: GENTLE MODE. Zero sarcasm, zero guilt, zero roasting. "
                "Be warm, grounded, and reassuring. Do NOT use <angry>, <shout>, or [LAUGH]."
            )
            fallback = f"Take a breath. {req.task} can wait until you feel ready."
        elif req.late_night:
            tone_rule = (
                "Tone: Late-night check-in. Start with <whisper> and keep it to ONE short sentence."
            )
            fallback = f"<whisper>Still awake, and {req.task} is still sitting there."
        elif effective_tone == "calm":
            tone_rule = "Tone: Calm, concise first nudge. Optional gentle tag or no tag."
            fallback = f"Quick nudge on {req.task} before it slips."
        elif effective_tone == "tease":
            tone_rule = (
                "Tone: Playful, sarcastic tease. Optionally start with <confused> and use [SIGH] or [LAUGH]."
            )
            fallback = f"<confused>Snoozing {req.task} again? [SIGH] You know it takes five minutes."
        else:
            tone_rule = (
                "Tone: Sharp playful roast calling out repeated dodging without being cruel or abusive. "
                "Start with <angry> or <confused> and optionally include [SIGH] or [LAUGH]."
            )
            fallback = (
                f"<angry>You dodged {req.task} {req.snooze_count} times already! "
                "[SIGH] Just open it right now."
            )

        system_prompt = (
            f"You write ultra-short spoken reminder lines for Bulbul v4 Pro TTS. "
            f"Persona: {style} {tone_rule} {script_rule} "
            "Rules: Return ONLY the spoken line (1-2 short sentences, <= 260 characters, never over 350). "
            "Use ONLY official Bulbul tags if needed: <happy>, <sad>, <angry>, <fear>, <confused>, "
            "<lust>, <whisper>, <shout>, [LAUGH], [CRY], [SIGH], [COUGH]. "
            "At most 1 emotion tag and 1-2 sound tags per sentence. Never close sound tags. "
            "No markdown, no emojis, no stage directions in parentheses."
        )
        user_parts = [
            f"Task: {req.task}",
            f"Snooze count: {req.snooze_count}",
            f"Language: {req.language_code}",
        ]
        if req.excuse:
            user_parts.append(f"Latest excuse: {req.excuse}")
        if req.excuse_bucket:
            user_parts.append(f"Excuse bucket: {req.excuse_bucket}")
        if req.recent_excuses:
            user_parts.append(f"Past excuses: {', '.join(req.recent_excuses[:5])}")

        raw_content, usage, latency_ms = await self._complete(
            system_prompt=system_prompt,
            user_prompt="\n".join(user_parts),
            max_tokens=140,
            temperature=0.6,
        )
        script, lint = self._finalize_script(raw_content, fallback)

        return RoastResponse(
            script=script,
            tone_mode=effective_tone,
            lint=lint,
            latency_ms=latency_ms,
            usage=usage,
        )

    async def generate_step(self, req: StepRequest) -> StepResponse:
        style = _VOICE_PACK_STYLE.get(req.voice_pack, _VOICE_PACK_STYLE["deadpan_en"])
        system_prompt = (
            "You help an overwhelmed user shrink a daunting reminder into ONE concrete, "
            "zero-friction first action that takes 60 seconds or less. "
            f"Persona for spoken_script: {style} Keep the tone soft and encouraging (no roasting). "
            'Return strict JSON only: {"smallest_step": "...", "spoken_script": "...", "estimated_seconds": 60}. '
            "smallest_step must be plain UI text <= 120 chars with no tags or emojis. "
            "spoken_script must be <= 260 chars and may optionally use [SIGH] or <happy> only."
        )
        user_prompt = f"Task: {req.task}\nLanguage: {req.language_code}"
        if req.excuse:
            user_prompt += f"\nUser said: {req.excuse}"

        raw_content, _usage, latency_ms = await self._complete(
            system_prompt=system_prompt,
            user_prompt=user_prompt,
            max_tokens=180,
            temperature=0.5,
        )

        parsed = _extract_json_object(raw_content)
        smallest_step = str(parsed.get("smallest_step") or "").strip()
        if not smallest_step:
            smallest_step = f"Open the app or doc for '{req.task}' and write just the first line."

        fallback_spoken = f"Skip the whole thing for now. Just do this sixty-second step: {smallest_step}"
        raw_spoken = str(parsed.get("spoken_script") or fallback_spoken)
        spoken_script, lint = self._finalize_script(raw_spoken, fallback_spoken)

        try:
            est = int(parsed.get("estimated_seconds", 60))
        except (TypeError, ValueError):
            est = 60
        est = max(15, min(300, est))

        return StepResponse(
            smallest_step=smallest_step[:200],
            spoken_script=spoken_script,
            estimated_seconds=est,
            lint=lint,
            latency_ms=latency_ms,
        )

    async def parse_reminder(self, req: ParseReminderRequest) -> ParseReminderResponse:
        groups_str = ", ".join(req.available_groups)
        ref_line = (
            f"Reference current ISO datetime: {req.reference_iso}"
            if req.reference_iso
            else "No reference datetime provided; return null for due_at unless an explicit ISO timestamp is obvious."
        )
        system_prompt = (
            "Parse a natural-language reminder (English, Hinglish, or Tanglish) into strict JSON. "
            f"Choose group_name from: [{groups_str}]. "
            "Default important=true for Assignments/deadlines/bills, false for Chores. "
            'Return strict JSON only: {"title": "...", "due_at": ISO-8601 string or null, '
            '"group_name": "...", "important": true/false, "roast_level": "gentle"|"medium"|"brutal"}. '
            "Keep title concise and clean."
        )
        user_prompt = f"{ref_line}\nUtterance: {req.text}"

        raw_content, _usage, latency_ms = await self._complete(
            system_prompt=system_prompt,
            user_prompt=user_prompt,
            max_tokens=220,
            temperature=0.2,
        )

        parsed = _extract_json_object(raw_content)
        title = str(parsed.get("title") or req.text).strip()[:300]
        due_at = parsed.get("due_at")
        if due_at is not None:
            due_at = str(due_at).strip() or None

        group_name = str(parsed.get("group_name") or "").strip()
        if group_name not in req.available_groups:
            group_name = req.available_groups[0] if req.available_groups else "Assignments"

        important_raw = parsed.get("important")
        if isinstance(important_raw, bool):
            important = important_raw
        else:
            important = group_name.lower() == "assignments"

        roast_level = str(parsed.get("roast_level") or "medium").strip().lower()
        if roast_level not in ("gentle", "medium", "brutal"):
            roast_level = "medium"

        return ParseReminderResponse(
            title=title,
            due_at=due_at,
            group_name=group_name,
            important=important,
            roast_level=roast_level,  # type: ignore[arg-type]
            latency_ms=latency_ms,
        )
