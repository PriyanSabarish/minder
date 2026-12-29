"""Sarvam 105B Conversational service: tagged roast writer, 60s smallest step,
and natural-language reminder parser.

Uses model='sarvam-105b-conversations' on /v2/chat/completions with explicit
max_tokens and n=1 (reasoning always off).
"""

from __future__ import annotations

import json
import logging
import math
import random
import re
import time
import unicodedata
from collections.abc import Callable
from datetime import datetime, timedelta, timezone
from typing import Any, Literal

import httpx
from sarvamai import AsyncSarvamAI

from app.config import Settings
from app.errors import SarvamUpstreamError, translate_sarvam_error
from app.schemas import (
    BRIEFING_INDIC_PAIR_MAX_CHARS,
    BRIEFING_LATIN_PAIR_MAX_CHARS,
    BRIEFING_MAX_CHARS,
    CHAT_MODEL,
    WRITER_MAX_CHARS,
    BriefingRequest,
    BriefingResponse,
    BulbulLanguageCode,
    GreetingPair,
    NudgeReplyAction,
    NudgeReplyResponse,
    ParseReminderRequest,
    ParseReminderResponse,
    PrismEvaluateRequest,
    ReceiptBookContext,
    RoastRequest,
    RoastResponse,
    StepRequest,
    StepResponse,
    TaskRecord,
    VoicePackId,
    WriterSource,
)
from app.services.bulbul import lint_bulbul_script
from app.services.prism import PrismService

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
        "COMEDY FLAVOR — FLATMATE ONLY: Dry, observant close-friend or roommate callout based on "
        "what they are actually avoiding. Everyday human banter; do NOT make app complaints or "
        "over-the-top surreal exaggerations."
    ),
    "fed_up_app": (
        "COMEDY FLAVOR — FED-UP APP ONLY: Dry, understated self-awareness from the reminder app "
        "itself—mildly tired of pinging the exact same line again. No corny HR, strike, or battery jokes."
    ),
    "absurd_logic": (
        "COMEDY FLAVOR — ABSURD LOGIC ONLY: Deadpan literalism taking the delay one dry logical "
        "step too far. Keep it grounded in the real task; no corny museum, lawsuit, or heirloom clichés."
    ),
    "cold_resignation": (
        "COMEDY FLAVOR — COLD RESIGNATION ONLY: Flat, quiet, understated acceptance "
        "(low-energy drop). Drop all shouting, anger, and jokes—step back with tired, "
        "quiet disappointment. Do NOT yell, use <angry>/<shout>, or laugh."
    ),
}

