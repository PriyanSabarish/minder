"""Sarvam 105B Conversational service: tagged roast writer, 60s smallest step,
and natural-language reminder parser.

Uses model='sarvam-105b-conversations' on /v2/chat/completions with explicit
max_tokens and n=1 (reasoning always off).
"""

from __future__ import annotations

import json
import math
import random
import re
import time
import unicodedata
from typing import Any, Literal

from sarvamai import AsyncSarvamAI

from app.config import Settings
from app.errors import SarvamUpstreamError, translate_sarvam_error
from app.schemas import (
    CHAT_MODEL,
    WRITER_MAX_CHARS,
    ParseReminderRequest,
    ParseReminderResponse,
    ReceiptBookContext,
    RoastRequest,
    RoastResponse,
    StepRequest,
    StepResponse,
)
from app.services.bulbul import lint_bulbul_script

ComedyFlavor = Literal["flatmate", "fed_up_app", "absurd_logic", "cold_resignation"]

COMEDY_FLAVORS: tuple[ComedyFlavor, ...] = (
    "flatmate",
    "fed_up_app",
    "absurd_logic",
    "cold_resignation",
)

BANNED_FORMAL_TAMIL_WORDS: tuple[str, ...] = (
    "இடது",
    "வலது",
    "மேலே",
    "கீழே",
    "உழைப்பு",
    "முழுக்க",
    "பொருள்",
    "அந்தப் பொருளை",
    "வாடகை",
    "நேரம்",
    "மீண்டும்",
    "மறுபடியும்",
    "கொடுக்கலையா",
    "கொடுக்கணும்",
    "திருப்பிக் கொடுக்கணும்",
    "பண்ணுகிறாய்",
    "பண்ணாமல்",
    "இல்லை",
    "வேண்டாம்",
    "செய்ய வேண்டும்",
    "இப்போது",
    "வைத்திருந்தால்",
    "மற்றும்",
    "எனது",
    "உங்களது",
    "அவர்கள்",
    "வேண்டும்",
)

_VOICE_PACK_STYLE: dict[str, str] = {
    "deadpan_en": (
        "Crisp Indian-English conversational banter: dry understatement, sharp timing, "
        "natural spoken cadence."
    ),
    "hinglish_drama": (
        "Natural spoken hostel-friend Hinglish (never formal textbook Hindi). "
        "Keep everyday English nouns natural and effortless."
    ),
    "tanglish_banter": (
        "Relaxed, clipped Chennai spoken Tanglish (Pechu Tamil) mixed with everyday English words "
        "(left, right, table, dishes, sink, rent, time, battery, effort, energy, late, already, still, "
        "waste, plan, snooze). Never formal, literary, or newsreader Tamil."
    ),
    "gentle_only": "Warm, calm, grounded close friend who never mocks, jokes, or shames.",
}

_FLAVOR_GUIDANCE: dict[ComedyFlavor, str] = {
    "flatmate": (
        "COMEDY FLAVOR — FLATMATE ONLY: Dry, observational hostel-friend callout or sharp callback "
        "to past excuses. Everyday roommate energy; do NOT make app/battery complaints or surreal "
        "absurd exaggerations."
    ),
    "fed_up_app": (
        "COMEDY FLAVOR — FED-UP APP ONLY: Fourth-wall self-awareness where you, the reminder app "
        "itself, vent about babysitting this reminder. Do NOT use roommate banter or surreal absurd "
        "exaggerations."
    ),
    "absurd_logic": (
        "COMEDY FLAVOR — ABSURD LOGIC ONLY: Deadpan absurd literalism taking the delay to a funny "
        "logical extreme. Do NOT make app/battery complaints or ordinary roommate scolding."
    ),
    "cold_resignation": (
        "COMEDY FLAVOR — COLD RESIGNATION ONLY: Flat, quiet, passive-aggressive acceptance "
        "(Duolingo-style energy drop). Drop all shouting, anger, and jokes—step back with tired, "
        "understated disappointment. Do NOT yell, use <angry>/<shout>, or laugh."
    ),
}

_FLAVOR_ANGLES: dict[ComedyFlavor, tuple[str, ...]] = {
    "flatmate": (
        "mock admiration for their dedication to avoiding it",
        "predicting the weak excuse they will use next",
        "calling out the silent standoff with the task",
        "casual flatmate disbelief at how fast it would actually take",
        "teasing them like a close friend who knows their habits",
    ),
    "fed_up_app": (
        "the snooze button filing a labor complaint",
        "the app threatening to go on strike or mute itself",
        "wasted phone battery and overtime pay",
        "feeling more ignored than an unread text",
        "counting snoozes like an exhausted referee",
    ),
    "absurd_logic": (
        "the task or item becoming a permanent rent-paying roommate",
        "turning the delay into an official museum artifact or heirloom",
        "needing legal paperwork or a contract at this point",
        "assuming the object has now developed its own life or ecosystem",
        "scheduling it straight into next year",
    ),
    "cold_resignation": (
        "quietly concluding that reminders clearly do not work anymore",
        "politely stepping back and letting fate handle the consequences",
        "flat, exhausted acceptance that the snooze button has won today",
        "acting quietly disappointed like a tired friend giving up the argument",
        "casually pretending the task will simply live on the list forever",
    ),
}

_JSON_FENCE_RE = re.compile(r"^```(?:json)?\s*|\s*```$", re.IGNORECASE)
_ANY_TAG_RE = re.compile(r"<[^>]+>|\[[^\]]+\]")
_COLD_RESIGNATION_FORBIDDEN_TAG_RE = re.compile(
    r"</?(?:angry|shout)>|\[LAUGH\]", re.IGNORECASE
)

PARSE_ABSTAIN_MESSAGE = (
    "Couldn't understand a reminder from that audio. Please try again."
)


def has_meaningful_transcript(text: str) -> bool:
    """Return True if text contains at least 2 Unicode letters or digits (Latin or Indic)."""
    count = 0
    for ch in text:
        if unicodedata.category(ch)[0] in ("L", "N"):
            count += 1
            if count >= 2:
                return True
    return False


def _pitch_particle_rule(voice_pack: str, native_script: bool) -> str:
    if voice_pack == "tanglish_banter":
        if native_script:
            return (
                "Spoken pitch particles: lean naturally on casual Tamil inflection endings "
                "(ஆ?, ல?, தானே?, பாரு) with clean spacing around English words to unlock "
                "authentic rising/falling cadence instead of stiff declarative sentences."
            )
        return (
            "Spoken pitch particles: lean naturally on casual Romanized Tamil inflection endings "
            "(aa?, la?, dhaane?, paaru) with clean spacing around English words to unlock "
            "authentic rising/falling cadence instead of stiff declarative sentences."
        )
    if voice_pack == "hinglish_drama":
        if native_script:
            return (
                "Spoken pitch particles: lean naturally on spoken Hindi pitch particles "
                "(ना?, यार, अरे, भाई) to unlock authentic rising/falling cadence instead of stiff "
                "declarative sentences."
            )
        return (
            "Spoken pitch particles: lean naturally on spoken Romanized Hindi pitch particles "
            "(na?, yaar, arre, bhai) to unlock authentic rising/falling cadence instead of stiff "
            "declarative sentences."
        )
    return (
        "Spoken cadence: lean on crisp rhetorical beats or short deadpan clauses to unlock "
        "natural rising/falling English pitch contours instead of stiff declarative sentences."
    )

_CALM_FEW_SHOTS: dict[tuple[str, bool], str] = {
    ("deadpan_en", True): (
        '- (snooze=1, tone=calm, task="Return charger to Karthik"):\n'
        "  Karthik is still waiting on his charger. Drop it off before he texts again."
    ),
    ("deadpan_en", False): (
        '- (snooze=1, tone=calm, task="Return charger to Karthik"):\n'
        "  Karthik is still waiting on his charger. Drop it off before he texts again."
    ),
    ("hinglish_drama", True): (
        '- (snooze=1, tone=calm, task="Return charger to Karthik"):\n'
        "  कार्तिक को उसका charger वापस देना है। बस निपटा दो, कोई drama नहीं।"
    ),
    ("hinglish_drama", False): (
        '- (snooze=1, tone=calm, task="Return charger to Karthik"):\n'
        "  Karthik ko uska charger waapas dena hai. Bas nipta do, koi drama nahi."
    ),
    ("tanglish_banter", True): (
        '- (snooze=1, tone=calm, task="Return charger to Karthik"):\n'
        "  Karthik கிட்ட charger குடுக்கணும். மறக்காம இப்போ குடுத்துட்டு போ."
    ),
    ("tanglish_banter", False): (
        '- (snooze=1, tone=calm, task="Return charger to Karthik"):\n'
        "  Karthik kitta charger kudukkanum. Marakkaama ippo kuduthuttu po."
    ),
}