_FLAVOR_ANGLES: dict[ComedyFlavor, tuple[str, ...]] = {
    "flatmate": (
        "pointing out how fast this would actually take if they just stood up",
        "calling out the quiet fake promise of five more minutes",
        "catching them pretending they did not just see the notification",
        "teasing the silent standoff with the exact same task",
        "guessing the next casual excuse before they even say it",
    ),
    "fed_up_app": (
        "wondering why notifications are even turned on for this one",
        "dryly questioning the point of picking a due time earlier",
        "keeping quiet score of how many times this title has popped up",
        "politely noting that tapping snooze does not count as progress",
        "asking if we are just rehearsing this reminder for fun now",
    ),
    "absurd_logic": (
        "treating the unfinished task like a permanent part of the room",
        "assuming they are waiting for a formal personal invitation to start",
        "acting like tomorrow is somehow a magically empty day",
        "checking if the task is supposed to finish itself while they watch",
        "casually offering to pencil it straight into next month instead",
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
_REPEATED_ELLIPSIS_RE = re.compile(r"(?:\.{2,}|…)(?:\s*(?:\.{2,}|…))+|\.{4,}")
_COLD_RESIGNATION_FORBIDDEN_TAG_RE = re.compile(
    r"</?(?:angry|shout)>|\[LAUGH\]", re.IGNORECASE
)

PARSE_ABSTAIN_MESSAGE = (
    "Couldn't understand a reminder from that audio. Please try again."
)

logger = logging.getLogger(__name__)


def _log_writer_event(
    *,
    op: Literal["roast", "briefing", "nudge", "gentle_closer", "step"],
    source: WriterSource,
    model: str,
    reason: str,
    latency_ms: float | None = None,
) -> None:
    log_fn = logger.warning if (source == "fallback" or reason != "ok") else logger.info
    if latency_ms is not None:
        log_fn(
            "[writer] op=%s source=%s model=%s reason=%s latency_ms=%.1f",
            op,
            source,
            model,
            reason,
            latency_ms,
        )
    else:
        log_fn(
            "[writer] op=%s source=%s model=%s reason=%s",
            op,
            source,
            model,
            reason,
        )

_VERCEL_ROAST_MAX_TOKENS = 800
_VERCEL_ROAST_TANGLISH_MAX_TOKENS = 1000
_VERCEL_BRIEFING_MAX_TOKENS = 1400
_VERCEL_BRIEFING_TANGLISH_MAX_TOKENS = 1600
_TERMINAL_SENTENCE_ENDINGS = (".", "!", "?", "।", "…")
_BULBUL_TAG_TOKEN_RE = re.compile(r"</?[a-zA-Z]+>|\[[A-Za-z]+\]")
_LEADING_PUNCT_RE = re.compile(r"^[\.,!\?;:\'’”\)\]\-—…]")
_TAMIL_UNICODE_RE = re.compile(r"[\u0B80-\u0BFF]")


def _is_tanglish(voice_pack: str, language_code: str = "en-IN") -> bool:
    return voice_pack == "tanglish_banter" or language_code == "ta-IN"


def _contains_tamil_script(text: str) -> bool:
    return bool(_TAMIL_UNICODE_RE.search(text))


def _ensure_no_tamil_ui(candidate: str, fallback_roman: str) -> str:
    """Deterministic guard guaranteeing zero Tamil Unicode (U+0B80..U+0BFF) in UI fields."""
    cleaned = _strip_all_tags(candidate)
    if (
        not cleaned
        or not has_meaningful_transcript(cleaned)
        or _contains_tamil_script(cleaned)
    ):
        return _strip_all_tags(fallback_roman)
    return cleaned


def _is_valid_tanglish_tts_briefing(
    candidate: str,
    first_greeting: GreetingPair | None,
) -> bool:
    """Verify Tanglish Bulbul spoken_briefing uses native Tamil script from the opening line.

    Rejects:
    - Any spoken_briefing containing zero Tamil Unicode characters.
    - Any spoken_briefing that literally copies the Romanized Latin `greetings[0]` at the start.
    - Any spoken_briefing whose opening prefix (first 45 chars after stripping tags) has zero Tamil
      (catches mixed responses where the opening line is Romanized Tanglish and only the tail is Tamil).
    """
    plain = _strip_all_tags(candidate)
    if not plain or not _contains_tamil_script(plain):
        return False
    if first_greeting is not None:
        g0 = f"{first_greeting.lead}{first_greeting.tail}".strip()
        if (
            len(g0) >= 6
            and not _contains_tamil_script(g0)
            and plain.lower().startswith(g0.lower())
        ):
            return False
    if not _contains_tamil_script(plain[:45]):
        return False
    return True


def _is_broken_fragment(
    text: str,
    *,
    finish_reason: str | None = None,
) -> bool:
    """Return True if a roast line is an obviously broken or mid-sentence cut-off fragment."""
    plain = _strip_all_tags(text)
    if not plain:
        return True
    if plain.count("(") != plain.count(")"):
        return True
    meaningful_words = [
        tok
        for tok in plain.split()
        if any(unicodedata.category(ch)[0] in ("L", "N") for ch in tok)
    ]
    if len(meaningful_words) < 2:
        return True
    if finish_reason == "length" and not plain.endswith(_TERMINAL_SENTENCE_ENDINGS):
        return True
    return False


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
        return (
            "Spoken pitch particles: lean naturally on casual Tamil inflection endings "
            "(ஆ?, ல?, தானே?, பாரு) with clean spacing around English words to unlock "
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


_VOICE_PACK_LANG: dict[VoicePackId, BulbulLanguageCode] = {
    "deadpan_en": "en-IN",
    "hinglish_drama": "hi-IN",
    "tanglish_banter": "ta-IN",
    "gentle_only": "en-IN",
}


def _parse_iso_keep_tz(value: str | None) -> datetime | None:
    """Parse an ISO-8601 timestamp preserving its original fixed timezone offset."""
    if not value:
        return None
    normalized = value.strip()
    if not normalized:
        return None
    if normalized.endswith("Z") or normalized.endswith("z"):
        normalized = normalized[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(normalized)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt
    except ValueError:
        return None


def _format_local_time_label(dt: datetime, ref_dt: datetime | None) -> str:
    """Format a timezone-aware datetime as crisp local UI time (e.g. '7:55 PM' or 'Tomorrow 9:00 AM')."""
    target = dt.astimezone(ref_dt.tzinfo) if (ref_dt is not None and ref_dt.tzinfo is not None) else dt
    hour12 = target.hour % 12 or 12
    ampm = "AM" if target.hour < 12 else "PM"
    time_str = f"{hour12}:{target.minute:02d} {ampm}"
    if ref_dt is not None:
        ref_local = ref_dt.astimezone(target.tzinfo)
        if target.date() == ref_local.date():
            return time_str
        if target.date() == (ref_local.date() + timedelta(days=1)):
            return f"Tomorrow {time_str}"
        return f"{target.strftime('%a')} {time_str}"
    return time_str


def _collapse_repeated_ellipses(text: str) -> str:
    return _REPEATED_ELLIPSIS_RE.sub("...", text)


def _strip_all_tags(text: str) -> str:
    cleaned = _ANY_TAG_RE.sub(" ", text)
    cleaned = _collapse_repeated_ellipses(cleaned)
    return re.sub(r"\s+", " ", cleaned).strip().strip('"').strip("'")


def _enforce_max_words(text: str, max_words: int = 14) -> str:
    words = text.split()
    if len(words) <= max_words:
        return text.strip()
    truncated = " ".join(words[:max_words]).rstrip(" ,;:-")
    if truncated and truncated[-1] not in ".!?।":
        truncated += "."
    return truncated


def _cap_single_bulbul_tag(text: str) -> str:
    """Keep at most ONE Bulbul tag (plus its matching closing emotion tag if used)."""
    kept_emotion: str | None = None
    used_tag = False

    def _replace(match: re.Match[str]) -> str:
        nonlocal kept_emotion, used_tag
        token = match.group(0)
        if token.startswith("</") and token.endswith(">"):
            tag_name = token[2:-1].lower()
            if kept_emotion is not None and tag_name == kept_emotion:
                kept_emotion = None
                return token
            return " "
        if used_tag:
            return " "
        used_tag = True
        if token.startswith("<") and token.endswith(">"):
            kept_emotion = token[1:-1].lower()
        return token

    collapsed = _BULBUL_TAG_TOKEN_RE.sub(_replace, text)
    return _collapse_repeated_ellipses(re.sub(r"\s+", " ", collapsed).strip())


def _briefing_pair_ceiling(
    language_code: BulbulLanguageCode,
    native_script: bool,
    *,
    is_tanglish: bool = False,
) -> int:
    # Tanglish UI greetings are always Romanized Latin (<= 32 chars).
    if is_tanglish:
        return BRIEFING_LATIN_PAIR_MAX_CHARS
    if native_script and language_code == "hi-IN":
        return BRIEFING_INDIC_PAIR_MAX_CHARS
    return BRIEFING_LATIN_PAIR_MAX_CHARS


def _sanitize_greeting_pair(
    raw_lead: Any,
    raw_tail: Any,
    *,
    max_chars: int,
    forbid_tamil: bool = False,
) -> GreetingPair | None:
    lead = _strip_all_tags(str(raw_lead or "")).strip()
    tail_clean = _strip_all_tags(str(raw_tail or "")).strip()
    if not lead or not has_meaningful_transcript(lead):
        return None
    if forbid_tamil and (
        _contains_tamil_script(lead) or _contains_tamil_script(tail_clean)
    ):
        return None
    tail = ""
    if tail_clean:
        tail = (
            tail_clean
            if _LEADING_PUNCT_RE.match(tail_clean)
            else f" {tail_clean}"
        )
    if len(lead) + len(tail) > max_chars:
        return None
    return GreetingPair(lead=lead, tail=tail)


def _time_bucket_from_hour(local_hour: int) -> str:
    if 5 <= local_hour < 12:
        return "morning"
    if 12 <= local_hour < 17:
        return "afternoon"
    if 17 <= local_hour < 22:
        return "evening"
    return "late_night"


def _build_local_briefing_fallback(
    req: BriefingRequest,
) -> tuple[list[GreetingPair], str, str]:
    """Deterministic, pack/script-aware fallback for greetings (3-5 pairs),
    spoken_briefing (Bulbul audio track), and spoken_briefing_ui (visual track).

    Dual-track Tanglish invariant: for tanglish_banter / ta-IN, greetings and
    spoken_briefing_ui are ALWAYS Romanized Tanglish (zero Tamil Unicode), while
    spoken_briefing is ALWAYS clipped native Pechu Tamil for Bulbul TTS.
    """
    is_gentle = req.gentle_mode or req.voice_pack == "gentle_only"
    is_tanglish = _is_tanglish(req.voice_pack, req.language_code)
    bucket = _time_bucket_from_hour(req.local_hour)
    tasks = list(req.carousel_tasks)
    all_zero_snooze = bool(tasks) and all(t.snooze_count == 0 for t in tasks)
    top_task = tasks[0] if tasks else None
    second_task = tasks[1] if len(tasks) > 1 else None
    pack = req.voice_pack
    native = req.native_script

    if is_gentle:
        if is_tanglish:
            pairs = [
                GreetingPair(lead="Medhuvaa", tail=" paathukalam."),
                GreetingPair(lead="Innaiku", tail=" no rush."),
                GreetingPair(lead="Oru step", tail=" podhum."),
                GreetingPair(lead="Parava illa,", tail=" rest edu."),
            ]
            spoken_tts = (
                "மெதுவா பாத்துக்கலாம். இன்னைக்கு எந்த அவசரமும் இல்ல, முடிஞ்சப்போ ஒன்னு மட்டும் பாரு, மீதி அப்புறம் இருக்கட்டும்."
            )
            spoken_ui = (
                "Medhuvaa paathukalam. Innaiku endha avasaramum illa, mudinjappo onnu mattum paaru, meedhi apram irukkattum."
            )
            return pairs, spoken_tts, spoken_ui

        if pack == "hinglish_drama":
            pairs = (
                [
                    GreetingPair(lead="आराम से,", tail=" कोई जल्दी नहीं."),
                    GreetingPair(lead="एक कदम", tail=" काफी है."),
                    GreetingPair(lead="आज हल्के", tail=" चलते हैं."),
                    GreetingPair(lead="सब ठीक,", tail=" साँस लो."),
                ]
                if native
                else [
                    GreetingPair(lead="Aaram se,", tail=" no rush."),
                    GreetingPair(lead="Ek step", tail=" kaafi hai."),
                    GreetingPair(lead="Aaj easy", tail=" chalte hain."),
                    GreetingPair(lead="Sab theek,", tail=" breathe."),
                ]
            )
            spoken = (
                "आराम से, कोई जल्दी नहीं। आज बस एक छोटा कदम काफी है, बाकी सब जब ठीक लगे तब देख लेंगे।"
                if native
                else "Aaram se, koi jaldi nahi. Aaj bas ek chhota step kaafi hai, baaki sab jab theek lage tab dekh lenge."
            )
            return pairs, spoken, spoken

        pairs = [
            GreetingPair(lead="Easy pace", tail=" today."),
            GreetingPair(lead="One thing", tail=" at a time."),
            GreetingPair(lead="No rush", tail=" right now."),
            GreetingPair(lead="Take a breath", tail=" first."),
        ]
        if bucket == "late_night":
            pairs[0] = GreetingPair(lead="Late night.", tail=" Rest up.")
            spoken = (
                "Late night. Rest up. Everything on your list can wait until tomorrow."
            )
        else:
            spoken = (
                "Easy pace today. Take a breath and pick just one small thing whenever you feel ready."
            )
        return pairs, spoken, spoken

    # Empty carousel ("all clear") — sarcastic flatmate disbelief
    if not tasks:
        if is_tanglish:
            pairs = [
                GreetingPair(lead="All clear?", tail=" Nijamaa?"),
                GreetingPair(lead="List kaali.", tail=" Sus."),
                GreetingPair(lead="Yaar nee?", tail=" Semma."),
                GreetingPair(lead="Zero pending.", tail=" Shock."),
            ]
            spoken_tts = (
                "எல்லாம் முடிச்சியா? நிஜமா? ஒரு task கூட pending இல்ல, நீ தானா இது இல்ல வேற யாராவது phone எடுத்தாங்களா."
            )
            spoken_ui = (
                "All clear? Nijamaa? Oru task kooda pending illa, nee dhaanaa idhu illa vera yaaravadhu phone eduthaangalaa."
            )
            return pairs, spoken_tts, spoken_ui

        if pack == "hinglish_drama":
            pairs = (
                [
                    GreetingPair(lead="सब क्लियर?", tail=" सच में?"),
                    GreetingPair(lead="List खाली.", tail=" शक है."),
                    GreetingPair(lead="आज क्या", tail=" खाया भाई?"),
                    GreetingPair(lead="Zero pending.", tail=" कमाल."),
                ]
                if native
                else [
                    GreetingPair(lead="Sab clear?", tail=" Sach mein?"),
                    GreetingPair(lead="List khaali.", tail=" Sus hai."),
                    GreetingPair(lead="Aaj kya", tail=" khaaya?"),
                    GreetingPair(lead="Zero pending.", tail=" Kamaal."),
                ]
            )
            spoken = (
                "सब क्लियर? सच में? एक भी reminder बाकी नहीं है, आज सच में काम कर लिया या सब mute करके बैठे हो."
                if native
                else "Sab clear? Sach mein? Ek bhi reminder baaki nahi hai, aaj sach mein kaam kar liya ya sab mute karke baithe ho."
            )
            return pairs, spoken, spoken

        pairs = [
            GreetingPair(lead="All clear?", tail=" Suspicious."),
            GreetingPair(lead="Empty deck.", tail=" Who are you?"),
            GreetingPair(lead="Zero pending.", tail=" Impressive."),
            GreetingPair(lead="No fires", tail=" for once."),
        ]
        if req.done_today > 0:
            pairs[1] = GreetingPair(lead=f"{req.done_today} done.", tail=" Show-off.")
        spoken = (
            "All clear? Suspicious. Not a single overdue task staring back at you—who are you and what did you do with my flatmate?"
        )
        return pairs, spoken, spoken

    # Non-empty carousel with zero snoozes: calm, tag-free check-in
    assert top_task is not None
    if all_zero_snooze:
        if is_tanglish:
            pairs = [
                GreetingPair(lead="Ippo time", tail=" aachu."),
                GreetingPair(lead="Chinna check-in", tail=" dhaan."),
                GreetingPair(lead="Idha mudikkalaam", tail=" vaa."),
                GreetingPair(lead="On time", tail=" nudge."),
            ]
            spoken_tts = (
                f"இப்போ time ஆச்சு. {top_task.title} இப்போ இருக்கு, drama இல்லாம அப்படியே முடிச்சு விட்டுடு."
            )
            spoken_ui = (
                f"Ippo time aachu. {top_task.title} ippo irukku, drama illaama appadiye mudichu vittudu."
            )
            return pairs, spoken_tts, spoken_ui

        if pack == "hinglish_drama":
            pairs = (
                [
                    GreetingPair(lead="टाइम हो गया.", tail=" निपटा दो."),
                    GreetingPair(lead="सीधा check-in.", tail=" नो ड्रामा."),
                    GreetingPair(lead="अभी आसान है.", tail=" कर लो."),
                    GreetingPair(lead="लिस्ट ready है.", tail=" चलो."),
                ]
                if native
                else [
                    GreetingPair(lead="Time ho gaya.", tail=" Nipta do."),
                    GreetingPair(lead="Quick check-in.", tail=" No drama."),
                    GreetingPair(lead="Abhi easy hai.", tail=" Kar lo."),
                    GreetingPair(lead="List ready.", tail=" Chalo."),
                ]
            )
            spoken = (
                f"टाइम हो गया, निपटा दो। {top_task.title} अभी due है, बस आराम से निपटा लो।"
                if native
                else f"Time ho gaya, nipta do. {top_task.title} abhi due hai, bas aaram se nipta lo."
            )
            return pairs, spoken, spoken

        pairs = [
            GreetingPair(lead="Right on cue.", tail=" Quick nudge."),
            GreetingPair(lead="Up now.", tail=" Zero drama."),
            GreetingPair(lead="Fresh card.", tail=" Easy win."),
            GreetingPair(lead="Good timing.", tail=" Ready?"),
        ]
        spoken = (
            f"Right on cue. {top_task.title} is up now—knock it out before it turns into a whole thing."
        )
        return pairs, spoken, spoken

    # Sarcastic flatmate fallback with active overdue/snoozed carousel tasks
    if is_tanglish:
        pairs = [
            GreetingPair(lead="Vandhuttiyaa?", tail=" List paaru."),
            GreetingPair(lead="Innum", tail=" appadiye irukku."),
            GreetingPair(lead="Seri, ippo", tail=" enna kadhai?"),
            GreetingPair(lead="Wait pannudhu", tail=" paaru."),
        ]
        extra_tts = f", அப்புறம் {second_task.title} வேற" if second_task else ""
        extra_ui = f", apram {second_task.title} vera" if second_task else ""
        spoken_tts = (
            f"வந்துட்டியா? List பாரு. {top_task.title}{extra_tts} இன்னும் அப்படியே உனக்காக wait பண்ணுது, இப்போவாவது முடிச்சுட்டு போ."
        )
        spoken_ui = (
            f"Vandhuttiyaa? List paaru. {top_task.title}{extra_ui} innum appadiye unakkaaga wait pannudhu, ippovaavadhu mudichuttu po."
        )
        return pairs, spoken_tts, spoken_ui

    if pack == "hinglish_drama":
        pairs = (
            [
                GreetingPair(lead="आ गए वापस?", tail=" बढ़िया."),
                GreetingPair(lead="लिस्ट अभी भी", tail=" यहीं है."),
                GreetingPair(lead="अब नया", tail=" बहाना क्या?"),
                GreetingPair(lead="सब इंतजार", tail=" कर रहे हैं."),
            ]
            if native
            else [
                GreetingPair(lead="Aa gaye?", tail=" Badhiya."),
                GreetingPair(lead="List abhi bhi", tail=" yahin hai."),
                GreetingPair(lead="Ab naya", tail=" bahaana kya?"),
                GreetingPair(lead="Sab wait", tail=" kar rahe."),
            ]
        )
        extra = (
            f" और साथ में {second_task.title} भी"
            if second_task and native
            else (f" aur saath mein {second_task.title} bhi" if second_task else "")
        )
        spoken = (
            f"आ गए वापस? बढ़िया। {top_task.title}{extra} अभी भी यहीं इंतज़ार कर रहा है, कम से कम एक तो आज निपटा दो।"
            if native
            else f"Aa gaye? Badhiya. {top_task.title}{extra} abhi bhi yahin wait kar raha hai, kam se kam ek toh aaj nipta do."
        )
        return pairs, spoken, spoken

    time_open = {
        "morning": GreetingPair(lead="Morning.", tail=" Same stand-off."),
        "afternoon": GreetingPair(lead="Afternoon.", tail=" Still dodging?"),
        "evening": GreetingPair(lead="Evening.", tail=" Still waiting."),
        "late_night": GreetingPair(lead="Still up?", tail=" So is this."),
    }[bucket]
    pairs = [
        time_open,
        GreetingPair(
            lead=f"{req.done_today} done." if req.done_today > 0 else "Fresh excuse?",
            tail=" Don't stop now." if req.done_today > 0 else " Let's hear it.",
        ),
        GreetingPair(lead="Back again.", tail=" List noticed."),
        GreetingPair(
            lead=f"{len(tasks)} waiting." if len(tasks) > 1 else "One left.",
            tail=" Looking at you.",
        ),
    ]
    extra_en = f" plus {second_task.title}" if second_task else ""
    lead_line = f"{pairs[0].lead}{pairs[0].tail}"
    spoken = (
        f"{lead_line} {top_task.title}{extra_en} is still sitting right there waiting on you—pick one and end the stare-down."
    )
    return pairs, spoken, spoken


def _script_rule_for_pack(voice_pack: VoicePackId, native_script: bool) -> str:
    language_code = _VOICE_PACK_LANG.get(voice_pack, "en-IN")
    if language_code == "en-IN" or voice_pack in ("deadpan_en", "gentle_only"):
        return (
            "Write strictly in natural English (Latin script only). "
            "Do NOT mix Hindi, Tamil, or regional slang words."
        )
    if language_code == "hi-IN":
        return (
            "Write Hindi words in native Devanagari script (natural spoken hostel Hinglish like "
            "अरे, भाई, यार, अभी, ठीक है) and keep everyday English nouns/verbs in English "
            "(snooze, traffic, ping, bill, parcel, rest). Never use Tamil script."
            if native_script
            else "Write natural Romanized Hinglish (Latin script only). Never use Devanagari or Tamil script."
        )
    if language_code == "ta-IN" or voice_pack == "tanglish_banter":
        banned_tamil = ", ".join(BANNED_FORMAL_TAMIL_WORDS)
        return (
            "PHONETIC CASUAL TAMIL (ANTI-NEWSREADER) FOR BULBUL AUDIO: Write clipped spoken Chennai Tanglish "
            "(native Tamil script) so Bulbul TTS sounds relaxed, NOT grammar-book Tamil. "
            "Use clipped spoken spellings: சரி, டா, திருப்பி, மறுபடி, குடுக்கலயா, குடுக்கணும், "
            "பண்றேன், பண்ணாம, இல்ல, வேணாம், இப்போ, வச்சுக்க, பாத்துக்கலாம், விடு, ஆச்சு, பாரு. "
            "NEVER write formal sandhi/ottru consonant doubles between words. "
            "KEEP ENGLISH DIRECTIONS & LOANWORDS in English (ping, rest, time, traffic, parcel, "
            "busy, late, left, right, table, dishes, sink) with clean spaces around English words "
            "(NEVER hyphen-glued). "
            f"BANNED formal/awkward Tamil words (NEVER use): {banned_tamil}. Never use Devanagari script."
        )
    return "Write naturally in clean conversational text."


def _gentle_closer_fallback_pair(
    voice_pack: VoicePackId, native_script: bool
) -> tuple[str, str]:
    if voice_pack == "tanglish_banter":
        return (
            "பரவாயில்ல, இன்னைக்கு இத விடு. நிம்மதியா rest எடு, நாளைக்கு பாத்துக்கலாம்.",
            "Parava illa, innaiku idha vidu. Nimmadhiyaa rest edu, naalaiku paathukalam.",
        )
    if voice_pack == "hinglish_drama":
        line = (
            "कोई बात नहीं, आज इसे रहने दो। आराम करो, कल देख लेंगे।"
            if native_script
            else "Koi baat nahi, aaj ise rehne do. Aaram karo, kal dekh lenge."
        )
        return line, line
    line = "No rush tonight. Leave it for now and take a breather."
    return line, line


def _gentle_closer_fallback(voice_pack: VoicePackId, native_script: bool) -> str:
    return _gentle_closer_fallback_pair(voice_pack, native_script)[0]


def _default_closer_fallback_pair(
    action: NudgeReplyAction,
    voice_pack: VoicePackId,
    native_script: bool,
    time_label: str | None = None,
) -> tuple[str, str]:
    if action == "gentle":
        return _gentle_closer_fallback_pair(voice_pack, native_script)
    if action == "done":
        if voice_pack == "tanglish_banter":
            return (
                "முடிச்சிட்டியா? செம்ம, list ல இருந்து எடுத்துடறேன்.",
                "Mudichittiya? Semma, list la irundhu eduthudaren.",
            )
        if voice_pack == "hinglish_drama":
            line = (
                "हो गया? वाह, अभी cross कर देता हूँ।"
                if native_script
                else "Ho gaya? Waah, abhi cross kar deta hoon."
            )
            return line, line
        line = "Finally. Crossing it off before you change your mind."
        return line, line
    if action == "reschedule":
        t = time_label or "later"
        if voice_pack == "tanglish_banter":
            return (
                f"சரி, {t} க்கு மறுபடி ping பண்றேன்.",
                f"Seri, {t} ku marubadi ping panren.",
            )
        if voice_pack == "hinglish_drama":
            line = (
                f"ठीक है यार, {t} पे फिर ping करूँगा।"
                if native_script
                else f"Theek hai yaar, {t} pe phir ping karunga."
            )
            return line, line
        line = f"Fair enough. Pinging you again at {t}."
        return line, line
    # excuse
    if voice_pack == "tanglish_banter":
        return (
            "சரி, அந்த excuse note பண்ணிட்டேன். பதினைஞ்சு நிமிஷத்துல மறுபடி வருவேன்.",
            "Seri, andha excuse note pannitten. 15 mins la marubadi varuven.",
        )
    if voice_pack == "hinglish_drama":
        line = (
            "ठीक है, ये excuse note कर लिया। पंद्रह मिनट में फिर मिलूँगा।"
            if native_script
            else "Theek hai, ye excuse note kar liya. 15 mins mein phir milunga."
        )
        return line, line
    line = "Excuse logged. Catching you again in fifteen minutes."
    return line, line


def _default_closer_fallback(
    action: NudgeReplyAction,
    voice_pack: VoicePackId,
    native_script: bool,
    time_label: str | None = None,
) -> str:
    return _default_closer_fallback_pair(
        action, voice_pack, native_script, time_label=time_label
    )[0]


class WriterService:
    """Async wrapper over sarvam-105b-conversations (/v2/chat/completions) with optional
    Vercel AI Gateway routing for generate_roast()."""

    def __init__(
        self,
        settings: Settings,
        *,
        client: Any | None = None,
        http_client_factory: Callable[[], httpx.AsyncClient] | None = None,
    ) -> None:
        self._settings = settings
        self._injected_client = client
        self._http_client_factory = http_client_factory
        self._cached_client: Any | None = None
        self.last_flavor: ComedyFlavor | None = None
        self.last_angle: str | None = None

    def _should_use_vercel_for_roast(self) -> bool:
        if not self._settings.roast_writer_configured:
            return False
        if self._injected_client is not None and self._http_client_factory is None:
            return False
        return True

    def _resolve_vercel_model(
        self,
        *,
        voice_pack: VoicePackId,
        language_code: BulbulLanguageCode,
    ) -> str:
        if (
            self._settings.roast_writer_tanglish_model
            and (voice_pack == "tanglish_banter" or language_code == "ta-IN")
        ):
            return self._settings.roast_writer_tanglish_model
        return self._settings.roast_writer_model

    def _resolve_vercel_roast_model(self, req: RoastRequest) -> str:
        return self._resolve_vercel_model(
            voice_pack=req.voice_pack,
            language_code=req.language_code,
        )

    async def _complete_vercel(
        self,
        *,
        model: str,
        system_prompt: str,
        user_prompt: str,
        max_tokens: int,
        temperature: float = 0.6,
    ) -> tuple[str, dict[str, int], float, str | None]:
        """Call Vercel AI Gateway OpenAI-compatible Chat Completions.

        - Sends only `temperature` (omits `top_p` because Anthropic models reject both).
        - For `google/*` models only, sends `reasoning_effort="minimal"` to prevent hidden
          thinking tokens from exhausting the output budget; retries once without
          `reasoning_effort` if the gateway returns HTTP 400.
        """
        url = f"{self._settings.ai_gateway_base_url}/chat/completions"
        headers = {
            "Authorization": f"Bearer {self._settings.ai_gateway_api_key}",
            "Content-Type": "application/json",
        }
        payload: dict[str, Any] = {
            "model": model,
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
            "max_tokens": max_tokens,
            "temperature": temperature,
        }
        sent_reasoning_effort = model.startswith("google/")
        if sent_reasoning_effort:
            payload["reasoning_effort"] = "minimal"

        client_cm = (
            self._http_client_factory()
            if self._http_client_factory is not None
            else httpx.AsyncClient(timeout=self._settings.chat_timeout_seconds)
        )

        t0 = time.perf_counter()
        try:
            async with client_cm as http_client:
                response = await http_client.post(url, headers=headers, json=payload)
                if response.status_code == 400 and sent_reasoning_effort:
                    logger.warning(
                        "vercel_roast retry_without_reasoning_effort model=%s status=400",
                        model,
                    )
                    retry_payload = {
                        k: v for k, v in payload.items() if k != "reasoning_effort"
                    }
                    response = await http_client.post(
                        url, headers=headers, json=retry_payload
                    )
                response.raise_for_status()
                data = response.json()
        except Exception as exc:
            raise translate_sarvam_error(exc) from exc
        latency_ms = round((time.perf_counter() - t0) * 1000, 1)

        content = ""
        finish_reason: str | None = None
        if isinstance(data, dict):
            choices = data.get("choices")
            if isinstance(choices, list) and choices:
                first = choices[0]
                if isinstance(first, dict):
                    raw_finish = first.get("finish_reason")
                    if isinstance(raw_finish, str) and raw_finish.strip():
                        finish_reason = raw_finish.strip()
                    msg = first.get("message")
                    if isinstance(msg, dict):
                        raw_msg_content = msg.get("content")
                        if isinstance(raw_msg_content, str):
                            content = raw_msg_content.strip()
                        elif isinstance(raw_msg_content, list):
                            parts = [
                                str(part.get("text") or "")
                                for part in raw_msg_content
                                if isinstance(part, dict)
                            ]
                            content = " ".join(p for p in parts if p).strip()

            usage_obj = data.get("usage")
            usage: dict[str, int] = {}
            if isinstance(usage_obj, dict):
                for field in ("prompt_tokens", "completion_tokens", "total_tokens"):
                    val = usage_obj.get(field)
                    if isinstance(val, (int, float)) and not isinstance(val, bool):
                        usage[field] = int(val)
        else:
            usage = {}

        return content, usage, latency_ms, finish_reason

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
        check_fragment: bool = False,
        finish_reason: str | None = None,
    ) -> tuple[str, Any]:
        cleaned_raw = _ANY_TAG_RE.sub(" ", raw_script) if strip_all_tags else raw_script
        if forbid_loud_tags and not strip_all_tags:
            cleaned_raw = _COLD_RESIGNATION_FORBIDDEN_TAG_RE.sub(" ", cleaned_raw)
        candidate = _collapse_repeated_ellipses(
            re.sub(r"\s+", " ", cleaned_raw).strip().strip('"').strip("'")
        )
        if not candidate or (
            check_fragment
            and _is_broken_fragment(candidate, finish_reason=finish_reason)
        ):
            candidate = fallback
        lint = lint_bulbul_script(candidate, max_chars=WRITER_MAX_CHARS)
        if not lint.valid or not lint.spoken_text_present:
            sanitized = lint.sanitized_text or fallback
            if strip_all_tags:
                sanitized = _ANY_TAG_RE.sub(" ", sanitized)
            elif forbid_loud_tags:
                sanitized = _COLD_RESIGNATION_FORBIDDEN_TAG_RE.sub(" ", sanitized)
            candidate = _collapse_repeated_ellipses(re.sub(r"\s+", " ", sanitized).strip())
            if check_fragment and _is_broken_fragment(
                candidate, finish_reason=finish_reason
            ):
                candidate = fallback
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
        is_tanglish = _is_tanglish(req.voice_pack, req.language_code)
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
        elif is_tanglish:
            banned_tamil = ", ".join(BANNED_FORMAL_TAMIL_WORDS)
            script_rule = (
                "PHONETIC CASUAL TAMIL (ANTI-NEWSREADER) FOR BULBUL AUDIO (`script`): Write clipped spoken "
                "Chennai Tanglish (native Tamil script) so Bulbul TTS sounds relaxed, NOT grammar-book Tamil. "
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
                f"BANNED formal/awkward Tamil words (NEVER use): {banned_tamil}. Never use Devanagari script.\n"
                "- DUAL-TRACK VISUAL UI (`script_ui`): Write the matching Romanized Tanglish translation "
                "in Latin script ONLY (zero Tamil Unicode, zero Devanagari, zero Bulbul tags)."
            )
        else:
            script_rule = (
                "Write Indic words in their native script and keep everyday English nouns/verbs in English."
                if req.native_script
                else "Write naturally in clean Romanized conversational text."
            )

        chosen_flavor: ComedyFlavor | None = None
        fallback_ui: str
        if effective_tone == "gentle":
            if is_tanglish:
                fallback = f"பரவாயில்ல, {req.task} இன்னைக்கு விடு. நிம்மதியா rest எடு, நாளைக்கு பாத்துக்கலாம்."
                fallback_ui = f"Parava illa, {req.task} innaiku vidu. Nimmadhiyaa rest edu, naalaiku paathukalam."
                gentle_examples = _GENTLE_FEW_SHOTS[("ta-IN", True)]
                output_instruction = (
                    'Return ONLY this strict JSON object (no markdown or commentary):\n'
                    '{"script": "<warm tag-free native Pechu Tamil for Bulbul TTS>", '
                    '"script_ui": "<matching Romanized Tanglish in Latin script only, zero Tamil Unicode, zero tags>"}'
                )
            else:
                fallback = f"Hey, leave {req.task} for now. Rest up, it can wait till tomorrow."
                fallback_ui = fallback
                gentle_examples = _GENTLE_FEW_SHOTS.get(
                    (req.language_code, req.native_script),
                    _GENTLE_FEW_SHOTS[("en-IN", True)],
                )
                output_instruction = "Return ONLY the plain reassuring spoken line."

            system_prompt = f"""You are a warm, grounded close friend speaking a brief reassuring reminder check-in.

RULES:
- Keep it plain, calm, human, and zero-guilt. Drop all jokes, sarcasm, teasing, and drama.
- Never mention snoozes, streaks, excuses, or deadlines.
- Rephrase the task naturally into spoken grammar instead of pasting a raw English verb phrase verbatim (keep everyday nouns/names, rewrite the verb cleanly in the active language).
- {script_rule}
- Write 1–2 short spoken sentences (<= 220 characters total).
- Plain spoken text ONLY: no tags of any kind, no angle brackets, no square brackets, no markdown, no emojis, no quotes.

EXAMPLES:
{gentle_examples}

{output_instruction}"""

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
                "Tag syntax reminder (optional, max 0–1 tag only if it helps spoken delivery): "
                "<confused>short opening... closing beat. (or plain deadpan text with zero tags.)"
            )

            if req.late_night:
                tone_rule = (
                    "Tone: Late-night check-in. Start with <whisper> and keep it to ONE short sentence."
                )
                if is_tanglish:
                    fallback = f"<whisper>இன்னும் முழிச்சிட்டே இருக்கியா... {req.task} இன்னும் wait பண்ணுது பாரு."
                    fallback_ui = f"Innum muzhichitte irukkiyaa... {req.task} innum wait pannudhu paaru."
                else:
                    fallback = f"<whisper>Still awake... and {req.task} is still waiting on you."
                    fallback_ui = f"Still awake... and {req.task} is still waiting on you."
                calm_examples = _CALM_FEW_SHOTS.get(
                    (req.voice_pack, True if is_tanglish else req.native_script),
                    _CALM_FEW_SHOTS[("deadpan_en", True)],
                )
                flavor_block = ""
                intonation_block = ""
                examples_block = f"\nFEW-SHOT EXAMPLES:\n{calm_examples}\n"
            elif effective_tone == "calm":
                if req.snooze_count == 0:
                    tone_rule = (
                        "Tone: Calm, normal on-time reminder (zero snoozes). Keep it clear, friendly, "
                        "and strictly tag-free: NO sarcasm, NO roasting, NO jokes, and NO Bulbul tags "
                        "(<...> or [...])."
                    )
                    if is_tanglish:
                        fallback = f"{req.task} இப்போ time ஆச்சு. மறக்காம முடிச்சுட்டு வா."
                        fallback_ui = f"{req.task} ippo time aachu. Marakkaama mudichuttu vaa."
                    else:
                        fallback = f"{req.task} is due now. Quick reminder whenever you're ready."
                        fallback_ui = fallback
                else:
                    tone_rule = (
                        "Tone: Breezy, light first nudge. Keep it friendly and crisp; "
                        "do NOT use <angry>, <shout>, or heavy dramatic tags."
                    )
                    if is_tanglish:
                        fallback = f"{req.task} இப்போ list ல இருக்கு. டக்குனு முடிச்சு விட்டுடு."
                        fallback_ui = f"{req.task} ippo list la irukku. Dakkunu mudichu vittudu."
                    else:
                        fallback = f"{req.task} is up. Quick side quest, zero drama."
                        fallback_ui = fallback
                calm_examples = _CALM_FEW_SHOTS.get(
                    (req.voice_pack, True if is_tanglish else req.native_script),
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
                        "clean periods or a single `...` beat (optional `<sad>` or `[SIGH]`), "
                        "and NEVER use `<angry>`, `<shout>`, or `[LAUGH]`."
                    )
                elif effective_tone == "roast" and req.roast_level >= 2:
                    pivot_rule = (
                        "Snooze 3 sharp callout: punchy, dry spoken timing; Bulbul tags are optional "
                        "(0–1 max, e.g. brief `<angry>...</angry>` or `[SIGH]` only when it genuinely improves delivery)."
                    )
                else:
                    pivot_rule = (
                        "Snooze 2 tease: light rising hook (`?` or `...`) landing on a clean deadpan drop; "
                        "tags are optional (0–1 max)."
                    )
                intonation_block = (
                    "\nWRITE FOR THE EAR (INTONATION CHOREOGRAPHY):\n"
                    "- Sound like a real person talking out loud—short, natural clauses with clean punctuation.\n"
                    f"- {pivot_rule}\n"
                    f"- {particle_guidance}\n"
                )
                if chosen_flavor == "cold_resignation":
                    tone_rule = (
                        "Intensity (Snooze 4+ — Cold Resignation): Drop all shouting and anger—"
                        "FORBID <angry>, <shout>, and [LAUGH]. Use flat, quiet, understated "
                        "resignation, optionally using <sad> or a single [SIGH] (0–1 tag max)."
                    )
                    tag_syntax_reminder = (
                        "Tag syntax reminder (optional, 0–1 max): "
                        "<sad>quiet exhausted opening...</sad> flat resigned follow-up, or plain deadpan text. "
                        "(NEVER use <angry>, <shout>, or [LAUGH].)"
                    )
                    if is_tanglish:
                        fallback = (
                            f"<sad>{req.task}... {req.snooze_count} snooze ஆச்சு.</sad> "
                            "சரி விடு, அது இங்கேயே இருக்கட்டும் போல."
                        )
                        fallback_ui = (
                            f"{req.task}... {req.snooze_count} snooze aachu. "
                            "Seri vidu, adhu ingeye irukkattum pola."
                        )
                    else:
                        fallback = (
                            f"<sad>{req.snooze_count} snoozes on {req.task}...</sad> "
                            "Fine, I guess it just lives on your list now."
                        )
                        fallback_ui = (
                            f"{req.snooze_count} snoozes on {req.task}... "
                            "Fine, I guess it just lives on your list now."
                        )
                elif effective_tone == "tease":
                    tone_rule = (
                        "Intensity (Snooze 2 — Tease): Dry, playful close-friend callout. "
                        "Bulbul tags are optional (0–1 max, e.g. <confused> or [LAUGH] only if natural). "
                        "Never use <angry> or <shout>."
                    )
                    if is_tanglish:
                        fallback = f"{req.task} மறுபடி snooze ஆ... இவ்ளோ clean ஆ ignore பண்றதுக்கு talent வேணும் பாரு."
                        fallback_ui = f"{req.task} marubadi snooze aa... ivlo clean aa ignore panradhukku talent venum paaru."
                    else:
                        fallback = (
                            f"{req.task} again... honestly, ignoring it this cleanly takes real focus."
                        )
                        fallback_ui = fallback
                elif req.roast_level >= 2:
                    tone_rule = (
                        "Intensity (Snooze 3 — Brutal): Sharp, dry, human callout about the delay or "
                        "excuse—not forced drama. Bulbul tags are optional (0–1 max, only when a brief "
                        "<angry>...</angry> or [SIGH] genuinely sharpens delivery; plain deadpan is great)."
                    )
                    if is_tanglish:
                        fallback = f"{req.task} மேல {req.snooze_count} snooze ஆச்சு. இன்னும் அப்படியே உனக்காக wait பண்ணுது பாரு."
                        fallback_ui = f"{req.task} mela {req.snooze_count} snooze aachu. Innum appadiye unakkaaga wait pannudhu paaru."
                    else:
                        fallback = (
                            f"{req.snooze_count} snoozes on {req.task}. At this point it's basically part of the furniture."
                        )
                        fallback_ui = fallback
                else:
                    tone_rule = (
                        "Intensity (Snooze 3 — Medium): Sharp observational callout referencing past "
                        "excuses if given. Bulbul tags are optional (0–1 max, only when natural)."
                    )
                    if is_tanglish:
                        fallback = f"{req.task} மேல {req.snooze_count} snooze ஆச்சு. விட்ட இடத்துலயே இன்னும் இருக்கு பாரு."
                        fallback_ui = f"{req.task} mela {req.snooze_count} snooze aachu. Vitta edathulaye innum irukku paaru."
                    else:
                        fallback = (
                            f"{req.snooze_count} snoozes on {req.task}. Still sitting right where you left it."
                        )
                        fallback_ui = fallback

            output_instruction = (
                'Return ONLY this strict JSON object (no markdown or commentary):\n'
                '{"script": "<clipped native Pechu Tamil for Bulbul TTS (optional 0-1 Bulbul tag)>", '
                '"script_ui": "<matching Romanized Tanglish in Latin script ONLY, zero Tamil Unicode, zero tags>"}'
                if is_tanglish
                else "Return ONLY the single spoken line."
            )

            system_prompt = f"""You are a sharp, observant close friend speaking a brief, funny reminder nudge out loud for Bulbul v4 Pro TTS.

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
- Write for the ear: 1–2 natural spoken sentences, 8–22 words total, <= 240 characters (hard max 350 including tags). Sound like a real human talking, not brand copy, a stand-up bit, or corporate/LinkedIn quips.
- BANNED CLICHÉS (never use): "Bold strategy", "Future you", "You've got this", "Friendly reminder", "Procrastination", "Just do it", "Tick tock", "No excuses", "Time is running out", "Rise and grind", "Overtime", "Labor complaint", "Rent-free".
{intonation_block}
BULBUL V4 PRO TAG DISCIPLINE:
- Tags are OPTIONAL (0–1 max total; prefer plain deadpan speech unless a single tag genuinely elevates spoken delivery).
- If used, ONLY official English tags: <happy>, <sad>, <angry>, <fear>, <confused>, <lust>, <whisper>, <shout>, [LAUGH], [CRY], [SIGH], [COUGH]. Never close sound tags.
- {tag_syntax_reminder}
- No markdown, no emojis, no hashtags, no surrounding quotes, no stage directions in parentheses.
{examples_block}
{output_instruction}"""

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

        use_vercel = self._should_use_vercel_for_roast()
        finish_reason: str | None = None
        if use_vercel:
            used_model = self._resolve_vercel_roast_model(req)
            try:
                raw_content, usage, latency_ms, finish_reason = await self._complete_vercel(
                    model=used_model,
                    system_prompt=system_prompt,
                    user_prompt="\n".join(user_parts),
                    max_tokens=(
                        _VERCEL_ROAST_TANGLISH_MAX_TOKENS
                        if is_tanglish
                        else _VERCEL_ROAST_MAX_TOKENS
                    ),
                    temperature=temperature,
                )
            except Exception:
                _log_writer_event(
                    op="roast",
                    source="fallback",
                    model=used_model,
                    reason="http_error",
                )
                raise
        else:
            used_model = CHAT_MODEL
            try:
                raw_content, usage, latency_ms = await self._complete(
                    system_prompt=system_prompt,
                    user_prompt="\n".join(user_parts),
                    max_tokens=260 if is_tanglish else 140,
                    temperature=temperature,
                    top_p=top_p,
                )
            except Exception:
                _log_writer_event(
                    op="roast",
                    source="fallback",
                    model=used_model,
                    reason="http_error",
                )
                raise

        fallback_reason: str | None = None
        if is_tanglish:
            parsed = _extract_json_object(raw_content)
            if isinstance(parsed, dict) and parsed.get("script") is not None:
                raw_script_text = str(parsed.get("script") or "")
                raw_ui_text = str(parsed.get("script_ui") or "")
            else:
                # Resilient fallback if model returned plain text instead of JSON
                raw_script_text = raw_content
                raw_ui_text = ""
                fallback_reason = "bad_json"
        else:
            raw_script_text = raw_content
            raw_ui_text = ""

        strip_all_tags = (
            effective_tone == "gentle"
            or (effective_tone == "calm" and req.snooze_count == 0)
        )
        pre_cleaned = (
            _ANY_TAG_RE.sub(" ", raw_script_text) if strip_all_tags else raw_script_text
        )
        if chosen_flavor == "cold_resignation" and not strip_all_tags:
            pre_cleaned = _COLD_RESIGNATION_FORBIDDEN_TAG_RE.sub(" ", pre_cleaned)
        pre_candidate = _collapse_repeated_ellipses(
            re.sub(r"\s+", " ", pre_cleaned).strip().strip('"').strip("'")
        )
        was_fragment = not pre_candidate or _is_broken_fragment(
            pre_candidate, finish_reason=finish_reason
        )

        script, lint = self._finalize_script(
            raw_script_text,
            fallback,
            strip_all_tags=strip_all_tags,
            forbid_loud_tags=(chosen_flavor == "cold_resignation"),
            check_fragment=True,
            finish_reason=finish_reason,
        )

        script_fell_back = (
            script == fallback and raw_script_text.strip() != fallback.strip()
        )
        if script_fell_back and fallback_reason is None:
            fallback_reason = "fragment" if was_fragment else "lint_failed"

        if is_tanglish and not _contains_tamil_script(script):
            script, lint = self._finalize_script(
                fallback,
                fallback,
                strip_all_tags=strip_all_tags,
                forbid_loud_tags=(chosen_flavor == "cold_resignation"),
            )
            script_fell_back = True
            if fallback_reason is None:
                fallback_reason = "missing_tamil_tts"

        if is_tanglish:
            ui_had_tamil = _contains_tamil_script(raw_ui_text)
            script_ui = _ensure_no_tamil_ui(raw_ui_text, fallback_ui)
            if ui_had_tamil and fallback_reason is None:
                fallback_reason = "tamil_ui_leak"
            elif (
                not _strip_all_tags(raw_ui_text)
                and fallback_reason is None
            ):
                fallback_reason = "empty_ui"
        else:
            script_ui = _strip_all_tags(script)

        if fallback_reason is not None:
            source: WriterSource = "fallback"
        elif use_vercel:
            source = "vercel"
        else:
            source = "sarvam"
            if not self._settings.roast_writer_configured:
                fallback_reason = "no_key"

        _log_writer_event(
            op="roast",
            source=source,
            model=used_model,
            reason=fallback_reason or "ok",
            latency_ms=latency_ms,
        )

        if use_vercel:
            fallback_used = script_fell_back or source == "fallback"
            log_fn = (
                logger.warning
                if (fallback_used or finish_reason == "length")
                else logger.info
            )
            log_fn(
                "vercel_roast model=%s lang=%s tone=%s finish_reason=%s chars=%d latency_ms=%.1f usage=%s fallback_used=%s",
                used_model,
                req.language_code,
                effective_tone,
                finish_reason,
                len(script),
                latency_ms,
                usage,
                fallback_used,
            )

        return RoastResponse(
            script=script,
            script_ui=script_ui,
            model=used_model,
            source=source,
            fallback_reason=fallback_reason,
            tone_mode=effective_tone,
            lint=lint,
            latency_ms=latency_ms,
            usage=usage,
        )

    async def generate_briefing(self, req: BriefingRequest) -> BriefingResponse:
        """Generate a hybrid flatmate greeting deck (3-5 pairs) + spoken carousel briefing."""
        is_gentle = req.gentle_mode or req.voice_pack == "gentle_only"
        is_tanglish = _is_tanglish(req.voice_pack, req.language_code)
        tasks = list(req.carousel_tasks)
        all_zero_snooze = bool(tasks) and all(t.snooze_count == 0 for t in tasks)
        must_strip_tags = is_gentle or all_zero_snooze
        pair_ceiling = _briefing_pair_ceiling(
            req.language_code, req.native_script, is_tanglish=is_tanglish
        )
        fallback_pairs, fallback_spoken, fallback_spoken_ui = (
            _build_local_briefing_fallback(req)
        )

        style = _VOICE_PACK_STYLE.get(req.voice_pack, _VOICE_PACK_STYLE["deadpan_en"])
        script_rule = _script_rule_for_pack(req.voice_pack, req.native_script)
        bucket = _time_bucket_from_hour(req.local_hour)

        if is_tanglish:
            briefing_schema_line = (
                '{"greetings": [{"lead": "...", "tail": "..."}, ...], '
                '"spoken_briefing": "<clipped native Pechu Tamil (Tamil script) for Bulbul TTS>", '
                '"spoken_briefing_ui": "<matching Romanized Tanglish in Latin script only, zero tags>"}'
            )
            dual_track_rule = (
                "\nDUAL-TRACK TANGLISH RULE (CRITICAL — NEVER MIX TRACKS):\n"
                "- VISUAL TRACK (`greetings` and `spoken_briefing_ui`): MUST be natural Romanized Tanglish "
                "(Latin script ONLY — ZERO Tamil Unicode characters, ZERO tags).\n"
                "- BULBUL AUDIO TRACK (`spoken_briefing`): MUST be clipped spoken Chennai Pechu Tamil "
                "(native Tamil Unicode script + ONLY everyday English loanwords like parcel, bill, list, charger, "
                "landlord, rest, time). NEVER copy Romanized Tanglish words from `greetings[0]` into `spoken_briefing`!\n"
                "- OPENING LINE SYNC: `spoken_briefing` MUST open with the NATIVE TAMIL SCRIPT translation of "
                "`greetings[0]` (starting in native Tamil script from the very first clause), while "
                "`spoken_briefing_ui` opens with Romanized `greetings[0]`.\n"
            )
            gentle_opening_rule = (
                "Open directly with the NATIVE TAMIL SCRIPT equivalent of `greetings[0]` (NEVER copy Romanized Latin "
                "Tanglish words into `spoken_briefing`) and flow naturally into one calm, supportive native Tamil "
                "sentence reminding them there is no rush.\n"
                '   - Example: {"greetings": [{"lead": "Medhuvaa", "tail": " paathukalam."}], '
                '"spoken_briefing": "மெதுவா பாத்துக்கலாம். இன்னைக்கு எந்த அவசரமும் இல்ல, முடிஞ்சப்போ ஒன்னு மட்டும் பாரு.", '
                '"spoken_briefing_ui": "Medhuvaa paathukalam. Innaiku endha avasaramum illa, mudinjappo onnu mattum paaru."}'
            )
            std_opening_rule = (
                "MUST open directly with the NATIVE TAMIL SCRIPT equivalent of `greetings[0]` (NEVER copy Romanized "
                "Tanglish words like 'Vandhuttiyaa' or 'paaru' into `spoken_briefing`—write them in native Tamil "
                "script like 'வந்துட்டியா? List பாரு.') and flow seamlessly in ONE cohesive spoken Chennai Pechu Tamil "
                "flatmate check-in into a sarcastic, context-aware summary of the carousel reminders.\n"
                '- Example: {"greetings": [{"lead": "Vandhuttiyaa?", "tail": " List paaru."}], '
                '"spoken_briefing": "வந்துட்டியா? List பாரு. Front door ல இருக்க parcel இன்னும் உள்ள வரல, landlord reply உம் pending.", '
                '"spoken_briefing_ui": "Vandhuttiyaa? List paaru. Front door la irukka parcel innum ulla varala, landlord reply um pending."}'
            )
        else:
            briefing_schema_line = (
                '{"greetings": [{"lead": "...", "tail": "..."}, ...], "spoken_briefing": "..."}'
            )
            dual_track_rule = ""
            gentle_opening_rule = (
                "Open directly with `greetings[0]` (same warm opening vibe shown on screen) and flow naturally "
                "into one calm, supportive sentence reminding them there is no rush."
            )
            std_opening_rule = (
                "MUST open directly with `greetings[0]` (the exact opening vibe shown in `.greet`) and flow "
                "seamlessly in ONE cohesive spoken flatmate check-in into a sarcastic, context-aware summary of the carousel reminders."
            )

        if is_gentle:
            system_prompt = f"""You are a warm, calm, grounded close friend greeting someone as they open their reminders app.

OUTPUT SCHEMA (return ONLY this strict JSON object, no markdown or commentary):
{briefing_schema_line}

RULES:
1. SAFETY & TONE (MANDATORY):
   - 100% warm, calm, reassuring, zero-guilt, zero-sarcasm, zero jokes, zero snooze counts, zero deadline pressure.
   - Strictly tag-free: NEVER emit <...> or [...] tags, markdown, emojis, or repeated ellipses ("... ...").
2. GREETINGS (3 to 5 varied pairs):
   - Each pair splits one short flatmate line into a bold "lead" and muted "tail" that render inline side-by-side (`lead` + `tail`).
   - Keep each combined `lead` + `tail` tight (~18-26 visual characters) so it never clips on a 390px iPhone screen.
   - Vary each pair across gentle lenses: time-of-day warmth, taking one small step, acknowledging wins if done_today > 0, gentle habit check-in, or permission to rest.
3. SPOKEN_BRIEFING (<= 260 characters, hard max {BRIEFING_MAX_CHARS}):
   - {gentle_opening_rule}
   - Never recite raw task titles robotically or mention snooze counts.
4. LANGUAGE & SCRIPT:
   - {script_rule}{dual_track_rule}"""
            user_lines = [
                f"Voice pack: {req.voice_pack}",
                f"Language: {req.language_code} (native_script={req.native_script})",
                f"Local hour: {req.local_hour}:00 ({bucket})",
                f"Completed today: {req.done_today}",
                f"Open cards count: {len(tasks)}",
            ]
            if req.habits:
                habits_str = ", ".join(
                    f"{h.name} ({h.done}/{h.target})" for h in req.habits[:4]
                )
                user_lines.append(f"Habits: {habits_str}")
            temperature = 0.4
        else:
            particle_guidance = _pitch_particle_rule(req.voice_pack, req.native_script)
            if not tasks:
                situation_rule = (
                    "ALL CLEAR SITUATION: The carousel is completely empty (0 overdue/due cards). "
                    "Play up warm, dry flatmate disbelief—tease them for being suspiciously productive "
                    "or actually clearing their board."
                )
                tag_rule = (
                    "Bulbul tags in spoken_briefing are OPTIONAL (0-1 max, e.g. <happy> or [LAUGH] "
                    "only if natural; plain deadpan is great). NEVER put tags in greetings."
                )
            elif all_zero_snooze:
                situation_rule = (
                    "ON-TIME SITUATION (0 snoozes on every carousel card): Keep the check-in crisp, "
                    "friendly, observant, and strictly tag-free—no harsh roasting or snooze jokes."
                )
                tag_rule = (
                    "Strictly tag-free: NEVER use <...> or [...] tags in either greetings or spoken_briefing."
                )
            else:
                situation_rule = (
                    "ACTIVE CAROUSEL SITUATION: Reference the REAL undone situations sitting on the carousel "
                    "(e.g. wet laundry, someone's charger, parcel at the front door, unpaid bill, landlord text) "
                    "with sharp, warm flatmate sarcasm—NEVER paste raw task titles like a robot and NEVER just "
                    "recite snooze counts. Blend time of day, wins (done_today), repeat excuse, or habits when relevant."
                )
                tag_rule = (
                    "Bulbul tags in spoken_briefing are OPTIONAL (0-1 max total—ONLY official English tags: "
                    "<happy>, <sad>, <angry>, <fear>, <confused>, <whisper>, [LAUGH], [SIGH]; never close sound tags). "
                    "NEVER put tags in greetings."
                )

            system_prompt = f"""You are a sharp, observant flatmate greeting the user as they open Minder (a voice-first reminder app).

OUTPUT SCHEMA (return ONLY this strict JSON object, no markdown or commentary):
{briefing_schema_line}

PERSONA & CRAFT:
- Voice pack style: {style}
- {script_rule}
- {particle_guidance}
- {situation_rule}
- LOGIC & POSSESSION: Understand what each task actually means in real life before joking about it (who holds the item, whether it is an errand vs bill vs reply).
- BANNED CLICHÉS: "Bold strategy", "Future you", "You've got this", "Friendly reminder", "Procrastination", "Just do it", "Tick tock", "Rise and grind", "Rent-free", "Overtime".
- Never insult the user's intelligence or worth—tease the avoidance with warmth underneath.{dual_track_rule}

GREETINGS DECK (3 to 5 varied pairs):
- Each pair splits ONE punchy line into bold "lead" + muted "tail" rendered inline (`lead` + `tail`).
- TARGET ~18-26 visual characters combined (`lead` + `tail`) so `.greet` NEVER clips on a 390px iPhone.
- Make every pair a DISTINCT lens across the user's live context (pick from: real task context, wins/momentum if done_today > 0, time-of-day flatmate check-in, repeat excuse callback if given, habits pulse, snooze tease, or all-clear disbelief).
- No tags, no emojis, no markdown, no repeated ellipses ("... ...").

SPOKEN_BRIEFING (<= 290 characters, hard max {BRIEFING_MAX_CHARS}):
- {std_opening_rule}
- Sound natural when spoken aloud by Bulbul v4 Pro TTS (clean punctuation, no robotic list-reading, no repeated ellipses like "... ...").
- {tag_rule}"""

            user_lines = [
                f"Voice pack: {req.voice_pack}",
                f"Language: {req.language_code} (native_script={req.native_script})",
                f"Local hour: {req.local_hour}:00 ({bucket})",
                f"Completed today: {req.done_today}",
                f"Total snoozes today: {req.snoozes_today}",
            ]
            if req.top_excuse:
                user_lines.append(f"Repeat excuse: {req.top_excuse}")
            if req.habits:
                habits_str = ", ".join(
                    f"{h.name}: {h.done}/{h.target}" for h in req.habits[:4]
                )
                user_lines.append(f"Habits pulse: {habits_str}")
            if tasks:
                task_lines = []
                for idx, t in enumerate(tasks, start=1):
                    overdue_note = (
                        f"{t.minutes_overdue}m overdue"
                        if t.minutes_overdue > 0
                        else "due now"
                    )
                    gentle_note = ", gentle" if t.gentle_mode else ""
                    task_lines.append(
                        f"  {idx}. {t.title} [{t.group_name}] ({overdue_note}, {t.snooze_count} snoozes{gentle_note})"
                    )
                user_lines.append("Carousel reminders:\n" + "\n".join(task_lines))
            else:
                user_lines.append("Carousel reminders: NONE (all clear)")
            temperature = 0.78

        use_vercel = self._should_use_vercel_for_roast()
        finish_reason: str | None = None
        if use_vercel:
            used_model = self._resolve_vercel_model(
                voice_pack=req.voice_pack,
                language_code=req.language_code,
            )
            try:
                raw_content, usage, latency_ms, finish_reason = await self._complete_vercel(
                    model=used_model,
                    system_prompt=system_prompt,
                    user_prompt="\n".join(user_lines),
                    max_tokens=(
                        _VERCEL_BRIEFING_TANGLISH_MAX_TOKENS
                        if is_tanglish
                        else _VERCEL_BRIEFING_MAX_TOKENS
                    ),
                    temperature=temperature,
                )
            except Exception:
                _log_writer_event(
                    op="briefing",
                    source="fallback",
                    model=used_model,
                    reason="http_error",
                )
                raise
        else:
            used_model = CHAT_MODEL
            try:
                raw_content, usage, latency_ms = await self._complete(
                    system_prompt=system_prompt,
                    user_prompt="\n".join(user_lines),
                    max_tokens=620 if is_tanglish else 480,
                    temperature=temperature,
                    top_p=0.95,
                )
            except Exception:
                _log_writer_event(
                    op="briefing",
                    source="fallback",
                    model=used_model,
                    reason="http_error",
                )
                raise

        parsed = _extract_json_object(raw_content)
        fallback_reason: str | None = "bad_json" if not parsed else None

        # Sanitize greetings (3-5 distinct pairs; Tanglish always Romanized <= 32 chars)
        clean_greetings: list[GreetingPair] = []
        seen_keys: set[str] = set()
        greeting_tamil_leak = False
        raw_greetings = parsed.get("greetings")
        if isinstance(raw_greetings, list):
            for item in raw_greetings:
                if not isinstance(item, dict):
                    continue
                if is_tanglish and (
                    _contains_tamil_script(str(item.get("lead") or ""))
                    or _contains_tamil_script(str(item.get("tail") or ""))
                ):
                    greeting_tamil_leak = True
                pair = _sanitize_greeting_pair(
                    item.get("lead"),
                    item.get("tail"),
                    max_chars=pair_ceiling,
                    forbid_tamil=is_tanglish,
                )
                if pair is None:
                    continue
                dedupe_key = f"{pair.lead}{pair.tail}".strip().lower()
                if dedupe_key in seen_keys:
                    continue
                seen_keys.add(dedupe_key)
                clean_greetings.append(pair)
                if len(clean_greetings) >= 5:
                    break

        greetings_fallback_used = len(clean_greetings) == 0
        if greetings_fallback_used and fallback_reason is None:
            fallback_reason = "tamil_ui_leak" if greeting_tamil_leak else "bad_greetings"
        if len(clean_greetings) < 3:
            for fb_pair in fallback_pairs:
                if len(clean_greetings) >= 4:
                    break
                dedupe_key = f"{fb_pair.lead}{fb_pair.tail}".strip().lower()
                if dedupe_key not in seen_keys:
                    seen_keys.add(dedupe_key)
                    clean_greetings.append(fb_pair)

        # Ensure at least 3 pairs even in degenerate edge cases
        if len(clean_greetings) < 3:
            for fb_pair in fallback_pairs:
                if len(clean_greetings) >= 3:
                    break
                clean_greetings.append(fb_pair)

        # Sanitize spoken_briefing (<= 320 chars, 0-1 Bulbul tag max, 0 tags in gentle/all-zero-snooze)
        raw_spoken = str(parsed.get("spoken_briefing") or "").strip()
        if not must_strip_tags and raw_spoken:
            raw_spoken = _cap_single_bulbul_tag(raw_spoken)

        cleaned_raw = _ANY_TAG_RE.sub(" ", raw_spoken) if must_strip_tags else raw_spoken
        candidate = _collapse_repeated_ellipses(
            re.sub(r"\s+", " ", cleaned_raw).strip().strip('"').strip("'")
        )
        if not candidate or _is_broken_fragment(
            candidate, finish_reason=finish_reason
        ):
            candidate = fallback_spoken
            if fallback_reason is None:
                fallback_reason = "fragment"

        lint = lint_bulbul_script(candidate, max_chars=BRIEFING_MAX_CHARS)
        if not lint.valid or not lint.spoken_text_present:
            sanitized = lint.sanitized_text or fallback_spoken
            if must_strip_tags:
                sanitized = _ANY_TAG_RE.sub(" ", sanitized)
            else:
                sanitized = _cap_single_bulbul_tag(sanitized)
            candidate = _collapse_repeated_ellipses(
                re.sub(r"\s+", " ", sanitized).strip()
            )
            if not candidate or _is_broken_fragment(
                candidate, finish_reason=finish_reason
            ):
                candidate = fallback_spoken
                if fallback_reason is None:
                    fallback_reason = "lint_failed"
            lint = lint_bulbul_script(candidate, max_chars=BRIEFING_MAX_CHARS)

        if not lint.spoken_text_present or len(candidate) > BRIEFING_MAX_CHARS:
            candidate = fallback_spoken[:BRIEFING_MAX_CHARS].rstrip()
            lint = lint_bulbul_script(candidate, max_chars=BRIEFING_MAX_CHARS)
            if fallback_reason is None:
                fallback_reason = "lint_failed"

        # Deterministic native-Tamil audio guard for Tanglish:
        # Bulbul ta-IN MUST receive native Tamil script from the opening line (never Romanized Tanglish).
        if is_tanglish and not _is_valid_tanglish_tts_briefing(
            candidate, clean_greetings[0] if clean_greetings else None
        ):
            candidate = fallback_spoken[:BRIEFING_MAX_CHARS].rstrip()
            lint = lint_bulbul_script(candidate, max_chars=BRIEFING_MAX_CHARS)
            if fallback_reason is None:
                fallback_reason = "missing_tamil_tts"
            # Keep opening greeting aligned with fallback_spoken when audio fell back
            if fallback_pairs:
                fb0 = fallback_pairs[0]
                fb0_key = f"{fb0.lead}{fb0.tail}".strip().lower()
                rest = [
                    g
                    for g in clean_greetings
                    if f"{g.lead}{g.tail}".strip().lower() != fb0_key
                ]
                clean_greetings = [fb0, *rest][:5]

        if is_tanglish:
            raw_spoken_ui = str(parsed.get("spoken_briefing_ui") or "")
            if candidate == fallback_spoken:
                spoken_briefing_ui = fallback_spoken_ui
            else:
                if _contains_tamil_script(raw_spoken_ui) and fallback_reason is None:
                    fallback_reason = "tamil_ui_leak"
                spoken_briefing_ui = _ensure_no_tamil_ui(
                    raw_spoken_ui, fallback_spoken_ui
                )
        else:
            spoken_briefing_ui = _strip_all_tags(candidate)

        if fallback_reason is not None:
            source: WriterSource = "fallback"
        elif use_vercel:
            source = "vercel"
        else:
            source = "sarvam"
            if not self._settings.roast_writer_configured:
                fallback_reason = "no_key"

        _log_writer_event(
            op="briefing",
            source=source,
            model=used_model,
            reason=fallback_reason or "ok",
            latency_ms=latency_ms,
        )

        if use_vercel:
            spoken_fallback_used = (
                candidate == fallback_spoken
                and raw_spoken.strip() != fallback_spoken.strip()
            )
            log_fn = (
                logger.warning
                if (greetings_fallback_used or spoken_fallback_used or finish_reason == "length")
                else logger.info
            )
            log_fn(
                "vercel_briefing model=%s lang=%s gentle=%s finish_reason=%s pairs=%d chars=%d latency_ms=%.1f usage=%s fallback_used=%s",
                used_model,
                req.language_code,
                is_gentle,
                finish_reason,
                len(clean_greetings),
                len(candidate),
                latency_ms,
                usage,
                greetings_fallback_used or spoken_fallback_used,
            )

        return BriefingResponse(
            greetings=clean_greetings,
            spoken_briefing=candidate,
            spoken_briefing_ui=spoken_briefing_ui,
            model=used_model,
            source=source,
            fallback_reason=fallback_reason,
            lint=lint,
            latency_ms=latency_ms,
            usage=usage,
        )

    async def generate_step(self, req: StepRequest) -> StepResponse:
        style = _VOICE_PACK_STYLE.get(req.voice_pack, _VOICE_PACK_STYLE["deadpan_en"])
        is_tanglish = _is_tanglish(req.voice_pack, req.language_code)
        tanglish_rule = (
            " DUAL-TRACK TANGLISH: Write smallest_step in plain Romanized Tanglish/English "
            "(Latin script ONLY, zero Tamil Unicode) and write spoken_script in clipped warm "
            "Chennai Pechu Tamil (native Tamil script + English nouns) for Bulbul TTS."
            if is_tanglish
            else ""
        )
        system_prompt = (
            "You help an overwhelmed user shrink a daunting reminder into ONE concrete, "
            "zero-friction first action that takes 60 seconds or less. "
            f"Persona for spoken_script: {style} Keep the tone soft and encouraging (no roasting).{tanglish_rule} "
            'Return strict JSON only: {"smallest_step": "...", "spoken_script": "...", "estimated_seconds": 60}. '
            "smallest_step must be plain UI text <= 120 chars with no tags or emojis. "
            "spoken_script must be <= 260 chars and may optionally use [SIGH] or <happy> only."
        )
        user_prompt = f"Task: {req.task}\nLanguage: {req.language_code}"
        if req.excuse:
            user_prompt += f"\nUser said: {req.excuse}"

        try:
            raw_content, _usage, latency_ms = await self._complete(
                system_prompt=system_prompt,
                user_prompt=user_prompt,
                max_tokens=220 if is_tanglish else 180,
                temperature=0.5,
            )
        except Exception:
            _log_writer_event(
                op="step",
                source="fallback",
                model=CHAT_MODEL,
                reason="http_error",
            )
            raise

        parsed = _extract_json_object(raw_content)
        fallback_reason: str | None = "bad_json" if not parsed else None
        fallback_step = (
            f"Modhalla {req.task} ku oru chinna 60-second step mattum start pannu."
            if is_tanglish
            else f"Open the app or doc for '{req.task}' and write just the first line."
        )
        raw_step = str(parsed.get("smallest_step") or "").strip()
        if is_tanglish:
            if _contains_tamil_script(raw_step) and fallback_reason is None:
                fallback_reason = "tamil_ui_leak"
            elif not raw_step and fallback_reason is None:
                fallback_reason = "empty_step"
            smallest_step = _ensure_no_tamil_ui(raw_step, fallback_step)
        else:
            if not raw_step and fallback_reason is None:
                fallback_reason = "empty_step"
            smallest_step = raw_step or fallback_step

        fallback_spoken = (
            f"முழுசா இப்போ யோசிக்காத. முதல்ல {req.task} க்கு ஒரு சின்ன step மட்டும் இப்போ start பண்ணு."
            if is_tanglish
            else f"Skip the whole thing for now. Just do this sixty-second step: {smallest_step}"
        )
        raw_spoken = str(parsed.get("spoken_script") or "")
        spoken_script, lint = self._finalize_script(raw_spoken, fallback_spoken)
        if (
            spoken_script == fallback_spoken
            and raw_spoken.strip() != fallback_spoken.strip()
            and fallback_reason is None
        ):
            fallback_reason = "lint_failed" if raw_spoken.strip() else "empty_spoken"

        try:
            est = int(parsed.get("estimated_seconds", 60))
        except (TypeError, ValueError):
            est = 60
        est = max(15, min(300, est))

        source: WriterSource = "fallback" if fallback_reason is not None else "sarvam"
        _log_writer_event(
            op="step",
            source=source,
            model=CHAT_MODEL,
            reason=fallback_reason or "ok",
            latency_ms=latency_ms,
        )

        return StepResponse(
            smallest_step=smallest_step[:200],
            spoken_script=spoken_script,
            estimated_seconds=est,
            source=source,
            fallback_reason=fallback_reason,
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
   - Calls, messages, favors, or handing/returning items to people -> "People & Admin"
   - Coursework, exams, submissions, bills, or payments -> "Assignments"
   - Errands, deliveries/parcels, cleaning, laundry, or housework -> "Chores"
   - Health, self-care, appointments, personal errands, or anything else -> "Personal" (or closest available group)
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
        canonical_groups = {g.lower(): g for g in req.available_groups}
        if group_name in req.available_groups:
            pass
        elif group_name.lower() in canonical_groups:
            group_name = canonical_groups[group_name.lower()]
        else:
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

    async def _generate_gentle_closer_with_meta(
        self,
        *,
        task_title: str,
        voice_pack: VoicePackId,
        native_script: bool,
    ) -> tuple[str, str, WriterSource, str | None]:
        fallback_tts, fallback_ui = _gentle_closer_fallback_pair(
            voice_pack, native_script
        )
        is_tanglish = voice_pack == "tanglish_banter"
        script_rule = _script_rule_for_pack(voice_pack, native_script)
        if is_tanglish:
            output_rule = (
                'Return ONLY this strict JSON object (no markdown or commentary):\n'
                '{"closer_text": "<warm tag-free native Pechu Tamil <= 14 words for Bulbul TTS>", '
                '"closer_ui": "<matching Romanized Tanglish <= 14 words in Latin script ONLY, zero Tamil Unicode>"}'
            )
        else:
            output_rule = (
                "Return plain spoken text ONLY: NO tags (<...>, [...]), NO markdown, NO emojis, NO quotes."
            )
        system_prompt = f"""You are a warm, calm close friend responding to someone who feels overwhelmed or not okay.

RULES:
- Write ONE short reassuring sentence (strictly <= 14 words total).
- ALWAYS tell the user to LEAVE / SKIP the task tonight and rest — NEVER tell them to do, finish, or handle the task right now.
- Zero jokes, zero sarcasm, zero snooze counts, zero guilt, zero deadlines.
- {script_rule}
- Example (Tamil native): பரவாயில்ல, இன்னைக்கு இத விடு. நிம்மதியா rest எடு, நாளைக்கு பாத்துக்கலாம்.
- {output_rule}"""
        user_prompt = f"Task to skip tonight: {task_title}\nVoice pack: {voice_pack}"
        try:
            raw, _usage, lat = await self._complete(
                system_prompt=system_prompt,
                user_prompt=user_prompt,
                max_tokens=200 if is_tanglish else 140,
                temperature=0.0,
                top_p=1.0,
            )
        except Exception:
            _log_writer_event(
                op="gentle_closer",
                source="fallback",
                model=CHAT_MODEL,
                reason="http_error",
            )
            return fallback_tts, fallback_ui, "fallback", "http_error"

        fallback_reason: str | None = None
        if is_tanglish:
            parsed = _extract_json_object(raw)
            if isinstance(parsed, dict) and parsed.get("closer_text") is not None:
                raw_tts = str(parsed.get("closer_text") or "")
                raw_ui = str(parsed.get("closer_ui") or "")
            else:
                raw_tts = raw
                raw_ui = ""
                fallback_reason = "bad_json"
            cleaned_tts = _strip_all_tags(raw_tts)
            if not cleaned_tts or not has_meaningful_transcript(cleaned_tts):
                cleaned_tts = fallback_tts
                if fallback_reason is None:
                    fallback_reason = "empty_output"
            if _contains_tamil_script(raw_ui) and fallback_reason is None:
                fallback_reason = "tamil_ui_leak"
            elif not _strip_all_tags(raw_ui) and fallback_reason is None:
                fallback_reason = "empty_ui"
            closer_tts = _enforce_max_words(cleaned_tts, max_words=14)
            closer_ui = _enforce_max_words(
                _ensure_no_tamil_ui(raw_ui, fallback_ui), max_words=14
            )
            source: WriterSource = (
                "fallback" if fallback_reason is not None else "sarvam"
            )
            _log_writer_event(
                op="gentle_closer",
                source=source,
                model=CHAT_MODEL,
                reason=fallback_reason or "ok",
                latency_ms=lat,
            )
            return closer_tts, closer_ui, source, fallback_reason

        cleaned = _strip_all_tags(raw)
        if not cleaned or not has_meaningful_transcript(cleaned):
            _log_writer_event(
                op="gentle_closer",
                source="fallback",
                model=CHAT_MODEL,
                reason="empty_output",
                latency_ms=lat,
            )
            return fallback_tts, fallback_ui, "fallback", "empty_output"
        final_line = _enforce_max_words(cleaned, max_words=14)
        _log_writer_event(
            op="gentle_closer",
            source="sarvam",
            model=CHAT_MODEL,
            reason="ok",
            latency_ms=lat,
        )
        return final_line, final_line, "sarvam", None

    async def _generate_gentle_closer(
        self,
        *,
        task_title: str,
        voice_pack: VoicePackId,
        native_script: bool,
    ) -> tuple[str, str]:
        closer_tts, closer_ui, _source, _reason = (
            await self._generate_gentle_closer_with_meta(
                task_title=task_title,
                voice_pack=voice_pack,
                native_script=native_script,
            )
        )
        return closer_tts, closer_ui

    async def classify_and_reply_nudge(
        self,
        *,
        task: TaskRecord,
        transcript: str,
        voice_pack: VoicePackId,
        native_script: bool,
        reference_iso: str,
        prism_service: PrismService,
    ) -> NudgeReplyResponse:
        """Classify a 1-turn spoken nudge reply and generate a crisp <= 14-word closer.

        Order of guards:
        1. Noise / empty guard -> immediate action='unclear' (zero LLM/Prism calls).
        2. Prism distress safety gate FIRST (P(not_okay) >= 0.35 or noul >= 0.35) ->
           forces action='gentle', show_helpline=True, tag-free <= 14-word closer.
        3. Sarvam 105B at temperature=0.0 classifies strictly into
           done | reschedule | excuse | gentle | unclear + closer_text (+ closer_ui for Tanglish).
        """
        cleaned_transcript = transcript.strip()
        if not has_meaningful_transcript(cleaned_transcript):
            _log_writer_event(
                op="nudge",
                source="fallback",
                model=CHAT_MODEL,
                reason="empty_transcript",
            )
            return NudgeReplyResponse(
                action="unclear",
                verdict_label="",
                new_due_iso=None,
                excuse_logged=None,
                closer_text="",
                closer_ui="",
                show_helpline=False,
                updated_task=task,
                model=CHAT_MODEL,
                source="fallback",
                fallback_reason="empty_transcript",
            )

        # Step 1: Mandatory Prism distress safety gate FIRST
        prism_res = await prism_service.evaluate_excuse(
            PrismEvaluateRequest(
                task=task.title,
                snooze_count=task.snooze_count,
                excuse=cleaned_transcript,
                task_id=task.id,
            )
        )
        if prism_res.gentle_mode:
            gentle_tts, gentle_ui, gentle_source, gentle_reason = (
                await self._generate_gentle_closer_with_meta(
                    task_title=task.title,
                    voice_pack=voice_pack,
                    native_script=native_script,
                )
            )
            return NudgeReplyResponse(
                action="gentle",
                verdict_label="Gentle mode",
                new_due_iso=None,
                excuse_logged=None,
                closer_text=gentle_tts,
                closer_ui=gentle_ui,
                show_helpline=True,
                updated_task=None,
                model=CHAT_MODEL,
                source=gentle_source,
                fallback_reason=gentle_reason,
            )

        # Step 2: Classify intent + generate crisp 1-line closer at temperature=0.0
        ref_dt = _parse_iso_keep_tz(reference_iso) or datetime.now(timezone.utc)
        is_tanglish = voice_pack == "tanglish_banter"
        script_rule = _script_rule_for_pack(voice_pack, native_script)
        style = _VOICE_PACK_STYLE.get(voice_pack, _VOICE_PACK_STYLE["deadpan_en"])
        is_gentle_pack = voice_pack == "gentle_only" or task.gentle_mode

        if is_tanglish:
            output_schema = (
                '{"action": "done"|"reschedule"|"excuse"|"gentle"|"unclear", '
                '"new_due_iso": "ISO-8601 string with exact reference offset or null", '
                '"excuse_logged": "concise grounded excuse or null", '
                '"closer_text": "1-line spoken closer <= 14 words in native Pechu Tamil for Bulbul TTS", '
                '"closer_ui": "matching 1-line Romanized Tanglish <= 14 words in Latin script ONLY, zero Tamil Unicode, zero tags"}'
            )
            dual_closer_rule = (
                "\n- DUAL-TRACK TANGLISH (CRITICAL): `closer_text` MUST be clipped spoken Chennai Pechu Tamil "
                "(native Tamil script) for Bulbul TTS; `closer_ui` MUST be matching Romanized Tanglish in "
                "Latin script ONLY (zero Tamil Unicode, zero tags, <= 14 words)."
            )
        else:
            output_schema = (
                '{"action": "done"|"reschedule"|"excuse"|"gentle"|"unclear", '
                '"new_due_iso": "ISO-8601 string with exact reference offset or null", '
                '"excuse_logged": "concise grounded excuse or null", '
                '"closer_text": "1-line spoken closer <= 14 words"}'
            )
            dual_closer_rule = ""

        system_prompt = f"""Classify the user's spoken reply to a reminder nudge and write a crisp 1-line spoken closer.

OUTPUT SCHEMA (return ONLY this strict JSON object, no markdown or extra text):
{output_schema}

CLASSIFICATION RULES:
1. "done": user says they already completed, finished, did, or handled the task (English, Hinglish, or Tanglish, e.g. "done", "brought it inside", "mudichitten", "ho gaya").
2. "reschedule": user specifies a concrete future time or duration (e.g. "in 10 mins", "10 mins la panren bro, ippo konjam busy", "at 8:30", "tomorrow 9 am", "half an hour").
   - Compute new_due_iso by adding the spoken duration or setting the spoken clock time relative to reference_iso, PRESERVING its exact timezone offset (e.g. +11:00 or +05:30). NEVER convert to "Z" when reference_iso has a local offset.
   - Set excuse_logged to a short grounded reason (2-6 words) ONLY if a reason was spoken (e.g. "Busy right now"); otherwise null.
   - STRICT GROUNDING: NEVER invent nouns, errands, or places not spoken in the transcript.
3. "excuse": user gives an excuse or puts it off vaguely WITHOUT a specific new time/duration (e.g. "stuck in traffic, do it later", "abhi traffic mein hoon yaar, baad mein karta hoon", "watching one more episode").
   - Set excuse_logged to a concise 2-6 word summary grounded strictly in the transcript.
   - Set new_due_iso to null (the server automatically snoozes +15m).
   - For non-gentle packs, the closer should playfully acknowledge the excuse and note the 15-minute follow-up.
4. "gentle": user expresses emotional distress, overwhelm, burnout, sickness, exhaustion, or feeling not okay (in any language).
   - closer_text MUST be warm, plain, 100% tag-free (zero <...>, zero [...]), zero snooze counts, zero jokes.
5. "unclear": filler noise, gibberish, or completely unrelated speech with no actionable intent. Set closer_text to "".

CLOSER_TEXT RULES:
- Strictly ONE short spoken line, <= 14 words total.
- Voice pack style: {style}
- {script_rule}{dual_closer_rule}
- {"Tone: Gentle only — 100% tag-free, warm, zero sarcasm or snooze counts." if is_gentle_pack else "Keep it witty, natural, and crisp for Bulbul v4 Pro TTS (plain text or at most one valid Bulbul tag; clean spaces around English words). Never use markdown or emojis."}"""

        user_prompt = (
            f"Task: {task.title}\n"
            f"Snooze count: {task.snooze_count}\n"
            f"Voice pack: {voice_pack}\n"
            f"Native script: {native_script}\n"
            f"Reference current local ISO datetime: {reference_iso}\n"
            f"User transcript: {cleaned_transcript}"
        )

        try:
            raw_content, _usage, nudge_latency_ms = await self._complete(
                system_prompt=system_prompt,
                user_prompt=user_prompt,
                max_tokens=480 if is_tanglish else 420,
                temperature=0.0,
                top_p=1.0,
            )
        except Exception:
            _log_writer_event(
                op="nudge",
                source="fallback",
                model=CHAT_MODEL,
                reason="http_error",
            )
            raise

        parsed = _extract_json_object(raw_content)
        fallback_reason: str | None = "bad_json" if not parsed else None
        raw_action = str(parsed.get("action") or "").strip().lower()
        if raw_action not in ("done", "reschedule", "excuse", "gentle", "unclear"):
            raw_action = "unclear"
            if fallback_reason is None:
                fallback_reason = "invalid_action"
        action: NudgeReplyAction = raw_action  # type: ignore[assignment]

        if action == "unclear":
            source: WriterSource = (
                "fallback" if fallback_reason is not None else "sarvam"
            )
            _log_writer_event(
                op="nudge",
                source=source,
                model=CHAT_MODEL,
                reason=fallback_reason or "ok",
                latency_ms=nudge_latency_ms,
            )
            return NudgeReplyResponse(
                action="unclear",
                verdict_label="",
                new_due_iso=None,
                excuse_logged=None,
                closer_text="",
                closer_ui="",
                show_helpline=False,
                updated_task=task,
                model=CHAT_MODEL,
                source=source,
                fallback_reason=fallback_reason,
            )

        excuse_raw = parsed.get("excuse_logged")
        excuse_logged = (
            str(excuse_raw).strip()[:120]
            if excuse_raw is not None and str(excuse_raw).strip()
            else None
        )

        new_due_iso: str | None = None
        time_label: str | None = None
        if action == "reschedule":
            candidate_dt = _parse_iso_keep_tz(
                str(parsed.get("new_due_iso") or "").strip() or None
            )
            if candidate_dt is None:
                candidate_dt = ref_dt + timedelta(minutes=15)
            elif ref_dt.tzinfo is not None and candidate_dt.tzinfo == timezone.utc and ref_dt.utcoffset() != timedelta(0):
                # Preserve reference local offset if model drifted to UTC
                candidate_dt = candidate_dt.astimezone(ref_dt.tzinfo)
            new_due_iso = candidate_dt.isoformat()
            time_label = _format_local_time_label(candidate_dt, ref_dt)
        elif action == "excuse":
            snooze_dt = ref_dt + timedelta(minutes=15)
            new_due_iso = snooze_dt.isoformat()
            if not excuse_logged:
                excuse_logged = cleaned_transcript[:80]

        # Enforce Gentle parity whether triggered by Prism OR classified by 105B
        must_strip_tags = action == "gentle" or is_gentle_pack
        raw_closer = str(parsed.get("closer_text") or "").strip()
        fallback_closer_tts, fallback_closer_ui = _default_closer_fallback_pair(
            action, voice_pack, native_script, time_label=time_label
        )
        finalized_closer, _lint = self._finalize_script(
            raw_closer,
            fallback_closer_tts,
            strip_all_tags=must_strip_tags,
        )
        if (
            finalized_closer == fallback_closer_tts
            and raw_closer != fallback_closer_tts.strip()
            and fallback_reason is None
        ):
            fallback_reason = "lint_failed" if raw_closer else "empty_closer"
        closer_text = _enforce_max_words(finalized_closer, max_words=14)
        if must_strip_tags:
            closer_text = _strip_all_tags(closer_text)

        if is_tanglish:
            raw_closer_ui = str(parsed.get("closer_ui") or "")
            if _contains_tamil_script(raw_closer_ui) and fallback_reason is None:
                fallback_reason = "tamil_ui_leak"
            elif not _strip_all_tags(raw_closer_ui) and fallback_reason is None:
                fallback_reason = "empty_ui"
            closer_ui = _enforce_max_words(
                _ensure_no_tamil_ui(raw_closer_ui, fallback_closer_ui),
                max_words=14,
            )
        else:
            closer_ui = _strip_all_tags(closer_text)

        if action == "done":
            verdict_label = "✓ Marked done"
        elif action == "reschedule":
            suffix = " · Excuse logged" if excuse_logged else ""
            verdict_label = f"✓ Moved to {time_label or 'later'}{suffix}"
        elif action == "excuse":
            verdict_label = "✓ Snoozed +15m · Excuse logged"
        else:
            verdict_label = "Gentle mode"

        source = "fallback" if fallback_reason is not None else "sarvam"
        _log_writer_event(
            op="nudge",
            source=source,
            model=CHAT_MODEL,
            reason=fallback_reason or "ok",
            latency_ms=nudge_latency_ms,
        )

        return NudgeReplyResponse(
            action=action,
            verdict_label=verdict_label,
            new_due_iso=new_due_iso,
            excuse_logged=excuse_logged,
            closer_text=closer_text,
            closer_ui=closer_ui,
            show_helpline=(action == "gentle"),
            updated_task=None,
            model=CHAT_MODEL,
            source=source,
            fallback_reason=fallback_reason,
        )