_GENTLE_FEW_SHOTS: dict[tuple[str, bool], str] = {
    ("en-IN", True): (
        '- (task="Renew passport"):\n'
        "  Hey, leave the passport renewal for tonight. Rest up, it can wait till tomorrow.\n"
        '- (task="Book dentist"):\n'
        "  No rush on booking the dentist right now. Take a breather and come back when you feel ready."
    ),
    ("en-IN", False): (
        '- (task="Renew passport"):\n'
        "  Hey, leave the passport renewal for tonight. Rest up, it can wait till tomorrow.\n"
        '- (task="Book dentist"):\n'
        "  No rush on booking the dentist right now. Take a breather and come back when you feel ready."
    ),
    ("hi-IN", True): (
        '- (task="Renew passport"):\n'
        "  अरे, आज passport renewal रहने दो। आराम करो, कल आराम से देख लेंगे।\n"
        '- (task="Pay Wi-Fi bill"):\n'
        "  कोई बात नहीं, Wi-Fi bill की चिंता अभी मत करो। आज rest कर लो, कल देख लेंगे।"
    ),
    ("hi-IN", False): (
        '- (task="Renew passport"):\n'
        "  Arey, aaj passport renewal rehne do. Aaram karo, kal aaram se dekh lenge.\n"
        '- (task="Pay Wi-Fi bill"):\n'
        "  Koi baat nahi, Wi-Fi bill ki chinta abhi mat karo. Aaj rest kar lo, kal dekh lenge."
    ),
    ("ta-IN", True): (
        '- (task="Book dentist"):\n'
        "  பரவாயில்ல, dentist booking இன்னைக்கு விடு. கொஞ்சம் rest எடு, நாளைக்கு பாத்துக்கலாம்.\n"
        '- (task="Pay Wi-Fi bill"):\n'
        "  இன்னைக்கு Wi-Fi bill பத்தி யோசிக்காத. நிம்மதியா rest எடு, நாளைக்கு பாத்துக்கலாம்."
    ),
    ("ta-IN", False): (
        '- (task="Book dentist"):\n'
        "  Parava illa, dentist booking innaiku vidu. Konjam rest edu, naalaiku paathukalam.\n"
        '- (task="Pay Wi-Fi bill"):\n'
        "  Innaiku Wi-Fi bill pathi yosikkadha. Nimmadhiyaa rest edu, naalaiku paathukalam."
    ),
}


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


def _parse_clamped_int(raw: Any, *, min_val: int, max_val: int) -> int | None:
    if raw is None or isinstance(raw, bool):
        return None
    try:
        numeric = float(raw)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(numeric):
        return None
    rounded = int(round(numeric))
    return max(min_val, min(max_val, rounded))


def _format_receipt_book(receipt_book: ReceiptBookContext | None) -> str | None:
    if receipt_book is None:
        return None
    top_excuse = (receipt_book.top_excuse or "").strip()
    has_stats = (
        receipt_book.done_today > 0
        or receipt_book.snoozes_today > 0
        or bool(top_excuse)
        or receipt_book.highest_snoozed_other_task is not None
    )
    if not has_stats:
        return None
    parts = [f"Completed today: {receipt_book.done_today}"]
    if receipt_book.snoozes_today > 0:
        parts.append(f"Total snoozes across tasks: {receipt_book.snoozes_today}")
    if top_excuse:
        parts.append(f"Repeat excuse: {top_excuse}")
    if receipt_book.highest_snoozed_other_task is not None:
        other = receipt_book.highest_snoozed_other_task
        parts.append(f"Also dodging: {other.title} ({other.snooze_count} snoozes)")
    return " | ".join(parts)


class WriterService:
    """Async wrapper over sarvam-105b-conversations (/v2/chat/completions)."""

    def __init__(self, settings: Settings, *, client: Any | None = None) -> None:
        self._settings = settings
        self._injected_client = client
        self._cached_client: Any | None = None
        self.last_flavor: ComedyFlavor | None = None
        self.last_angle: str | None = None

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
        top_p: float = 1.0,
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
                top_p=top_p,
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
    def _finalize_script(
        raw_script: str,
        fallback: str,
        *,
        strip_all_tags: bool = False,
        forbid_loud_tags: bool = False,
    ) -> tuple[str, Any]:
        cleaned_raw = _ANY_TAG_RE.sub(" ", raw_script) if strip_all_tags else raw_script
        if forbid_loud_tags and not strip_all_tags:
            cleaned_raw = _COLD_RESIGNATION_FORBIDDEN_TAG_RE.sub(" ", cleaned_raw)
        candidate = re.sub(r"\s+", " ", cleaned_raw).strip().strip('"').strip("'")
        if not candidate:
            candidate = fallback
        lint = lint_bulbul_script(candidate, max_chars=WRITER_MAX_CHARS)
        if not lint.valid or not lint.spoken_text_present:
            sanitized = lint.sanitized_text or fallback
            if strip_all_tags:
                sanitized = _ANY_TAG_RE.sub(" ", sanitized)
            elif forbid_loud_tags:
                sanitized = _COLD_RESIGNATION_FORBIDDEN_TAG_RE.sub(" ", sanitized)
            candidate = re.sub(r"\s+", " ", sanitized).strip()
            lint = lint_bulbul_script(candidate, max_chars=WRITER_MAX_CHARS)
        if not lint.spoken_text_present:
            candidate = fallback
            lint = lint_bulbul_script(candidate, max_chars=WRITER_MAX_CHARS)
        return candidate, lint

    @staticmethod
    def _pick_comedy_flavor(
        *,
        effective_tone: str,
        snooze_count: int,
        explicit: ComedyFlavor | None = None,
    ) -> ComedyFlavor:
        if explicit in COMEDY_FLAVORS:
            return explicit
        if effective_tone == "tease":
            return "flatmate"
        if snooze_count >= 4:
            return "cold_resignation"
        return random.choice(("absurd_logic", "fed_up_app"))

    @staticmethod
    def _pick_flavor_angle(
        flavor: ComedyFlavor,
        explicit: str | None = None,
    ) -> str:
        angles = _FLAVOR_ANGLES[flavor]
        if explicit is not None and explicit in angles:
            return explicit
        return random.choice(angles)

    async def generate_roast(
        self,
        req: RoastRequest,
        *,
        flavor: ComedyFlavor | None = None,
        angle: str | None = None,
    ) -> RoastResponse:
        effective_tone = "gentle" if req.roast_level == 0 else req.tone_mode
        self.last_flavor = None
        self.last_angle = None

        if req.language_code == "en-IN" or req.voice_pack in ("deadpan_en", "gentle_only"):
            script_rule = (
                "Write strictly in natural English (Latin script only). "
                "Do NOT mix Hindi, Tamil, or regional slang words."
            )
        elif req.language_code == "hi-IN":
            script_rule = (
                "Write Hindi words in native Devanagari script (natural spoken hostel Hinglish like "
                "अरे, भाई, यार, अभी, फिर) and keep everyday English nouns/verbs in English "
                "(snooze, assignment, blue tick, deadline, rent, battery, left, right, table, dishes, sink). "
                "Never use Tamil script."
                if req.native_script
                else "Write natural Romanized Hinglish (Latin script only). Never use Devanagari or Tamil script."
            )
        elif req.language_code == "ta-IN":
            if req.native_script:
                banned_tamil = ", ".join(BANNED_FORMAL_TAMIL_WORDS)
                script_rule = (
                    "PHONETIC CASUAL TAMIL (ANTI-NEWSREADER): Write clipped spoken Chennai Tanglish "
                    "(Tamil script) so TTS sounds relaxed, NOT grammar-book Tamil. "
                    "Use clipped spoken spellings: திருப்பி, மறுபடி, குடுக்கலயா, குடுக்கணும், குடுத்துட்டு, "
                    "பண்ற, பண்ணாம, இல்ல, வேணாம், இப்போ, வச்சிருந்தா, வச்சுக்க, அவங்க, ஆச்சு, பாரு. "
                    "NEVER write formal sandhi/ottru consonant doubles between words (write 'வச்சுக்க போறியா', "
                    "NOT 'வச்சுக்கப் போறியா'; 'குடுத்துட்டு போ', NOT 'குடுத்துட்டுப் போ'). "
                    "KEEP ENGLISH DIRECTIONS & LOANWORDS: NEVER translate spatial directions, positions, or "
                    "everyday English words into pure Tamil. Keep left, right, side, front, back, top, bottom, "
                    "full, effort, energy, time, battery, rent, already, still, late, table, dishes, sink in English, "
                    "with clean spaces around English names/words (e.g. 'Karthik கிட்ட charger', 'snooze ஆ', "
                    "NEVER hyphen-glued). "
                    "WATCH ENGLISH HOMONYMS: Understand the meaning first before phrasing (e.g. 'dishes left on table' "
                    "= dishes still sitting on the table, NOT spatial left; 'left table' = 'left table' in English, "
                    "NEVER 'இடது table'). "
                    "Avoid repeating 'chill பண்ணு' as a default ending—vary endings naturally based on the task. "
                    f"BANNED formal/awkward Tamil words (NEVER use): {banned_tamil}. Never use Devanagari script."
                )
            else:
                script_rule = (
                    "PHONETIC CASUAL TANGLISH (ROMANIZED): Write clipped spoken Chennai Tanglish "
                    "(Latin script only: thiruppi, marubadi, kudukkalaya, kudukkanum, kuduthuttu, panra, "
                    "pannaama, illa, venaam, ippo, vachirundhaa, vachukka, avanga, aachu, paaru). "
                    "KEEP ENGLISH DIRECTIONS & LOANWORDS: NEVER translate spatial directions, positions, or "
                    "everyday English words into pure Tamil. Keep left, right, side, front, back, top, bottom, "
                    "full, effort, energy, time, battery, rent, already, still, late, table, dishes, sink in English, "
                    "with clean spaces around names/words (e.g. 'Karthik kitta charger', 'snooze aa', "
                    "NEVER hyphen-glued). "
                    "WATCH ENGLISH HOMONYMS: Understand the meaning first before phrasing (e.g. 'dishes left on table' "
                    "= dishes still sitting on the table, NOT spatial left; 'left table' = 'left table' in English, "
                    "NEVER 'idathu table'). "
                    "Avoid repeating 'chill pannu' as a default ending—vary endings naturally based on the task. "
                    "Never use formal literary Tamil and never use Tamil or Devanagari script."
                )
        else:
            script_rule = (
                "Write Indic words in their native script and keep everyday English nouns/verbs in English."
                if req.native_script
                else "Write naturally in clean Romanized conversational text."
            )

        chosen_flavor: ComedyFlavor | None = None
        if effective_tone == "gentle":
            fallback = f"Hey, leave {req.task} for now. Rest up, it can wait till tomorrow."
            gentle_examples = _GENTLE_FEW_SHOTS.get(
                (req.language_code, req.native_script),
                _GENTLE_FEW_SHOTS[("en-IN", True)],
            )
            system_prompt = f"""You are a warm, grounded close friend speaking a brief reassuring reminder check-in.

RULES:
- Keep it plain, calm, human, and zero-guilt. Drop all jokes, sarcasm, teasing, and drama.
- Never mention snoozes, streaks, excuses, or deadlines.
- Rephrase the task naturally into spoken grammar instead of pasting a raw English verb phrase verbatim (keep everyday nouns/names, rewrite the verb cleanly in the active language).
- {script_rule}
- Write 1–2 short spoken sentences (<= 220 characters total).
- Return plain spoken text ONLY: no tags of any kind, no angle brackets, no square brackets, no markdown, no emojis, no quotes.

EXAMPLES:
{gentle_examples}

Return ONLY the plain reassuring spoken line."""

            user_parts = [
                f"Task: {req.task}",
                f"Language: {req.language_code}",
            ]
        else:
            style = _VOICE_PACK_STYLE.get(req.voice_pack, _VOICE_PACK_STYLE["deadpan_en"])
            chosen_flavor = (
                self._pick_comedy_flavor(
                    effective_tone=effective_tone,
                    snooze_count=req.snooze_count,
                    explicit=flavor,
                )
                if effective_tone in ("tease", "roast") and not req.late_night
                else None
            )
            chosen_angle: str | None = (
                self._pick_flavor_angle(chosen_flavor, angle)
                if chosen_flavor is not None
                else None
            )
            self.last_flavor = chosen_flavor
            self.last_angle = chosen_angle

            receipt_line = _format_receipt_book(req.receipt_book)
            receipt_rule = (
                "- RECEIPT BOOK CALLBACK: If a Receipt book is provided below, you may optionally "
                "weave ONE real receipt naturally into your line (never recite or list stats robotically).\n"
                if receipt_line
                else ""
            )
            tag_syntax_reminder = (
                "Tag syntax reminder (format only—invent your own words): "
                "<angry>opening beat! [SIGH]</angry> closing punchline. "
                "(or <confused>opening beat... [LAUGH] closing punchline.)"
            )

            if req.late_night:
                tone_rule = (
                    "Tone: Late-night check-in. Start with <whisper> and keep it to ONE short sentence."
                )
                fallback = f"<whisper>Still awake... and {req.task} is still waiting on you."
                calm_examples = _CALM_FEW_SHOTS.get(
                    (req.voice_pack, req.native_script),
                    _CALM_FEW_SHOTS[("deadpan_en", True)],
                )
                flavor_block = ""
                intonation_block = ""
                examples_block = f"\nFEW-SHOT EXAMPLES:\n{calm_examples}\n"
            elif effective_tone == "calm":
                tone_rule = (
                    "Tone: Breezy, light first nudge. Keep it friendly and crisp; "
                    "do NOT use <angry>, <shout>, or heavy dramatic tags."
                )
                fallback = f"{req.task} is up. Quick side quest, zero drama."
                calm_examples = _CALM_FEW_SHOTS.get(
                    (req.voice_pack, req.native_script),
                    _CALM_FEW_SHOTS[("deadpan_en", True)],
                )
                flavor_block = ""
                intonation_block = ""
                examples_block = f"\nFEW-SHOT EXAMPLES:\n{calm_examples}\n"
            else:
                assert chosen_flavor is not None
                assert chosen_angle is not None
                flavor_block = (
                    f"- {_FLAVOR_GUIDANCE[chosen_flavor]}\n"
                    "- Creative angle to riff on naturally—invent your own original phrasing, "
                    f"never sound templated: {chosen_angle}.\n"
                )
                examples_block = ""
                particle_guidance = _pitch_particle_rule(req.voice_pack, req.native_script)
                if chosen_flavor == "cold_resignation":
                    pivot_rule = (
                        "Snooze 4+ cold resignation: keep energy flat, quiet, and low—use "
                        "suspended `...` beats and clean periods (optional `<sad>` / `[SIGH]`), "
                        "and NEVER use `<angry>`, `<shout>`, or `[LAUGH]`."
                    )
                elif effective_tone == "roast" and req.roast_level >= 2:
                    pivot_rule = (
                        "Snooze 3 brutal pitch pivot: use mid-line closing tags "
                        "(`<angry>... [SIGH]</angry> ...`) to create a sharp high-to-flat pitch pivot."
                    )
                else:
                    pivot_rule = (
                        "Snooze 2 tease / medium cadence: start with a light rising hook (`?` or `...`) "
                        "and land on a clean conversational drop."
                    )
                intonation_block = (
                    "\nWRITE FOR THE EAR (INTONATION CHOREOGRAPHY):\n"
                    "- Favor two crisp, rhythmic clauses (roughly 4–8 words each) over one long flat "
                    "declarative sentence so Bulbul places natural vocal stress.\n"
                    "- Use punctuation deliberately to steer pitch: `?` for rising tease, `...` for a "
                    "suspended hesitation beat, `!` for stress punch, and clean periods for deadpan drops.\n"
                    f"- {pivot_rule}\n"
                    f"- {particle_guidance}\n"
                )
                if chosen_flavor == "cold_resignation":
                    tone_rule = (
                        "Intensity (Snooze 4+ — Cold Resignation): Drop all shouting and anger—"
                        "FORBID <angry>, <shout>, and [LAUGH]. Use flat, quiet, passive-aggressive "
                        "resignation (Duolingo-style energy drop), optionally using <sad> and/or "
                        "a single [SIGH]."
                    )
                    tag_syntax_reminder = (
                        "Tag syntax reminder (format only—invent your own words): "
                        "<sad>quiet exhausted opening... [SIGH]</sad> flat resigned follow-up. "
                        "(NEVER use <angry>, <shout>, or [LAUGH].)"
                    )
                    fallback = (
                        f"<sad>{req.snooze_count} snoozes on {req.task}... [SIGH]</sad> "
                        "Fine, I guess it just lives on your list now."
                    )
                elif effective_tone == "tease":
                    tone_rule = (
                        "Intensity (Snooze 2 — Tease): Cheeky, playful callout. "
                        "Use <confused> with at most one [LAUGH] or [SIGH]. Never use <angry> or <shout>."
                    )
                    fallback = (
                        f"<confused>{req.task} snoozed again... [LAUGH] "
                        "Honestly, your loyalty to ignoring it is kind of impressive."
                    )
                elif req.roast_level >= 2:
                    tone_rule = (
                        "Intensity (Snooze 3 — Brutal): Open with brief sharp exasperation inside "
                        "<angry>...</angry>, CLOSE </angry>, then drop into a crisp deadpan punchline. "
                        "Include [SIGH] or [LAUGH]."
                    )
                    fallback = (
                        f"<angry>{req.snooze_count} snoozes on {req.task}! [SIGH]</angry> "
                        "Even my snooze button is embarrassed for you."
                    )
                else:
                    tone_rule = (
                        "Intensity (Snooze 3 — Medium): Sharp callout referencing past excuses if given. "
                        "Use <confused> or brief <angry> with [SIGH] or [LAUGH]."
                    )
                    fallback = (
                        f"<confused>{req.snooze_count} snoozes on {req.task}... [SIGH] "
                        "Still sitting right where you left it."
                    )

            system_prompt = f"""You write ultra-short spoken reminder lines with the cheeky, hyper-relatable conversational wit of iconic Swiggy push notifications, written strictly for spoken voice on Bulbul v4 Pro TTS.

PERSONA & CRAFT:
- Voice pack cadence: {style}
- {tone_rule}
{flavor_block}{receipt_rule}- Script rule: {script_rule}
- LOGIC & POSSESSION RULE (CRITICAL): Before writing the line, verify who currently holds the item or owes the action (e.g. for "Return X to Y", the user still has X and hasn't given it back to Y yet—NEVER imply Y already has X or mix up who owes whom).
- ANTI-TEMPLATE & NATURAL GRAMMAR (CRITICAL):
  * NEVER paste the full English Task string verbatim when it is a verb phrase (e.g. "Return charger to Karthik", "Pay Wi-Fi bill", "Clean fridge").
  * Keep everyday English nouns and proper names (charger, Karthik, Wi-Fi bill, dentist), but rewrite the verb and sentence structure naturally into the active language's spoken grammar.
  * Match the closing action to the real task (physical handover/errand vs message/call vs payment vs laptop work)—NEVER say "open it" or tell the user to open an app, page, or screen for physical items or errands.
- Roast the avoidance, snooze streak, or excuse pattern—NEVER insult the user's intelligence, character, or worth. Warmth sits underneath the banter.
- Write for the ear: 1–2 short spoken sentences, 10–24 words total, <= 260 characters (hard max 350 including tags). Use "..." for comedic beat pauses.
- BANNED CLICHÉS (never use): "Bold strategy", "Future you", "You've got this", "Friendly reminder", "Procrastination", "Just do it", "Tick tock", "No excuses", "Time is running out", "Rise and grind".
{intonation_block}
BULBUL V4 PRO TAG DISCIPLINE:
- ONLY use official English tags if needed: <happy>, <sad>, <angry>, <fear>, <confused>, <lust>, <whisper>, <shout>, [LAUGH], [CRY], [SIGH], [COUGH].
- Max 1 emotion tag and 1–2 sound tags per sentence. Never close sound tags.
- {tag_syntax_reminder}
- No markdown, no emojis, no hashtags, no surrounding quotes, no stage directions in parentheses.
{examples_block}
Return ONLY the single spoken line with valid tags."""

            user_parts = [
                f"Task: {req.task}",
                f"Voice pack: {req.voice_pack}",
                f"Snooze count: {req.snooze_count}",
                f"Roast level: {req.roast_level}",
                f"Language: {req.language_code}",
            ]
            if req.excuse:
                user_parts.append(f"Latest excuse: {req.excuse}")
            if req.excuse_bucket:
                user_parts.append(f"Excuse bucket: {req.excuse_bucket}")
            if req.recent_excuses:
                user_parts.append(f"Past excuses: {', '.join(req.recent_excuses[:5])}")
            if receipt_line:
                user_parts.append(f"Receipt book: {receipt_line}")

        if effective_tone == "gentle":
            temperature, top_p = 0.35, 1.0
        elif chosen_flavor == "cold_resignation":
            temperature, top_p = 0.82, 0.92
        elif effective_tone in ("tease", "roast"):
            temperature, top_p = 0.88, 0.92
        else:
            temperature, top_p = 0.75, 1.0

        raw_content, usage, latency_ms = await self._complete(
            system_prompt=system_prompt,
            user_prompt="\n".join(user_parts),
            max_tokens=140,
            temperature=temperature,
            top_p=top_p,
        )
        script, lint = self._finalize_script(
            raw_content,
            fallback,
            strip_all_tags=(effective_tone == "gentle"),
            forbid_loud_tags=(chosen_flavor == "cold_resignation"),
        )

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
        default_group = req.available_groups[0] if req.available_groups else "Assignments"
        if not has_meaningful_transcript(req.text):
            return ParseReminderResponse(
                understood=False,
                title="",
                due_at=None,
                group_name=default_group,
                important=False,
                roast_level="medium",
                first_nudge_minutes=None,
                nudge_count=None,
                latency_ms=0.0,
            )

        groups_str = ", ".join(req.available_groups)
        ref_line = (
            f"Reference current local ISO datetime: {req.reference_iso}"
            if req.reference_iso
            else "No reference datetime provided; return null for due_at unless an explicit ISO timestamp is obvious."
        )
        system_prompt = f"""Parse a natural-language spoken reminder (English, Hinglish, or Tanglish—native script or Romanized codemix) into strict JSON only.

OUTPUT SCHEMA (return ONLY this JSON object, no markdown or commentary):
{{"understood": true/false, "title": "...", "due_at": "ISO-8601 string with local offset or null", "group_name": "...", "important": true/false, "roast_level": "gentle"|"medium"|"brutal", "first_nudge_minutes": integer 0-1440 or null, "nudge_count": integer 1-6 or null}}

RULES:
1. STRICT GROUNDING (CRITICAL): NEVER invent, guess, or substitute any object, brand, errand, location, or person name that is not explicitly spoken in the transcript. Keep generic actions generic (e.g., if only an action and recipient are spoken, output only that—never fabricate extra nouns).
2. ABSTENTION (CRITICAL): If the transcript is empty, filler/hesitation noise (like "hmm", "uhh", "okay"), unintelligible, or contains no actionable task or reminder, return {{"understood": false, "title": ""}} instead of guessing or fabricating a task.
3. Title: When understood is true, write a clean, concise action title in plain English (2–7 words) faithfully grounded in the spoken words, preserving spoken proper names/locations/items while stripping filler words, time expressions, and reminder meta-instructions.
4. Due time & timezone: Resolve relative dates and times spoken in English, Hinglish, or Tanglish against the reference local ISO datetime and PRESERVE its exact timezone offset (e.g. +11:00 or +05:30). NEVER convert to UTC "Z" when the reference carries a local offset. When AM/PM is omitted for a clock time, pick the next upcoming occurrence after the reference time (do not pick a time already in the past on the same day). Return null if no date/time is mentioned.
5. Group routing: Choose group_name strictly from [{groups_str}].
   - Calls, messages, favors, or handing/returning items to people -> "People & admin"
   - Coursework, exams, submissions, bills, or payments -> "Assignments"
   - Errands, deliveries/parcels, cleaning, laundry, or housework -> "Chores"
   - Personal goals, fitness, habits, or anything else -> closest available group
6. Urgency & tone calibration:
   - Default to roast_level: "medium" whenever no explicit tone/urgency modifier is spoken (default important=true for Assignments/deadlines/bills, false for Chores).
   - Use roast_level: "brutal" and important: true ONLY when strong colloquial urgency or emphasis is spoken (insisting not to forget, warning about fines, asking to be roasted).
   - Use roast_level: "gentle" ONLY when the speaker explicitly asks for calm, soft, or no-roast phrasing.
7. Pre-nudges:
   - nudge_count (1–6, or null if not requested): extract only when the speaker explicitly asks for multiple reminders.
   - first_nudge_minutes (0–1440, or null if no due_at): compute a sensible lead-time in minutes before due_at based on the remaining window between reference_iso and due_at."""
        user_prompt = f"{ref_line}\nUtterance: {req.text}"

        raw_content, _usage, latency_ms = await self._complete(
            system_prompt=system_prompt,
            user_prompt=user_prompt,
            max_tokens=260,
            temperature=0.0,
            top_p=1.0,
        )

        parsed = _extract_json_object(raw_content)
        understood_raw = parsed.get("understood")
        title = str(parsed.get("title") or "").strip()[:300]

        if understood_raw is False or not title or not has_meaningful_transcript(title):
            return ParseReminderResponse(
                understood=False,
                title="",
                due_at=None,
                group_name=default_group,
                important=False,
                roast_level="medium",
                first_nudge_minutes=None,
                nudge_count=None,
                latency_ms=latency_ms,
            )

        due_at = parsed.get("due_at")
        if due_at is not None:
            due_at = str(due_at).strip() or None

        group_name = str(parsed.get("group_name") or "").strip()
        if group_name not in req.available_groups:
            group_name = default_group

        important_raw = parsed.get("important")
        if isinstance(important_raw, bool):
            important = important_raw
        else:
            important = group_name.lower() == "assignments"

        roast_level = str(parsed.get("roast_level") or "medium").strip().lower()
        if roast_level not in ("gentle", "medium", "brutal"):
            roast_level = "medium"

        first_nudge_minutes = _parse_clamped_int(
            parsed.get("first_nudge_minutes"), min_val=0, max_val=1440
        )
        nudge_count = _parse_clamped_int(
            parsed.get("nudge_count"), min_val=1, max_val=6
        )

        return ParseReminderResponse(
            understood=True,
            title=title,
            due_at=due_at,
            group_name=group_name,
            important=important,
            roast_level=roast_level,  # type: ignore[arg-type]
            first_nudge_minutes=first_nudge_minutes,
            nudge_count=nudge_count,
            latency_ms=latency_ms,
        )
