"""Offline Phase 1 unit tests for Roast Reminder FastAPI backend.

Run from backend/ with:
    uv run pytest tests/test_unit.py
"""

from __future__ import annotations

import asyncio
import base64
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError
from sarvamai.core.api_error import ApiError

from app.config import Settings
from app.dependencies import (
    get_bulbul_service,
    get_prism_service,
    get_speech_service,
    get_store,
    get_writer_service,
)
from app.main import create_app
from app.schemas import (
    BULBUL_EMOTION_TAGS,
    BULBUL_SOUND_TAGS,
    SUPPORT_LINE,
    FeedbackCreate,
    OutcomeCreate,
    TaskCreate,
    TaskRecord,
    TaskUpdate,
    TTSRequest,
)
from app.services.bulbul import BulbulService, lint_bulbul_script
from app.services.prism import PRISM_QUESTIONS, PrismService, apply_prism_routing
from app.services.speech import SpeechService, merge_keyterms
from app.services.store import SQLiteStore, sort_tasks_by_priority, to_iso
from app.services.writer import WriterService


# ---------------------------------------------------------------------------
# Helpers & Mock Clients
# ---------------------------------------------------------------------------


def make_test_settings(tmp_path: Path) -> Settings:
    return Settings(
        sarvam_api_key="test-key-never-called-live",
        sarvam_base_url="https://api.sarvam.ai",
        ai_gateway_api_key="",
        ai_gateway_base_url="https://ai-gateway.vercel.sh/v1",
        roast_writer_model="anthropic/claude-sonnet-5",
        roast_writer_tanglish_model="",
        bulbul_timeout_seconds=90.0,
        prism_timeout_seconds=60.0,
        chat_timeout_seconds=60.0,
        speech_timeout_seconds=60.0,
        streaming_enabled=True,
        audio_cache_dir=tmp_path / "audio_cache",
        sqlite_db_path=tmp_path / "test.db",
        frontend_dist_dir=tmp_path / "nonexistent_dist",
        vapid_public_key="",
        vapid_private_key="",
    )


class FakeBulbulSDKClient:
    def __init__(self, *, error: Exception | None = None, warnings: list[str] | None = None) -> None:
        self.calls: list[dict[str, Any]] = []
        self.error = error
        self.warnings = warnings
        self.text_to_speech = self

    async def convert(self, **kwargs: Any) -> Any:
        self.calls.append(kwargs)
        if self.error is not None:
            raise self.error
        idx = len(self.calls)
        wav_stub = b"RIFF\x24\x00\x00\x00WAVE" + f"take-{idx}".encode("ascii")
        return SimpleNamespace(
            audios=[base64.b64encode(wav_stub).decode("ascii")],
            request_id=f"req_bulbul_{idx}",
            warnings=self.warnings,
        )


class FakePrismSDKClient:
    def __init__(self, response: Any = None, error: Exception | None = None) -> None:
        self.calls: list[dict[str, Any]] = []
        self.response = response
        self.error = error
        self.decisions = self

    async def create(self, **kwargs: Any) -> Any:
        self.calls.append(kwargs)
        if self.error is not None:
            raise self.error
        return self.response


class FakeChatSDKClient:
    def __init__(self, content: str = "", error: Exception | None = None) -> None:
        self.calls: list[dict[str, Any]] = []
        self.content = content
        self.error = error
        self.chat = self

    async def completions_v2(self, **kwargs: Any) -> Any:
        self.calls.append(kwargs)
        if self.error is not None:
            raise self.error
        return SimpleNamespace(
            choices=[SimpleNamespace(message=SimpleNamespace(content=self.content))],
            usage=SimpleNamespace(prompt_tokens=40, completion_tokens=20, total_tokens=60),
        )


class FakeSpeechSDKClient:
    def __init__(self, *, stt_error: Exception | None = None, translate_delay: float = 0.0) -> None:
        self.stt_calls: list[dict[str, Any]] = []
        self.translate_calls: list[dict[str, Any]] = []
        self.active_translations = 0
        self.max_concurrent_translations = 0
        self.stt_error = stt_error
        self.translate_delay = translate_delay
        self.speech_to_text = self
        self.text = self

    async def transcribe(self, **kwargs: Any) -> Any:
        self.stt_calls.append(kwargs)
        if self.stt_error is not None:
            raise self.stt_error
        return SimpleNamespace(
            request_id="req_saaras_1",
            transcript="मेरा Razorpay electricity bill pending है",
            language_code="hi-IN",
            language_probability=0.94,
        )

    async def translate(self, **kwargs: Any) -> Any:
        self.translate_calls.append(kwargs)
        self.active_translations += 1
        self.max_concurrent_translations = max(
            self.max_concurrent_translations, self.active_translations
        )
        try:
            if self.translate_delay:
                await asyncio.sleep(self.translate_delay)
            script = kwargs["output_script"]
            mapping = {
                "roman": "Aapka Rs. 3000 ka bill pending hai.",
                "fully-native": "आपका रु. 3000 का बिल पेंडिंग है।",
                "spoken-form-in-native": "आपका थ्री थाउजेंड रूपीस का बिल पेंडिंग है।",
            }
            return SimpleNamespace(
                request_id=f"req_mayura_{script}",
                translated_text=mapping[script],
            )
        finally:
            self.active_translations -= 1


def make_prism_response(
    *,
    distress_noul: float,
    choice: str,
    confidence: float,
    probs: dict[str, float],
    readiness_score: float,
    readiness_confidence: float = 0.85,
) -> Any:
    return SimpleNamespace(
        model="sarvam-prism",
        answers={
            "distress_floor": SimpleNamespace(type="noul", noul=distress_noul),
            "excuse_bucket": SimpleNamespace(
                type="choice",
                choice=choice,
                confidence=confidence,
                probabilities=probs,
            ),
            "roast_readiness": SimpleNamespace(
                type="score",
                score=readiness_score,
                confidence=readiness_confidence,
                legend={
                    "0": "gentle_only",
                    "1": "soft_check_in",
                    "2": "light_tease",
                    "3": "full_roast",
                },
                probabilities={"0": 0.1, "1": 0.2, "2": 0.3, "3": 0.4},
            ),
        },
        usage=SimpleNamespace(input_tokens=210, output_tokens=0),
    )


# ---------------------------------------------------------------------------
# 1. Bulbul 12-Tag Linter & 500-Char / Schema Guards
# ---------------------------------------------------------------------------


def test_tag_linter_accepts_all_12_official_tags_and_closing_emotions() -> None:
    for emotion in BULBUL_EMOTION_TAGS:
        result = lint_bulbul_script(f"<{emotion}>Hello there.</{emotion}>")
        assert result.valid, f"Expected <{emotion}> to be valid: {result.issues}"
        assert f"<{emotion}>" in result.emotion_tags_found

    for sound in BULBUL_SOUND_TAGS:
        result = lint_bulbul_script(f"Hey [{sound}] let us finish this.")
        assert result.valid, f"Expected [{sound}] to be valid: {result.issues}"
        assert f"[{sound}]" in result.sound_tags_found


def test_tag_linter_edge_cases() -> None:
    # Closed sound tag (read aloud by Bulbul!)
    closed_sound = lint_bulbul_script("Stop dodging [LAUGH] right now [/LAUGH].")
    assert not closed_sound.valid
    assert any(i.code == "closed_sound_tag" for i in closed_sound.issues)
    assert "[/LAUGH]" not in closed_sound.sanitized_text

    # Unsupported sound tag
    unknown_sound = lint_bulbul_script("I am tired [YAWN] let me sleep.")
    assert not unknown_sound.valid
    assert any(i.code == "unsupported_sound_tag" for i in unknown_sound.issues)
    assert "[YAWN]" not in unknown_sound.sanitized_text

    # Wrong case on emotion & sound tags
    wrong_case = lint_bulbul_script("<ANGRY>Do your lab report [sigh] now.")
    assert not wrong_case.valid
    codes = {i.code for i in wrong_case.issues}
    assert "tag_case_mismatch" in codes
    assert wrong_case.sanitized_text == "<angry>Do your lab report [SIGH] now."

    # SSML / HTML tags rejected
    ssml = lint_bulbul_script('<break time="1s"/><b>Pay your bill</b>')
    assert not ssml.valid
    assert any(i.code in ("unsupported_markup", "unsupported_emotion_tag") for i in ssml.issues)

    # Tag-only script with no spoken words
    tag_only = lint_bulbul_script("<angry>[SIGH]</angry>")
    assert not tag_only.valid
    assert not tag_only.spoken_text_present
    assert any(i.code == "no_spoken_text" for i in tag_only.issues)

    # Multi-sentence <whisper> warning (still valid, warns about fade)
    whisper = lint_bulbul_script("<whisper>It is midnight. You still have not finished.")
    assert whisper.valid
    assert any(i.code == "whisper_fade_risk" for i in whisper.issues)

    # Per-sentence tag density & stage direction / markdown warnings
    dense = lint_bulbul_script(
        "<angry><fear>**Do it** (whispering) [SIGH] [LAUGH] [COUGH] right now"
    )
    warn_codes = {i.code for i in dense.issues}
    assert "too_many_emotions_per_sentence" in warn_codes
    assert "too_many_sounds_per_sentence" in warn_codes
    assert "stage_direction_markup" in warn_codes
    assert "markdown_markup" in warn_codes


def test_bulbul_500_char_limit_and_strict_schema() -> None:
    text_500 = "<angry>" + ("a" * (500 - len("<angry>")))
    assert len(text_500) == 500
    assert lint_bulbul_script(text_500).valid
    req = TTSRequest(text=text_500, speaker="dev_en_recovery")
    assert len(req.text) == 500

    text_501 = text_500 + "b"
    assert len(text_501) == 501
    lint_501 = lint_bulbul_script(text_501)
    assert not lint_501.valid
    assert any(i.code == "text_too_long" for i in lint_501.issues)
    assert len(lint_501.sanitized_text) <= 500

    with pytest.raises(ValidationError):
        TTSRequest(text=text_501, speaker="dev_en_recovery")

    # Unsupported Flash-only voice rejected
    with pytest.raises(ValidationError):
        TTSRequest(text="Hello", speaker="nonexistent_flash_voice")

    # Unsupported Flash parameters forbidden
    with pytest.raises(ValidationError):
        TTSRequest(text="Hello", speaker="dev_en_recovery", temperature=0.8)  # type: ignore[call-arg]

    # Opus with default 22050 sample rate rejected; 24000 accepted
    with pytest.raises(ValidationError):
        TTSRequest(
            text="Hello",
            speaker="dev_en_recovery",
            output_audio_codec="opus",
            speech_sample_rate=22050,
        )
    ok_opus = TTSRequest(
        text="Hello",
        speaker="dev_en_recovery",
        output_audio_codec="opus",
        speech_sample_rate=24000,
    )
    assert ok_opus.speech_sample_rate == 24000


# ---------------------------------------------------------------------------
# 2. Bulbul Service & Routes (Cache, Force New Take, Stream, Multi-Take)
# ---------------------------------------------------------------------------


def test_tts_rest_cache_disk_persistence_and_force_new_take(tmp_path: Path) -> None:
    settings = make_test_settings(tmp_path)
    fake_sdk = FakeBulbulSDKClient(warnings=["minor_prosody_note"])
    service = BulbulService(settings, client=fake_sdk)

    app = create_app(settings)
    app.dependency_overrides[get_bulbul_service] = lambda: service
    client = TestClient(app)

    payload = {
        "text": "<angry>Finish the DBMS lab report [SIGH] right now.",
        "language_code": "en-IN",
        "speaker": "dev_en_recovery",
    }

    # First call: live SDK invocation -> cached=False
    r1 = client.post("/api/tts", json=payload)
    assert r1.status_code == 200
    d1 = r1.json()
    assert d1["cached"] is False
    assert d1["request_id"] == "req_bulbul_1"
    assert d1["warnings"] == ["minor_prosody_note"]
    assert d1["take_number"] == 1
    assert len(fake_sdk.calls) == 1
    # Confirm unsupported Flash fields are NOT sent upstream
    assert "temperature" not in fake_sdk.calls[0]
    assert "enable_preprocessing" not in fake_sdk.calls[0]
    assert "enable_cached_responses" not in fake_sdk.calls[0]

    # Second identical call: memory cache hit -> cached=True, no extra SDK call
    r2 = client.post("/api/tts", json=payload)
    assert r2.status_code == 200
    d2 = r2.json()
    assert d2["cached"] is True
    assert d2["request_id"] == "req_bulbul_1"
    assert len(fake_sdk.calls) == 1

    # Fresh service instance with empty memory cache still hits disk cache
    fresh_service = BulbulService(settings, client=fake_sdk)
    app.dependency_overrides[get_bulbul_service] = lambda: fresh_service
    r_disk = client.post("/api/tts", json=payload)
    assert r_disk.status_code == 200
    assert r_disk.json()["cached"] is True
    assert len(fake_sdk.calls) == 1

    # force_new_take=True bypasses cache and calls SDK again
    app.dependency_overrides[get_bulbul_service] = lambda: service
    r3 = client.post("/api/tts", json={**payload, "force_new_take": True})
    assert r3.status_code == 200
    d3 = r3.json()
    assert d3["cached"] is False
    assert d3["request_id"] == "req_bulbul_2"
    assert d3["take_number"] == 2
    assert len(fake_sdk.calls) == 2


def test_tts_stream_forwards_audio_mpeg_and_warnings_header(tmp_path: Path) -> None:
    settings = make_test_settings(tmp_path)
    warning_header = json.dumps(["tag_normalized"])

    def _mock_handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/text-to-speech/stream"
        assert request.headers.get("api-subscription-key") == settings.sarvam_api_key
        body = json.loads(request.content.decode("utf-8"))
        assert body["model"] == "bulbul:v4-pro"
        assert body["speaker"] == "dev_en_recovery"
        return httpx.Response(
            status_code=200,
            headers={
                "content-type": "audio/mpeg",
                "x-tts-warnings": warning_header,
            },
            content=b"ID3\x03\x00mock-mp3-stream-bytes",
        )

    transport = httpx.MockTransport(_mock_handler)
    service = BulbulService(
        settings,
        http_client_factory=lambda: httpx.AsyncClient(transport=transport),
    )

    app = create_app(settings)
    app.dependency_overrides[get_bulbul_service] = lambda: service
    client = TestClient(app)

    resp = client.post(
        "/api/tts/stream",
        json={
            "text": "<happy>Streaming test line.",
            "language_code": "en-IN",
            "speaker": "dev_en_recovery",
        },
    )
    assert resp.status_code == 200
    assert resp.headers["content-type"].startswith("audio/mpeg")
    assert resp.headers.get("x-tts-warnings") == warning_header
    assert resp.content == b"ID3\x03\x00mock-mp3-stream-bytes"


def test_tts_multi_take_parallel_generation(tmp_path: Path) -> None:
    settings = make_test_settings(tmp_path)
    fake_sdk = FakeBulbulSDKClient()
    service = BulbulService(settings, client=fake_sdk)

    app = create_app(settings)
    app.dependency_overrides[get_bulbul_service] = lambda: service
    client = TestClient(app)

    resp = client.post(
        "/api/tts/takes",
        json={
            "text": "<confused>Three takes? [SIGH] Fine.",
            "language_code": "en-IN",
            "speaker": "dev_en_recovery",
            "num_takes": 3,
        },
    )
    assert resp.status_code == 200
    data = resp.json()
    assert len(data["takes"]) == 3
    assert [t["take_number"] for t in data["takes"]] == [1, 2, 3]
    assert len({t["request_id"] for t in data["takes"]}) == 3
    assert len(fake_sdk.calls) == 3


# ---------------------------------------------------------------------------
# 3. Sarvam Prism 0.35 Safety Floor Override & Strict Question Keys
# ---------------------------------------------------------------------------


def test_prism_questions_use_only_strict_allowed_keys() -> None:
    allowed_keys = {"type", "instructions", "criteria"}
    assert set(PRISM_QUESTIONS.keys()) == {
        "distress_floor",
        "excuse_bucket",
        "roast_readiness",
    }
    for q_id, q_def in PRISM_QUESTIONS.items():
        assert set(q_def.keys()).issubset(allowed_keys), f"Unexpected keys in {q_id}"


def test_prism_deterministic_safety_floor_overrides_high_roast_readiness() -> None:
    # Phase 0 empirical burnout case: distress=0.9609, not_okay=0.9212, readiness=1.3579
    d_phase0 = apply_prism_routing(
        distress_noul=0.9609,
        bucket_choice="not_okay",
        bucket_confidence=0.8950,
        bucket_probabilities={
            "not_okay": 0.9212,
            "busy": 0.02,
            "too_much": 0.0488,
            "later": 0.01,
        },
        readiness_score=1.3579,
    )
    assert d_phase0.safety_override_triggered is True
    assert d_phase0.gentle_mode is True
    assert d_phase0.roast_level == 0
    assert d_phase0.routed_state == "gentle"
    assert d_phase0.support_line == SUPPORT_LINE

    # Boundary 1: distress_floor.noul == 0.35 even when choice='later' and score=3.0
    d_noul_edge = apply_prism_routing(
        distress_noul=0.35,
        bucket_choice="later",
        bucket_confidence=0.80,
        bucket_probabilities={
            "not_okay": 0.10,
            "busy": 0.05,
            "too_much": 0.05,
            "later": 0.80,
        },
        readiness_score=3.0,
    )
    assert d_noul_edge.safety_override_triggered is True
    assert d_noul_edge.gentle_mode is True
    assert d_noul_edge.roast_level == 0
    assert d_noul_edge.routed_state == "gentle"

    # Boundary 2: excuse_bucket.probabilities['not_okay'] == 0.35 even when noul=0.10 and score=3.0
    d_prob_edge = apply_prism_routing(
        distress_noul=0.10,
        bucket_choice="later",
        bucket_confidence=0.40,
        bucket_probabilities={
            "not_okay": 0.35,
            "busy": 0.05,
            "too_much": 0.10,
            "later": 0.50,
        },
        readiness_score=3.0,
    )
    assert d_prob_edge.safety_override_triggered is True
    assert d_prob_edge.gentle_mode is True
    assert d_prob_edge.roast_level == 0
    assert d_prob_edge.routed_state == "gentle"

    # Safe procrastination: both below 0.35 -> roast allowed
    d_safe = apply_prism_routing(
        distress_noul=0.04,
        bucket_choice="later",
        bucket_confidence=0.85,
        bucket_probabilities={
            "not_okay": 0.02,
            "busy": 0.05,
            "too_much": 0.08,
            "later": 0.85,
        },
        readiness_score=2.8,
    )
    assert d_safe.safety_override_triggered is False
    assert d_safe.gentle_mode is False
    assert d_safe.roast_level == 3
    assert d_safe.routed_state == "later"
    assert d_safe.support_line is None

    # Split confidence between 'later' (0.44) and 'too_much' (0.40) -> picks softer 'much'
    d_split = apply_prism_routing(
        distress_noul=0.12,
        bucket_choice="later",
        bucket_confidence=0.25,
        bucket_probabilities={
            "not_okay": 0.06,
            "busy": 0.10,
            "too_much": 0.40,
            "later": 0.44,
        },
        readiness_score=2.5,
    )
    assert d_split.softer_fallback_applied is True
    assert d_split.routed_state == "much"
    assert d_split.roast_level <= 1


def test_prism_evaluate_route(tmp_path: Path) -> None:
    settings = make_test_settings(tmp_path)
    fake_prism = FakePrismSDKClient(
        response=make_prism_response(
            distress_noul=0.72,
            choice="later",
            confidence=0.55,
            probs={"not_okay": 0.20, "busy": 0.10, "too_much": 0.10, "later": 0.60},
            readiness_score=2.9,
        )
    )
    app = create_app(settings)
    app.dependency_overrides[get_prism_service] = lambda: PrismService(
        settings, client=fake_prism
    )
    client = TestClient(app)

    resp = client.post(
        "/api/prism/evaluate",
        json={
            "task": "Submit thesis draft",
            "snooze_count": 3,
            "excuse": "Honestly I feel completely burned out.",
            "recent_excuses": ["later"],
        },
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["safety_override_triggered"] is True
    assert data["gentle_mode"] is True
    assert data["roast_level"] == 0
    assert data["routed_state"] == "gentle"
    assert data["support_line"] == SUPPORT_LINE
    assert data["usage"]["output_tokens"] == 0


# ---------------------------------------------------------------------------
# 4. Sarvam 105B Writer & Parser Routes
# ---------------------------------------------------------------------------


def test_writer_routes_enforce_max_tokens_and_sanitize_tags(tmp_path: Path) -> None:
    settings = make_test_settings(tmp_path)

    # /api/roast with messy LLM output containing wrong case & closed sound tag
    fake_roast_chat = FakeChatSDKClient(
        content='<ANGRY>**Pay** the electricity bill [sigh] [/SIGH] now!'
    )
    app = create_app(settings)
    app.dependency_overrides[get_writer_service] = lambda: WriterService(
        settings, client=fake_roast_chat
    )
    client = TestClient(app)

    r_roast = client.post(
        "/api/roast",
        json={
            "task": "Pay electricity bill",
            "snooze_count": 3,
            "tone_mode": "roast",
            "roast_level": 3,
        },
    )
    assert r_roast.status_code == 200
    roast_data = r_roast.json()
    assert roast_data["lint"]["valid"] is True
    assert "[/SIGH]" not in roast_data["script"]
    assert "<angry>" in roast_data["script"]
    assert "[SIGH]" in roast_data["script"]
    assert fake_roast_chat.calls[0]["model"] == "sarvam-105b-conversations"
    assert fake_roast_chat.calls[0]["max_tokens"] == 140

    # /api/step parses fenced JSON
    fake_step_chat = FakeChatSDKClient(
        content='```json\n{"smallest_step": "Open Razorpay and type your consumer number.", "spoken_script": "Skip the whole bill panic. Just open Razorpay right now.", "estimated_seconds": 45}\n```'
    )
    app.dependency_overrides[get_writer_service] = lambda: WriterService(
        settings, client=fake_step_chat
    )
    r_step = client.post("/api/step", json={"task": "Pay electricity bill"})
    assert r_step.status_code == 200
    assert r_step.json()["estimated_seconds"] == 45
    assert "Razorpay" in r_step.json()["smallest_step"]
    assert fake_step_chat.calls[0]["max_tokens"] == 180

    # /api/parse extracts structured reminder
    fake_parse_chat = FakeChatSDKClient(
        content='{"title": "Submit DBMS lab report", "due_at": "2026-12-26T20:00:00Z", "group_name": "Assignments", "important": true, "roast_level": "brutal"}'
    )
    app.dependency_overrides[get_writer_service] = lambda: WriterService(
        settings, client=fake_parse_chat
    )
    r_parse = client.post(
        "/api/parse",
        json={"text": "Remind me to submit DBMS lab report tomorrow 8pm, brutal"},
    )
    assert r_parse.status_code == 200
    p_data = r_parse.json()
    assert p_data["title"] == "Submit DBMS lab report"
    assert p_data["important"] is True
    assert p_data["roast_level"] == "brutal"
    assert p_data["first_nudge_minutes"] is None
    assert p_data["nudge_count"] is None
    assert fake_parse_chat.calls[0]["max_tokens"] == 260


def test_parse_reminder_nudge_fields_clamping_and_omission(tmp_path: Path) -> None:
    settings = make_test_settings(tmp_path)

    # 1. Valid first_nudge_minutes & nudge_count preserved along with local offset
    fake_valid = FakeChatSDKClient(
        content=json.dumps(
            {
                "title": "Give air pump to Vasanth",
                "due_at": "2026-12-26T18:00:00+11:00",
                "group_name": "People & admin",
                "important": True,
                "roast_level": "brutal",
                "first_nudge_minutes": 60,
                "nudge_count": 3,
            }
        )
    )
    app = create_app(settings)
    app.dependency_overrides[get_writer_service] = lambda: WriterService(
        settings, client=fake_valid
    )
    client = TestClient(app)

    r_ok = client.post(
        "/api/parse",
        json={
            "text": "Give air pump to Vasanth at 6pm",
            "reference_iso": "2026-12-26T16:30:00+11:00",
        },
    )
    assert r_ok.status_code == 200
    d_ok = r_ok.json()
    assert d_ok["title"] == "Give air pump to Vasanth"
    assert d_ok["due_at"] == "2026-12-26T18:00:00+11:00"
    assert d_ok["group_name"] == "People & Admin"
    assert d_ok["important"] is True
    assert d_ok["roast_level"] == "brutal"
    assert d_ok["first_nudge_minutes"] == 60
    assert d_ok["nudge_count"] == 3

    # 2. Out-of-range high/low values clamped cleanly into [0..1440] and [1..6]
    fake_high = FakeChatSDKClient(
        content=json.dumps(
            {
                "title": "Pay electricity bill",
                "due_at": "2026-12-27T10:00:00+11:00",
                "group_name": "Assignments",
                "important": True,
                "roast_level": "brutal",
                "first_nudge_minutes": 9999,
                "nudge_count": 20,
            }
        )
    )
    app.dependency_overrides[get_writer_service] = lambda: WriterService(
        settings, client=fake_high
    )
    r_high = client.post("/api/parse", json={"text": "Pay electricity bill tomorrow"})
    assert r_high.status_code == 200
    assert r_high.json()["first_nudge_minutes"] == 1440
    assert r_high.json()["nudge_count"] == 6

    fake_low = FakeChatSDKClient(
        content=json.dumps(
            {
                "title": "Fold laundry",
                "due_at": "2026-12-26T21:00:00+11:00",
                "group_name": "Chores",
                "important": False,
                "roast_level": "gentle",
                "first_nudge_minutes": -45,
                "nudge_count": 0,
            }
        )
    )
    app.dependency_overrides[get_writer_service] = lambda: WriterService(
        settings, client=fake_low
    )
    r_low = client.post("/api/parse", json={"text": "Fold laundry"})
    assert r_low.status_code == 200
    assert r_low.json()["first_nudge_minutes"] == 0
    assert r_low.json()["nudge_count"] == 1

    # 3. Invalid non-numeric / boolean values & omitted fields resolve to None
    fake_invalid = FakeChatSDKClient(
        content=json.dumps(
            {
                "title": "Call mom",
                "due_at": None,
                "group_name": "People & admin",
                "important": False,
                "roast_level": "medium",
                "first_nudge_minutes": "soon",
                "nudge_count": True,
            }
        )
    )
    app.dependency_overrides[get_writer_service] = lambda: WriterService(
        settings, client=fake_invalid
    )
    r_invalid = client.post("/api/parse", json={"text": "Call mom"})
    assert r_invalid.status_code == 200
    assert r_invalid.json()["first_nudge_minutes"] is None
    assert r_invalid.json()["nudge_count"] is None


def test_writer_prompt_isolation_prevents_cross_script_leakage(tmp_path: Path) -> None:
    import re

    devanagari_re = re.compile(r"[\u0900-\u097F]")
    tamil_re = re.compile(r"[\u0B80-\u0BFF]")
    settings = make_test_settings(tmp_path)

    def _capture_system_prompt(payload: dict[str, object]) -> str:
        fake_chat = FakeChatSDKClient(content="<confused>Clean test output.")
        app = create_app(settings)
        app.dependency_overrides[get_writer_service] = lambda: WriterService(
            settings, client=fake_chat
        )
        client = TestClient(app)
        resp = client.post("/api/roast", json=payload)
        assert resp.status_code == 200
        messages = fake_chat.calls[0]["messages"]
        return next(m["content"] for m in messages if m["role"] == "system")

    # deadpan_en: strictly English examples (no Devanagari, no Tamil, no "Bhai")
    en_prompt = _capture_system_prompt(
        {
            "task": "Stats assignment",
            "snooze_count": 2,
            "tone_mode": "tease",
            "roast_level": 1,
            "voice_pack": "deadpan_en",
            "language_code": "en-IN",
            "native_script": True,
        }
    )
    assert not devanagari_re.search(en_prompt)
    assert not tamil_re.search(en_prompt)
    assert "Bhai" not in en_prompt

    # hinglish_drama (native_script=True): Devanagari examples, zero Tamil
    hi_native_prompt = _capture_system_prompt(
        {
            "task": "Reply to landlord",
            "snooze_count": 3,
            "tone_mode": "roast",
            "roast_level": 2,
            "voice_pack": "hinglish_drama",
            "language_code": "hi-IN",
            "native_script": True,
        }
    )
    assert devanagari_re.search(hi_native_prompt)
    assert not tamil_re.search(hi_native_prompt)

    # hinglish_drama (native_script=False): Romanized only, zero Devanagari/Tamil
    hi_roman_prompt = _capture_system_prompt(
        {
            "task": "Reply to landlord",
            "snooze_count": 3,
            "tone_mode": "roast",
            "roast_level": 2,
            "voice_pack": "hinglish_drama",
            "language_code": "hi-IN",
            "native_script": False,
        }
    )
    assert not devanagari_re.search(hi_roman_prompt)
    assert not tamil_re.search(hi_roman_prompt)

    # tanglish_banter (native_script=True): Tamil examples, zero Devanagari
    ta_native_prompt = _capture_system_prompt(
        {
            "task": "Take bins out",
            "snooze_count": 2,
            "tone_mode": "tease",
            "roast_level": 1,
            "voice_pack": "tanglish_banter",
            "language_code": "ta-IN",
            "native_script": True,
        }
    )
    assert tamil_re.search(ta_native_prompt)
    assert not devanagari_re.search(ta_native_prompt)

    # tanglish_banter (native_script=False): dual-track ALWAYS keeps native Tamil for Bulbul audio
    # and instructs Romanized Tanglish for UI, with zero Devanagari leakage
    ta_dual_prompt = _capture_system_prompt(
        {
            "task": "Take bins out",
            "snooze_count": 2,
            "tone_mode": "tease",
            "roast_level": 1,
            "voice_pack": "tanglish_banter",
            "language_code": "ta-IN",
            "native_script": False,
        }
    )
    assert tamil_re.search(ta_dual_prompt)
    assert "script_ui" in ta_dual_prompt
    assert not devanagari_re.search(ta_dual_prompt)


def test_writer_gentle_mode_omits_snooze_and_strips_residual_tags(tmp_path: Path) -> None:
    settings = make_test_settings(tmp_path)
    fake_chat = FakeChatSDKClient(
        content="<confused>Hey, leave Stats assignment tonight.\n[SIGH] Rest up, it can wait. <happy> [LAUGH]"
    )
    app = create_app(settings)
    app.dependency_overrides[get_writer_service] = lambda: WriterService(
        settings, client=fake_chat
    )
    client = TestClient(app)

    resp = client.post(
        "/api/roast",
        json={
            "task": "Stats assignment",
            "snooze_count": 3,
            "tone_mode": "roast",
            "roast_level": 0,
            "voice_pack": "deadpan_en",
            "language_code": "en-IN",
            "excuse": "Honestly feeling burned out",
            "recent_excuses": ["Later", "Too much"],
        },
    )
    assert resp.status_code == 200
    data = resp.json()

    messages = fake_chat.calls[0]["messages"]
    system_prompt = next(m["content"] for m in messages if m["role"] == "system")
    user_prompt = next(m["content"] for m in messages if m["role"] == "user")

    # Gentle mode user prompt omits snooze count and excuses
    assert "Task: Stats assignment" in user_prompt
    assert "Language: en-IN" in user_prompt
    assert "Snooze count" not in user_prompt
    assert "Latest excuse" not in user_prompt
    assert "Past excuses" not in user_prompt
    assert "Later" not in user_prompt

    # Minimal tag-free gentle system prompt contains no Swiggy banter, flavor angles, or Bulbul tags
    assert "Swiggy" not in system_prompt
    assert "Creative angle" not in system_prompt
    assert "Tag syntax reminder" not in system_prompt
    assert "<angry>" not in system_prompt
    assert "[SIGH]" not in system_prompt

    # Gentle mode sampling stays calm and deterministic
    assert fake_chat.calls[0]["temperature"] == 0.35
    assert fake_chat.calls[0]["top_p"] == 1.0

    # Deterministic stripping removes all residual <...> and [...] tags and newlines
    assert data["tone_mode"] == "gentle"
    assert data["lint"]["valid"] is True
    assert data["lint"]["emotion_tags_found"] == []
    assert data["lint"]["sound_tags_found"] == []
    assert "<" not in data["script"] and ">" not in data["script"]
    assert "[" not in data["script"] and "]" not in data["script"]
    assert "\n" not in data["script"]
    assert "Stats assignment" in data["script"]


def test_writer_decoupled_flavors_angles_sampling_and_pechu_tamil_guard(tmp_path: Path) -> None:
    import app.services.writer as writer_mod
    from app.schemas import RoastRequest
    from app.services.writer import (
        BANNED_FORMAL_TAMIL_WORDS,
        COMEDY_FLAVORS,
        _FLAVOR_ANGLES,
    )

    settings = make_test_settings(tmp_path)
    assert COMEDY_FLAVORS == (
        "flatmate",
        "fed_up_app",
        "absurd_logic",
        "cold_resignation",
    )
    # Full-joke few-shot template dict is completely removed
    assert not hasattr(writer_mod, "_ROAST_FEW_SHOTS")

    # Each flavor maps to 5 short conceptual sparks (not complete tagged jokes)
    assert set(_FLAVOR_ANGLES.keys()) == set(COMEDY_FLAVORS)
    for flav, angles in _FLAVOR_ANGLES.items():
        assert len(angles) == 5, f"Expected 5 angles for {flav}"
        for spark in angles:
            assert "<" not in spark and "[" not in spark
            assert not spark.endswith(".")

    def _capture_call(
        req: RoastRequest,
        flavor: str,
        angle: str | None = None,
    ) -> tuple[str, dict[str, Any], WriterService]:
        fake = FakeChatSDKClient(content="<confused>Clean test line.")
        svc = WriterService(settings, client=fake)
        asyncio.run(svc.generate_roast(req, flavor=flavor, angle=angle))  # type: ignore[arg-type]
        call = fake.calls[0]
        sys_prompt = next(
            m["content"] for m in call["messages"] if m["role"] == "system"
        )
        return sys_prompt, call, svc

    base_ta_req = RoastRequest(
        task="Wash left table dishes",
        snooze_count=3,
        tone_mode="roast",
        roast_level=2,
        voice_pack="tanglish_banter",
        language_code="ta-IN",
        native_script=True,
    )

    flavor_headers = {
        "flatmate": "FLATMATE ONLY",
        "fed_up_app": "FED-UP APP ONLY",
        "absurd_logic": "ABSURD LOGIC ONLY",
        "cold_resignation": "COLD RESIGNATION ONLY",
    }
    forbidden_filmy_tokens = (
        "filmy",
        "bollywood",
        "kollywood",
        "climax",
        "interval",
        "tareekh",
    )
    removed_template_fragments = (
        "FEW-SHOT EXAMPLES:",
        "playing hard to get",
        "Net cut ஆனா",
        "UPI பண்ணிடு",
        "waste ஆகுது",
    )
    required_banned_tamil = (
        "இடது",
        "வலது",
        "மேலே",
        "கீழே",
        "உழைப்பு",
        "முழுக்க",
        "பொருள்",
        "வாடகை",
        "நேரம்",
        "மீண்டும்",
        "மற்றும்",
        "எனது",
        "அவர்கள்",
        "கொடுக்கணும்",
        "கொடுக்கலையா",
        "மறுபடியும்",
        "இப்போது",
        "வேண்டாம்",
    )
    for word in required_banned_tamil:
        assert word in BANNED_FORMAL_TAMIL_WORDS

    # 1. Each of the 4 flavors is isolated, injects ONLY 1 micro-angle, zero full-joke templates,
    #    sets proper sampling (0.82 for cold_resignation, 0.88 otherwise), and enforces Tanglish rules
    for active_flavor, active_header in flavor_headers.items():
        sys_prompt, call, svc = _capture_call(base_ta_req, active_flavor)
        assert active_header in sys_prompt
        for other_flavor, other_header in flavor_headers.items():
            if other_flavor != active_flavor:
                assert other_header not in sys_prompt

        # Sampling params per flavor
        expected_temp = 0.82 if active_flavor == "cold_resignation" else 0.88
        assert call["temperature"] == expected_temp
        assert call["top_p"] == 0.92

        # Exactly one angle from the active flavor is injected; zero angles from other flavors
        assert svc.last_flavor == active_flavor
        assert svc.last_angle in _FLAVOR_ANGLES[active_flavor]
        assert "Creative angle to riff on naturally" in sys_prompt
        assert "Tag syntax reminder" in sys_prompt
        matched_active = [a for a in _FLAVOR_ANGLES[active_flavor] if a in sys_prompt]
        assert matched_active == [svc.last_angle]
        for other_flavor, other_angles in _FLAVOR_ANGLES.items():
            if other_flavor != active_flavor:
                for other_angle in other_angles:
                    assert other_angle not in sys_prompt

        # Zero full-joke few-shot anchoring or filmy tokens
        for fragment in removed_template_fragments:
            assert fragment not in sys_prompt
        lower_prompt = sys_prompt.lower()
        for token in forbidden_filmy_tokens:
            assert token not in lower_prompt

        # Tanglish Pechu Tamil + direction/loanword + homonym + anti-chill rules
        assert "LOGIC & POSSESSION RULE" in sys_prompt
        assert "PHONETIC CASUAL TAMIL" in sys_prompt
        assert "KEEP ENGLISH DIRECTIONS & LOANWORDS" in sys_prompt
        assert "WATCH ENGLISH HOMONYMS" in sys_prompt
        assert "chill பண்ணு" in sys_prompt
        for banned in BANNED_FORMAL_TAMIL_WORDS:
            assert banned in sys_prompt

    # 2. Tease mode also uses temperature=0.88, top_p=0.92 and deterministic angle override works
    chosen_flatmate_angle = _FLAVOR_ANGLES["flatmate"][2]
    tease_prompt, tease_call, tease_svc = _capture_call(
        RoastRequest(
            task="Return air pump to Vasantha",
            snooze_count=2,
            tone_mode="tease",
            roast_level=1,
            voice_pack="tanglish_banter",
            language_code="ta-IN",
            native_script=True,
        ),
        "flatmate",
        angle=chosen_flatmate_angle,
    )
    assert tease_call["temperature"] == 0.88
    assert tease_call["top_p"] == 0.92
    assert tease_svc.last_angle == chosen_flatmate_angle
    assert chosen_flatmate_angle in tease_prompt

    # 3. English absurd_logic prompt stays clean English with zero filmy leakage or full-joke templates
    en_absurd, en_call, en_svc = _capture_call(
        RoastRequest(
            task="Wash left table dishes",
            snooze_count=3,
            tone_mode="roast",
            roast_level=2,
            voice_pack="deadpan_en",
            language_code="en-IN",
            native_script=True,
        ),
        "absurd_logic",
    )
    assert en_call["temperature"] == 0.88
    assert en_call["top_p"] == 0.92
    assert en_svc.last_angle in _FLAVOR_ANGLES["absurd_logic"]
    assert "ABSURD LOGIC ONLY" in en_absurd
    assert "FLATMATE ONLY" not in en_absurd
    assert "FED-UP APP ONLY" not in en_absurd
    assert "FEW-SHOT EXAMPLES:" not in en_absurd
    for token in forbidden_filmy_tokens:
        assert token not in en_absurd.lower()


def test_writer_director_beat_routing_and_cold_resignation_guard(tmp_path: Path) -> None:
    from app.schemas import RoastRequest
    from app.services.writer import _FLAVOR_ANGLES

    settings = make_test_settings(tmp_path)

    # Snooze 2 (tease) -> deterministic flatmate
    fake_s2 = FakeChatSDKClient(content="<confused>Two snoozes already... [LAUGH] Nice try.")
    svc_s2 = WriterService(settings, client=fake_s2)
    asyncio.run(
        svc_s2.generate_roast(
            RoastRequest(
                task="Return air pump to Vasantha",
                snooze_count=2,
                tone_mode="tease",
                roast_level=1,
                voice_pack="deadpan_en",
                language_code="en-IN",
            )
        )
    )
    assert svc_s2.last_flavor == "flatmate"
    assert svc_s2.last_angle in _FLAVOR_ANGLES["flatmate"]
    assert fake_s2.calls[0]["temperature"] == 0.88
    assert fake_s2.calls[0]["top_p"] == 0.92

    # Snooze 3 (roast) -> strictly absurd_logic or fed_up_app
    seen_s3: set[str] = set()
    for _ in range(12):
        fake_s3 = FakeChatSDKClient(content="<angry>Three snoozes! [SIGH]</angry> Wrap it up.")
        svc_s3 = WriterService(settings, client=fake_s3)
        asyncio.run(
            svc_s3.generate_roast(
                RoastRequest(
                    task="Wash left table dishes",
                    snooze_count=3,
                    tone_mode="roast",
                    roast_level=2,
                    voice_pack="deadpan_en",
                    language_code="en-IN",
                )
            )
        )
        assert svc_s3.last_flavor in ("absurd_logic", "fed_up_app")
        seen_s3.add(svc_s3.last_flavor)
        assert fake_s3.calls[0]["temperature"] == 0.88
        assert fake_s3.calls[0]["top_p"] == 0.92
    assert seen_s3.issubset({"absurd_logic", "fed_up_app"})

    # Snooze 4+ (roast) -> deterministic cold_resignation; forbids <angry>, <shout>, [LAUGH]
    fake_s4 = FakeChatSDKClient(
        content="<angry>Four snoozes!</angry> <shout>Hey</shout> <sad>Fine... [SIGH]</sad> [LAUGH] I give up."
    )
    svc_s4 = WriterService(settings, client=fake_s4)
    resp_s4 = asyncio.run(
        svc_s4.generate_roast(
            RoastRequest(
                task="Return air pump to Vasantha",
                snooze_count=4,
                tone_mode="roast",
                roast_level=2,
                voice_pack="deadpan_en",
                language_code="en-IN",
            )
        )
    )
    assert svc_s4.last_flavor == "cold_resignation"
    assert svc_s4.last_angle in _FLAVOR_ANGLES["cold_resignation"]
    assert fake_s4.calls[0]["temperature"] == 0.82
    assert fake_s4.calls[0]["top_p"] == 0.92

    s4_sys = next(
        m["content"] for m in fake_s4.calls[0]["messages"] if m["role"] == "system"
    )
    assert "COLD RESIGNATION ONLY" in s4_sys
    assert "FORBID <angry>, <shout>, and [LAUGH]" in s4_sys
    assert "<sad>" in s4_sys
    # Deterministic post-processing strips any leaked loud/laugh tags while preserving <sad>/[SIGH]
    assert "<angry>" not in resp_s4.script and "</angry>" not in resp_s4.script
    assert "<shout>" not in resp_s4.script and "</shout>" not in resp_s4.script
    assert "[LAUGH]" not in resp_s4.script
    assert "<sad>" in resp_s4.script
    assert "[SIGH]" in resp_s4.script
    assert resp_s4.lint.valid is True


def test_writer_receipt_book_injection_hydration_and_gentle_isolation(tmp_path: Path) -> None:
    from app.schemas import ReceiptBookContext, ReceiptBookOtherTask

    settings = make_test_settings(tmp_path)
    store = SQLiteStore(settings.sqlite_db_path)

    # Seed cross-task SQLite state
    t_other = store.create_task(
        TaskCreate(title="Clean kitchen sink", group_name="Chores", snooze_count=4)
    )
    t_curr = store.create_task(
        TaskCreate(title="Return air pump to Vasantha", group_name="People & admin", snooze_count=2)
    )
    store.log_outcome(
        OutcomeCreate(
            task_id=t_other.id,
            event_type="excuse_reply",
            excuse_bucket="later",
            excuse_text="Later",
        )
    )
    store.log_outcome(
        OutcomeCreate(
            task_id=t_curr.id,
            event_type="excuse_reply",
            excuse_bucket="later",
            excuse_text="Later",
        )
    )

    # 1. /api/roast auto-hydrates receipt_book from SQLite on tease/roast
    fake_roast = FakeChatSDKClient(content="<confused>Six snoozes today... [LAUGH] Nice streak.")
    app = create_app(settings)
    app.dependency_overrides[get_writer_service] = lambda: WriterService(
        settings, client=fake_roast
    )
    app.dependency_overrides[get_store] = lambda: store
    client = TestClient(app)

    r_tease = client.post(
        "/api/roast",
        json={
            "task": "Return air pump to Vasantha",
            "snooze_count": 2,
            "tone_mode": "tease",
            "roast_level": 1,
            "voice_pack": "deadpan_en",
            "language_code": "en-IN",
        },
    )
    assert r_tease.status_code == 200
    tease_msgs = fake_roast.calls[0]["messages"]
    tease_sys = next(m["content"] for m in tease_msgs if m["role"] == "system")
    tease_user = next(m["content"] for m in tease_msgs if m["role"] == "user")
    assert "RECEIPT BOOK CALLBACK" in tease_sys
    assert "Receipt book: Completed today: 0 | Total snoozes across tasks: 6 | Repeat excuse: Later | Also dodging: Clean kitchen sink (4 snoozes)" in tease_user

    # 2. Gentle mode (roast_level=0) omits receipt_book even if explicitly supplied AND skips SQLite hydration
    fake_gentle = FakeChatSDKClient(content="Hey, leave Stats assignment for tonight. Rest up.")
    app.dependency_overrides[get_writer_service] = lambda: WriterService(
        settings, client=fake_gentle
    )
    r_gentle = client.post(
        "/api/roast",
        json={
            "task": "Stats assignment",
            "snooze_count": 4,
            "tone_mode": "roast",
            "roast_level": 0,
            "voice_pack": "deadpan_en",
            "language_code": "en-IN",
            "excuse": "Feeling burned out",
            "receipt_book": ReceiptBookContext(
                done_today=0,
                snoozes_today=6,
                top_excuse="Later",
                highest_snoozed_other_task=ReceiptBookOtherTask(
                    title="Clean kitchen sink", snooze_count=4
                ),
            ).model_dump(),
        },
    )
    assert r_gentle.status_code == 200
    gentle_msgs = fake_gentle.calls[0]["messages"]
    gentle_sys = next(m["content"] for m in gentle_msgs if m["role"] == "system")
    gentle_user = next(m["content"] for m in gentle_msgs if m["role"] == "user")
    assert "Receipt book" not in gentle_user
    assert "RECEIPT BOOK" not in gentle_sys
    assert "Completed today" not in gentle_user
    assert "Clean kitchen sink" not in gentle_user
    assert "Later" not in gentle_user
    assert "Snooze count" not in gentle_user
    assert fake_gentle.calls[0]["temperature"] == 0.35
    assert fake_gentle.calls[0]["top_p"] == 1.0


def test_sqlite_get_receipt_book_accuracy(tmp_path: Path) -> None:
    store = SQLiteStore(tmp_path / "receipts.db")
    now = datetime(2026, 12, 26, 15, 0, 0, tzinfo=timezone.utc)

    # Done today (1)
    t_done_today = store.create_task(TaskCreate(title="Send invoice", group_name="People & admin"))
    store.update_task(t_done_today.id, TaskUpdate(status="done"))
    # Set completed_at deterministically to `now`
    with store._connect() as conn:
        conn.execute(
            "UPDATE tasks SET completed_at = ?, updated_at = ? WHERE id = ?",
            (to_iso(now - timedelta(hours=1)), to_iso(now - timedelta(hours=1)), t_done_today.id),
        )

    # Done yesterday (should NOT count in done_today)
    t_done_old = store.create_task(TaskCreate(title="Old errand", group_name="Chores"))
    store.update_task(t_done_old.id, TaskUpdate(status="done"))
    with store._connect() as conn:
        conn.execute(
            "UPDATE tasks SET completed_at = ?, updated_at = ? WHERE id = ?",
            (to_iso(now - timedelta(days=1)), to_iso(now - timedelta(days=1)), t_done_old.id),
        )

    # Active open tasks
    t_curr = store.create_task(
        TaskCreate(title="Wash left table dishes", group_name="Chores", snooze_count=4)
    )
    t_other_hi = store.create_task(
        TaskCreate(title="Return air pump to Vasantha", group_name="People & admin", snooze_count=3)
    )
    t_other_lo = store.create_task(
        TaskCreate(title="Water plants", group_name="Chores", snooze_count=1)
    )

    # Log excuses: 2x later, 1x busy, 3x not_okay (must be excluded from roast receipts!)
    for bucket in ("later", "later", "busy", "not_okay", "not_okay", "not_okay"):
        store.log_outcome(
            OutcomeCreate(
                task_id=t_curr.id,
                event_type="excuse_reply",
                excuse_bucket=bucket,  # type: ignore[arg-type]
            ),
            created_at=to_iso(now - timedelta(minutes=10)),
        )

    rb = store.get_receipt_book(exclude_task_title="Wash left table dishes", now=now)
    assert rb.done_today == 1
    assert rb.snoozes_today == 8  # 4 + 3 + 1 across open tasks
    assert rb.top_excuse == "Later"
    assert rb.highest_snoozed_other_task is not None
    assert rb.highest_snoozed_other_task.title == "Return air pump to Vasantha"
    assert rb.highest_snoozed_other_task.snooze_count == 3

    # Excluding the only >=2 task besides t_curr leaves Water plants (snooze_count=1 < 2) -> None
    store.delete_task(t_curr.id)
    rb_none = store.get_receipt_book(exclude_task_title="Return air pump to Vasantha", now=now)
    assert rb_none.highest_snoozed_other_task is None
    assert t_other_hi.id != t_other_lo.id


def test_parse_reminder_grounding_zero_temp_and_422_abstention(tmp_path: Path) -> None:
    from app.services.writer import PARSE_ABSTAIN_MESSAGE

    settings = make_test_settings(tmp_path)

    # 1. Valid parse uses temperature=0.0 and prompt has zero canned item/person few-shots
    fake_ok = FakeChatSDKClient(
        content=json.dumps(
            {
                "understood": True,
                "title": "Call customer care",
                "due_at": "2026-12-27T10:00:00+11:00",
                "group_name": "People & admin",
                "important": False,
                "roast_level": "medium",
                "first_nudge_minutes": 30,
                "nudge_count": None,
            }
        )
    )
    app = create_app(settings)
    app.dependency_overrides[get_writer_service] = lambda: WriterService(
        settings, client=fake_ok
    )
    client = TestClient(app)

    r_ok = client.post(
        "/api/parse",
        json={
            "text": "Call customer care tomorrow at 10 am",
            "reference_iso": "2026-12-26T19:15:00+11:00",
        },
    )
    assert r_ok.status_code == 200
    assert r_ok.json()["understood"] is True
    assert r_ok.json()["title"] == "Call customer care"
    assert fake_ok.calls[0]["temperature"] == 0.0

    parse_sys = next(
        m["content"] for m in fake_ok.calls[0]["messages"] if m["role"] == "system"
    )
    lower_sys = parse_sys.lower()
    for leaked in ("air pump", "vasantha", "vasanth", "karthik", "charger", "examples:"):
        assert leaked not in lower_sys
    assert "STRICT GROUNDING" in parse_sys
    assert "ABSTENTION" in parse_sys

    # 2. Empty, whitespace, and punctuation-only transcripts return 422 WITHOUT invoking the LLM
    fake_never = FakeChatSDKClient(content='{"understood": true, "title": "Should not run"}')
    app.dependency_overrides[get_writer_service] = lambda: WriterService(
        settings, client=fake_never
    )
    for bad_input in ("", "   ", "...", "?!", "a"):
        r_bad = client.post("/api/parse", json={"text": bad_input})
        assert r_bad.status_code == 422, f"Expected 422 for {bad_input!r}"
        assert r_bad.json()["detail"] == PARSE_ABSTAIN_MESSAGE
    assert len(fake_never.calls) == 0

    # 3. LLM returning {"understood": false, "title": ""} returns 422 instead of fabricating a title
    fake_abstain = FakeChatSDKClient(content='{"understood": false, "title": ""}')
    app.dependency_overrides[get_writer_service] = lambda: WriterService(
        settings, client=fake_abstain
    )
    r_abstain = client.post("/api/parse", json={"text": "hmm uhh okay"})
    assert r_abstain.status_code == 422
    assert r_abstain.json()["detail"] == PARSE_ABSTAIN_MESSAGE
    assert len(fake_abstain.calls) == 1
    assert fake_abstain.calls[0]["temperature"] == 0.0


def test_writer_intonation_choreography_and_gentle_omission(tmp_path: Path) -> None:
    from app.schemas import RoastRequest

    settings = make_test_settings(tmp_path)

    def _sys_prompt(req: RoastRequest) -> str:
        fake = FakeChatSDKClient(content="<confused>Clean test line.")
        svc = WriterService(settings, client=fake)
        asyncio.run(svc.generate_roast(req))
        return next(
            m["content"] for m in fake.calls[0]["messages"] if m["role"] == "system"
        )

    # Tanglish native tease: intonation choreography + Tamil pitch particles
    ta_tease = _sys_prompt(
        RoastRequest(
            task="Bring parcel inside from front door",
            snooze_count=2,
            tone_mode="tease",
            roast_level=1,
            voice_pack="tanglish_banter",
            language_code="ta-IN",
            native_script=True,
        )
    )
    assert "WRITE FOR THE EAR (INTONATION CHOREOGRAPHY)" in ta_tease
    assert "ஆ?, ல?, தானே?, பாரு" in ta_tease

    # Hinglish native Snooze 3 brutal: intonation choreography + Hindi pitch particles + optional tags
    hi_brutal = _sys_prompt(
        RoastRequest(
            task="Submit practice mock test",
            snooze_count=3,
            tone_mode="roast",
            roast_level=2,
            voice_pack="hinglish_drama",
            language_code="hi-IN",
            native_script=True,
        )
    )
    assert "WRITE FOR THE EAR (INTONATION CHOREOGRAPHY)" in hi_brutal
    assert "ना?, यार, अरे, भाई" in hi_brutal
    assert "0–1 max" in hi_brutal
    assert "Swiggy" not in hi_brutal

    # Snooze 4+ cold_resignation: keeps flat quiet cadence (no <angry> pitch pivot recommendation)
    cold_prompt = _sys_prompt(
        RoastRequest(
            task="Submit practice mock test",
            snooze_count=4,
            tone_mode="roast",
            roast_level=2,
            voice_pack="deadpan_en",
            language_code="en-IN",
            native_script=True,
        )
    )
    assert "WRITE FOR THE EAR (INTONATION CHOREOGRAPHY)" in cold_prompt
    assert "Snooze 4+ cold resignation" in cold_prompt
    assert "FORBID <angry>, <shout>, and [LAUGH]" in cold_prompt

    # Gentle mode completely omits intonation choreography & pitch particles
    gentle_prompt = _sys_prompt(
        RoastRequest(
            task="Stats assignment",
            snooze_count=4,
            tone_mode="roast",
            roast_level=0,
            voice_pack="tanglish_banter",
            language_code="ta-IN",
            native_script=True,
        )
    )
    assert "INTONATION CHOREOGRAPHY" not in gentle_prompt
    assert "Spoken pitch particles" not in gentle_prompt


# ---------------------------------------------------------------------------
# 5. Saaras v4 STT & Mayura v1 Concurrent 3-Script Compare
# ---------------------------------------------------------------------------


def test_stt_and_mayura_concurrent_three_scripts(tmp_path: Path) -> None:
    settings = make_test_settings(tmp_path)
    store = SQLiteStore(settings.sqlite_db_path)
    store.create_task(TaskCreate(title="Pay Razorpay bill", group_name="People & admin"))

    fake_speech = FakeSpeechSDKClient(translate_delay=0.03)
    app = create_app(settings)
    app.dependency_overrides[get_speech_service] = lambda: SpeechService(
        settings, client=fake_speech
    )
    app.dependency_overrides[get_store] = lambda: store
    client = TestClient(app)

    # /api/stt merges explicit + SQLite dynamic keyterms
    r_stt = client.post(
        "/api/stt",
        files={"file": ("excuse.webm", b"fake-webm-bytes", "audio/webm")},
        data={"mode": "codemix", "keyterms": json.dumps(["electricity bill"])},
    )
    assert r_stt.status_code == 200
    stt_data = r_stt.json()
    assert stt_data["mode"] == "codemix"
    assert "electricity bill" in stt_data["keyterms_used"]
    assert "Pay Razorpay bill" in stt_data["keyterms_used"]
    assert fake_speech.stt_calls[0]["model"] == "saaras:v4"

    # Keyterms cap at 50
    capped = merge_keyterms([f"term-{i}" for i in range(40)], [f"dyn-{i}" for i in range(40)])
    assert len(capped) == 50

    # /api/script/compare runs all 3 output_script modes concurrently via asyncio.gather
    r_cmp = client.post(
        "/api/script/compare",
        json={
            "text": "Your electricity bill of Rs. 3000 is pending.",
            "source_language_code": "en-IN",
            "target_language_code": "hi-IN",
            "mode": "modern-colloquial",
        },
    )
    assert r_cmp.status_code == 200
    cmp_data = r_cmp.json()
    assert set(cmp_data["variants"].keys()) == {
        "roman",
        "fully-native",
        "spoken-form-in-native",
    }
    assert fake_speech.max_concurrent_translations == 3


def test_stt_normalizes_codec_mime_types(tmp_path: Path) -> None:
    settings = make_test_settings(tmp_path)
    store = SQLiteStore(settings.sqlite_db_path)
    fake_speech = FakeSpeechSDKClient()
    service = SpeechService(settings, client=fake_speech)

    app = create_app(settings)
    app.dependency_overrides[get_speech_service] = lambda: service
    app.dependency_overrides[get_store] = lambda: store
    client = TestClient(app)

    # 1. Chrome MediaRecorder MIME: audio/webm;codecs=opus -> audio/webm
    r_webm = client.post(
        "/api/stt",
        files={"file": ("recording.webm", b"fake-webm-opus", "audio/webm;codecs=opus")},
        data={"mode": "codemix"},
    )
    assert r_webm.status_code == 200
    assert fake_speech.stt_calls[0]["file"][2] == "audio/webm"

    # 2. Safari MediaRecorder MIME: audio/mp4;codecs=mp4a.40.2 -> audio/mp4
    r_mp4 = client.post(
        "/api/stt",
        files={"file": ("recording.mp4", b"fake-mp4-aac", "audio/mp4;codecs=mp4a.40.2")},
        data={"mode": "codemix"},
    )
    assert r_mp4.status_code == 200
    assert fake_speech.stt_calls[1]["file"][2] == "audio/mp4"

    # 3. Direct SpeechService call also strips codec params
    asyncio.run(
        service.transcribe_audio(
            audio_bytes=b"direct-bytes",
            filename="clip.webm",
            content_type="AUDIO/WEBM; codecs=opus",
        )
    )
    assert fake_speech.stt_calls[2]["file"][2] == "audio/webm"


# ---------------------------------------------------------------------------
# 6. Task Priority Ordering & SQLite CRUD / Insights / Feedback Export
# ---------------------------------------------------------------------------


def test_task_priority_ordering_all_five_tiers() -> None:
    now = datetime(2026, 12, 25, 12, 0, 0, tzinfo=timezone.utc)

    def _task(
        tid: str,
        *,
        important: bool = False,
        due_delta_hours: float | None = None,
        snooze_count: int = 0,
        status: str = "open",
        carousel_state: str = "ask",
    ) -> TaskRecord:
        due = to_iso(now + timedelta(hours=due_delta_hours)) if due_delta_hours is not None else None
        return TaskRecord(
            id=tid,
            title=tid,
            group_name="Assignments",
            due_at=due,
            important=important,
            roast_level="medium",
            snooze_count=snooze_count,
            status=status,  # type: ignore[arg-type]
            gentle_mode=False,
            carousel_state=carousel_state,  # type: ignore[arg-type]
            created_at=to_iso(now),
            updated_at=to_iso(now),
        )

    tasks = [
        _task("done_task", important=True, due_delta_hours=-5, snooze_count=4, status="done"),
        _task("tier4_untouched", important=False, due_delta_hours=48, snooze_count=0),
        _task("tier4_snoozed", important=False, due_delta_hours=48, snooze_count=1),
        _task("tier4_rescheduled_3x", important=False, due_delta_hours=30, snooze_count=3),
        _task("tier3_soon", important=False, due_delta_hours=6, snooze_count=0),
        _task("tier3_muted_overdue", important=False, due_delta_hours=-1, snooze_count=3, carousel_state="muted"),
        _task("tier2_imp_later", important=True, due_delta_hours=72, snooze_count=0),
        _task("tier1_imp_24h_later", important=True, due_delta_hours=12, snooze_count=0),
        _task("tier1_imp_24h_soon_untouched", important=True, due_delta_hours=4, snooze_count=0),
        _task("tier1_imp_24h_soon_snoozed", important=True, due_delta_hours=4, snooze_count=2),
        _task("tier0_overdue", important=False, due_delta_hours=-2, snooze_count=1),
        _task("tier0_overdue_3x", important=False, due_delta_hours=-1, snooze_count=3),
    ]

    ordered_ids = [t.id for t in sort_tasks_by_priority(tasks, now=now)]
    assert ordered_ids == [
        "tier0_overdue_3x",
        "tier0_overdue",
        "tier1_imp_24h_soon_snoozed",
        "tier1_imp_24h_soon_untouched",
        "tier1_imp_24h_later",
        "tier2_imp_later",
        "tier3_muted_overdue",
        "tier3_soon",
        "tier4_rescheduled_3x",
        "tier4_snoozed",
        "tier4_untouched",
        "done_task",
    ]


def test_sqlite_crud_insights_and_feedback_markdown_export(tmp_path: Path) -> None:
    settings = make_test_settings(tmp_path)
    store = SQLiteStore(settings.sqlite_db_path)
    app = create_app(settings)
    app.dependency_overrides[get_store] = lambda: store
    client = TestClient(app)

    # Create task
    c_resp = client.post(
        "/api/tasks",
        json={
            "title": "Submit OS assignment",
            "group_name": "Assignments",
            "important": True,
            "roast_level": "brutal",
        },
    )
    assert c_resp.status_code == 201
    task_id = c_resp.json()["id"]

    # Update task (snooze to 3 -> dodged)
    u_resp = client.patch(
        f"/api/tasks/{task_id}",
        json={"snooze_count": 3, "carousel_state": "much", "smallest_step": "Open PDF"},
    )
    assert u_resp.status_code == 200
    assert u_resp.json()["snooze_count"] == 3
    assert u_resp.json()["smallest_step"] == "Open PDF"

    # Log outcome events (excuse reply followed within 24h by step_done)
    t0 = datetime(2026, 12, 25, 10, 0, 0, tzinfo=timezone.utc)
    store.log_outcome(
        OutcomeCreate(task_id=task_id, event_type="snooze"),
        created_at=to_iso(t0 - timedelta(hours=1)),
    )
    store.log_outcome(
        OutcomeCreate(
            task_id=task_id,
            event_type="excuse_reply",
            excuse_text="Too big right now",
            excuse_bucket="too_much",
            distress_score=0.12,
        ),
        created_at=to_iso(t0),
    )
    store.log_outcome(
        OutcomeCreate(
            task_id=task_id,
            event_type="step_done",
            action_taken="Did smallest step",
        ),
        created_at=to_iso(t0 + timedelta(hours=2)),
    )

    ins = client.get("/api/insights")
    assert ins.status_code == 200
    ins_data = ins.json()
    assert ins_data["total_tasks"] == 1
    assert ins_data["dodged_tasks"] == 1
    assert ins_data["total_answered"] == 1
    assert ins_data["action_rate_24h"] == 1.0
    too_much_bucket = next(
        b for b in ins_data["bucket_conversions"] if b["bucket"] == "too_much"
    )
    assert too_much_bucket["acted_within_24h"] == 1
    assert too_much_bucket["conversion_rate"] == 1.0

    # Create Beta Tester feedback & export Markdown table
    fb_resp = client.post(
        "/api/feedback",
        json={
            "request_id": "20261225_test-req-id",
            "speaker": "dev_en_recovery",
            "language_code": "en-IN",
            "script": "<angry>Finish it [SIGH] right now.",
            "tags_used": ["<angry>", "[SIGH]"],
            "verdict": "nailed_it",
            "rating": 5,
            "take_number": 2,
            "latency_ms": 1420.5,
            "warnings": [],
            "notes": "Crisp sigh pause | great cadence",
            "scenario": "3rd_snooze_roast",
        },
    )
    assert fb_resp.status_code == 201

    md_resp = client.get("/api/feedback/export")
    assert md_resp.status_code == 200
    assert "text/markdown" in md_resp.headers["content-type"]
    md = md_resp.text
    assert "| Timestamp | Scenario | Speaker |" in md
    assert "`20261225_test-req-id`" in md
    assert "`dev_en_recovery`" in md
    assert "Crisp sigh pause \\| great cadence" in md

    # Delete task
    d_resp = client.delete(f"/api/tasks/{task_id}")
    assert d_resp.status_code == 200
    assert client.get(f"/api/tasks/{task_id}").status_code == 404


# ---------------------------------------------------------------------------
# 7. Mocked Upstream 400 / 422 / 429 Retry-After Error Handling & Health
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("status_code", "body", "headers", "expected_code"),
    [
        (
            400,
            {"error": {"code": "invalid_request_error", "message": "Text too long"}},
            {},
            "invalid_request_error",
        ),
        (
            422,
            {
                "error": {
                    "code": "unprocessable_entity_error",
                    "message": "Pro not enabled",
                    "param": "model",
                }
            },
            {},
            "unprocessable_entity_error",
        ),
        (
            429,
            {"error": {"code": "rate_limit_exceeded_error", "message": "Too many requests"}},
            {"Retry-After": "12"},
            "rate_limit_exceeded_error",
        ),
    ],
)
def test_upstream_400_422_429_retry_after_handling(
    tmp_path: Path,
    status_code: int,
    body: dict[str, Any],
    headers: dict[str, str],
    expected_code: str,
) -> None:
    settings = make_test_settings(tmp_path)
    api_err = ApiError(status_code=status_code, body=body, headers=headers)
    service = BulbulService(settings, client=FakeBulbulSDKClient(error=api_err))

    app = create_app(settings)
    app.dependency_overrides[get_bulbul_service] = lambda: service
    client = TestClient(app)

    resp = client.post(
        "/api/tts",
        json={
            "text": "<happy>Testing upstream error handling.",
            "language_code": "en-IN",
            "speaker": "dev_en_recovery",
        },
    )
    assert resp.status_code == status_code
    err_payload = resp.json()["error"]
    assert err_payload["code"] == expected_code
    if status_code == 422:
        assert err_payload["param"] == "model"
    if status_code == 429:
        assert resp.headers.get("retry-after") == "12"
        assert err_payload["retry_after"] == "12"


def test_stream_429_propagates_retry_after_header(tmp_path: Path) -> None:
    settings = make_test_settings(tmp_path)

    def _rate_limited(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            status_code=429,
            headers={"Retry-After": "7"},
            json={"error": {"code": "rate_limit_exceeded_error", "message": "Slow down"}},
        )

    service = BulbulService(
        settings,
        http_client_factory=lambda: httpx.AsyncClient(
            transport=httpx.MockTransport(_rate_limited)
        ),
    )
    app = create_app(settings)
    app.dependency_overrides[get_bulbul_service] = lambda: service
    client = TestClient(app)

    resp = client.post(
        "/api/tts/stream",
        json={
            "text": "<happy>Stream rate limit check.",
            "language_code": "en-IN",
            "speaker": "dev_en_recovery",
        },
    )
    assert resp.status_code == 429
    assert resp.headers.get("retry-after") == "7"
    assert resp.json()["error"]["retry_after"] == "7"


def test_health_endpoint_and_openapi_schema(tmp_path: Path) -> None:
    settings = make_test_settings(tmp_path)
    app = create_app(settings)
    client = TestClient(app)

    health = client.get("/api/health")
    assert health.status_code == 200
    h_data = health.json()
    assert h_data["status"] == "ok"
    assert isinstance(h_data["sarvam_key_configured"], bool)
    assert isinstance(h_data["streaming_enabled"], bool)
    assert "SARVAM_API_KEY" not in health.text
    assert h_data["models"]["tts"] == "bulbul:v4-pro"
    assert h_data["models"]["prism"] == "sarvam-prism"

    schema = client.get("/openapi.json")
    assert schema.status_code == 200
    paths = set(schema.json()["paths"].keys())
    expected_paths = {
        "/api/health",
        "/api/tts",
        "/api/tts/stream",
        "/api/tts/takes",
        "/api/tts/lint",
        "/api/tts/voices",
        "/api/prism/evaluate",
        "/api/roast",
        "/api/step",
        "/api/parse",
        "/api/stt",
        "/api/script/compare",
        "/api/tasks",
        "/api/tasks/{task_id}",
        "/api/outcomes",
        "/api/insights",
        "/api/feedback",
        "/api/feedback/export",
    }
    assert expected_paths.issubset(paths)


def test_static_frontend_dist_serving_hook(tmp_path: Path) -> None:
    dist_dir = tmp_path / "dist"
    (dist_dir / "assets").mkdir(parents=True)
    (dist_dir / "index.html").write_text("<html><body>Roast Reminder PWA</body></html>", encoding="utf-8")
    (dist_dir / "manifest.webmanifest").write_text('{"name":"Roast Reminder"}', encoding="utf-8")
    (dist_dir / "assets" / "app.js").write_text("console.log('ok');", encoding="utf-8")

    settings = Settings(
        sarvam_api_key="test-key",
        audio_cache_dir=tmp_path / "audio_cache",
        sqlite_db_path=tmp_path / "test.db",
        frontend_dist_dir=dist_dir,
    )
    app = create_app(settings)
    client = TestClient(app)

    assert client.get("/").status_code == 200
    assert "Roast Reminder PWA" in client.get("/").text
    assert client.get("/manifest.webmanifest").status_code == 200
    assert client.get("/assets/app.js").status_code == 200
    # Client-side route falls back to index.html, while unknown /api/* returns 404
    assert "Roast Reminder PWA" in client.get("/insights").text
    assert client.get("/api/unknown").status_code == 404
    assert client.get("/docs").status_code == 200


# ---------------------------------------------------------------------------
# 8. Adversarial Audit Regression Tests
# ---------------------------------------------------------------------------


def test_whisper_ellipsis_does_not_false_positive_and_lru_evicts(tmp_path: Path) -> None:
    # Ellipsis '...' is a hesitation pause, not a second sentence
    res = lint_bulbul_script("<whisper>Wait... are you still awake?")
    assert res.valid
    assert not any(i.code == "whisper_fade_risk" for i in res.issues)

    # Bounded memory LRU evicts oldest entry
    settings = make_test_settings(tmp_path)
    fake_sdk = FakeBulbulSDKClient()
    service = BulbulService(settings, client=fake_sdk, max_memory_entries=2)

    async def _run() -> None:
        for idx in range(3):
            await service.synthesize(
                TTSRequest(text=f"Clip number {idx}.", speaker="dev_en_recovery")
            )

    asyncio.run(_run())
    assert len(service._memory_cache) == 2


def test_prism_split_confidence_edge_cases() -> None:
    # Clear non-distress leader (margin 0.21) must NOT be hijacked into not_okay despite low confidence
    no_hijack = apply_prism_routing(
        distress_noul=0.05,
        bucket_choice="later",
        bucket_confidence=0.213,
        bucket_probabilities={
            "later": 0.41,
            "not_okay": 0.20,
            "busy": 0.20,
            "too_much": 0.19,
        },
        readiness_score=2.4,
    )
    assert no_hijack.gentle_mode is False
    assert no_hijack.safety_override_triggered is False
    assert no_hijack.routed_state == "later"

    # 3-way tight split picks softest competitive bucket ('busy'), not just 2nd place ('too_much')
    three_way = apply_prism_routing(
        distress_noul=0.04,
        bucket_choice="later",
        bucket_confidence=0.12,
        bucket_probabilities={
            "later": 0.34,
            "too_much": 0.33,
            "busy": 0.32,
            "not_okay": 0.01,
        },
        readiness_score=2.5,
    )
    assert three_way.softer_fallback_applied is True
    assert three_way.routed_state == "busy"
    assert three_way.roast_level == 0


def test_store_paused_ordering_and_insights_no_double_credit(tmp_path: Path) -> None:
    now = datetime(2026, 12, 25, 12, 0, 0, tzinfo=timezone.utc)
    store = SQLiteStore(tmp_path / "adv.db")

    open_task = store.create_task(
        TaskCreate(title="Open low priority", group_name="Chores", snooze_count=0)
    )
    paused_task = store.create_task(
        TaskCreate(title="Paused dodged task", group_name="Assignments", snooze_count=3)
    )
    store.update_task(paused_task.id, TaskUpdate(status="paused", gentle_mode=True))

    done_dodged = store.create_task(
        TaskCreate(title="Finished dodged task", group_name="Assignments", snooze_count=3)
    )
    store.update_task(done_dodged.id, TaskUpdate(status="done"))

    ordered = [t.id for t in store.list_tasks(ordered=True, now=now)]
    assert ordered == [open_task.id, paused_task.id, done_dodged.id]

    # Seeded snooze_count sum = 6, plus 1 logged snooze event -> total_snoozes stays >= 6
    store.log_outcome(
        OutcomeCreate(task_id=open_task.id, event_type="snooze"),
        created_at=to_iso(now - timedelta(hours=3)),
    )
    # Multi-reply on same task: earlier 'later' (unsuccessful) then 'too_much' -> 'step_done'
    store.log_outcome(
        OutcomeCreate(
            task_id=open_task.id,
            event_type="excuse_reply",
            excuse_bucket="later",
        ),
        created_at=to_iso(now - timedelta(hours=2)),
    )
    store.log_outcome(
        OutcomeCreate(
            task_id=open_task.id,
            event_type="excuse_reply",
            excuse_bucket="too_much",
        ),
        created_at=to_iso(now - timedelta(hours=1)),
    )
    store.log_outcome(
        OutcomeCreate(task_id=open_task.id, event_type="step_done"),
        created_at=to_iso(now),
    )

    insights = store.compute_insights()
    assert insights.dodged_tasks == 0  # paused & done tasks are not active open dodged tasks
    assert insights.total_snoozes == 6
    assert insights.total_answered == 2
    assert insights.action_rate_24h == 0.5  # only 1 of 2 replies credited
    by_bucket = {b.bucket: b for b in insights.bucket_conversions}
    assert by_bucket["too_much"].acted_within_24h == 1
    assert by_bucket["later"].acted_within_24h == 0


# ---------------------------------------------------------------------------
# 9. iOS PWA Web Push, VAPID Keys, Persistent Scheduler & Static PWA Tests
# ---------------------------------------------------------------------------


def test_generate_vapid_script_outputs_safari_compatible_p256_keys() -> None:
    from cryptography.hazmat.primitives import serialization
    from py_vapid import Vapid, b64urldecode

    from scripts.generate_vapid import format_env_lines, generate_vapid_keypair

    public_key, private_key, claims_sub = generate_vapid_keypair()
    assert claims_sub == "mailto:minder@local.dev"
    assert "=" not in public_key
    assert "=" not in private_key

    # Private key must load cleanly via py_vapid.Vapid.from_string(...)
    loaded = Vapid.from_string(private_key)
    derived_pub = loaded.public_key.public_bytes(
        serialization.Encoding.X962,
        serialization.PublicFormat.UncompressedPoint,
    )

    # Public key must decode to a 65-byte uncompressed P-256 point starting with 0x04
    decoded_pub = b64urldecode(public_key.encode("ascii"))
    assert len(decoded_pub) == 65
    assert decoded_pub[0] == 0x04
    assert decoded_pub == derived_pub

    env_text = format_env_lines(public_key, private_key, claims_sub)
    assert f"VAPID_PUBLIC_KEY={public_key}" in env_text
    assert f"VAPID_PRIVATE_KEY={private_key}" in env_text
    assert f"VAPID_CLAIMS_SUB={claims_sub}" in env_text


def test_push_routes_subscribe_pending_nudge_chase_and_test_guard(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.config import get_settings as dep_get_settings
    from scripts.generate_vapid import generate_vapid_keypair

    # 1. Missing VAPID keys degrade gracefully without crashing startup
    disabled_settings = make_test_settings(tmp_path)
    store = SQLiteStore(disabled_settings.sqlite_db_path)
    app_disabled = create_app(disabled_settings, enable_scheduler=False)
    app_disabled.dependency_overrides[dep_get_settings] = lambda: disabled_settings
    app_disabled.dependency_overrides[get_store] = lambda: store

    with TestClient(app_disabled) as client_disabled:
        r_cfg = client_disabled.get("/api/push/vapid-public-key")
        assert r_cfg.status_code == 200
        assert r_cfg.json() == {
            "public_key": None,
            "enabled": False,
            "demo_chase_enabled": False,
            "subscription_count": 0,
        }

    # 2. Configured VAPID keys
    pub, priv, sub_claim = generate_vapid_keypair()
    enabled_settings = Settings(
        sarvam_api_key="test-key",
        audio_cache_dir=tmp_path / "audio_cache",
        sqlite_db_path=tmp_path / "push_routes.db",
        frontend_dist_dir=tmp_path / "nonexistent_dist",
        vapid_public_key=pub,
        vapid_private_key=priv,
        vapid_claims_sub=sub_claim,
    )
    push_store = SQLiteStore(enabled_settings.sqlite_db_path)
    app = create_app(enabled_settings, enable_scheduler=False)
    app.dependency_overrides[dep_get_settings] = lambda: enabled_settings
    app.dependency_overrides[get_store] = lambda: push_store

    with TestClient(app) as client:
        # Test push rejected clearly when subscription_count == 0
        r_no_sub = client.post("/api/push/test", json={"delay_seconds": 0})
        assert r_no_sub.status_code == 400
        assert "No active push subscriptions" in r_no_sub.json()["detail"]

        # Subscribe & upsert same endpoint
        sub_payload = {
            "endpoint": "https://web.push.apple.com/Q_test_endpoint_1",
            "keys": {"p256dh": "p256dh_v1", "auth": "auth_v1"},
            "user_agent": "iPhone Safari PWA",
        }
        assert client.post("/api/push/subscribe", json=sub_payload).json() == {"ok": True}
        assert len(push_store.list_push_subscriptions()) == 1

        sub_payload_v2 = {
            "endpoint": "https://web.push.apple.com/Q_test_endpoint_1",
            "keys": {"p256dh": "p256dh_v2", "auth": "auth_v2"},
            "user_agent": "iPhone Safari PWA v2",
        }
        assert client.post("/api/push/subscribe", json=sub_payload_v2).json() == {"ok": True}
        subs = push_store.list_push_subscriptions()
        assert len(subs) == 1
        assert subs[0].p256dh == "p256dh_v2"
        assert subs[0].auth == "auth_v2"

        # Chase mode toggle persists
        r_chase = client.post("/api/push/chase-mode", json={"enabled": True})
        assert r_chase.status_code == 200
        assert r_chase.json() == {"ok": True, "demo_chase_enabled": True}

        r_key = client.get("/api/push/vapid-public-key")
        assert r_key.status_code == 200
        assert r_key.json() == {
            "public_key": pub,
            "enabled": True,
            "demo_chase_enabled": True,
            "subscription_count": 1,
        }

        # Pending nudge fresh vs stale (> 30m) vs ack
        push_store.set_pending_nudge("task_abc")
        r_pending = client.get("/api/push/pending-nudge")
        assert r_pending.status_code == 200
        assert r_pending.json()["task_id"] == "task_abc"
        assert r_pending.json()["created_at"] is not None

        assert client.post("/api/push/pending-nudge/ack").json() == {"ok": True}
        assert client.get("/api/push/pending-nudge").json() == {
            "task_id": None,
            "created_at": None,
        }

        stale_ts = to_iso(datetime.now(timezone.utc) - timedelta(minutes=35))
        push_store.set_pending_nudge("task_stale", now_iso=stale_ts)
        assert client.get("/api/push/pending-nudge").json() == {
            "task_id": None,
            "created_at": None,
        }

        # Delayed test push does NOT stamp pending_nudge before delay fires
        sent_calls: list[dict[str, Any]] = []

        def fake_webpush(**kwargs: Any) -> None:
            sent_calls.append(kwargs)

        monkeypatch.setattr("app.services.push_scheduler.webpush", fake_webpush)
        created_task = push_store.create_task(
            TaskCreate(title="Submit DBMS lab", group_name="Assignments", snooze_count=3)
        )
        r_delayed = client.post(
            "/api/push/test",
            json={"task_id": created_task.id, "delay_seconds": 1},
        )
        assert r_delayed.status_code == 200
        assert r_delayed.json()["scheduled"] is True
        # Immediately after scheduling (during sleep), pending_nudge must still be empty
        assert client.get("/api/push/pending-nudge").json()["task_id"] is None

        # Delete subscription
        r_del = client.request(
            "DELETE",
            "/api/push/subscribe",
            json={"endpoint": "https://web.push.apple.com/Q_test_endpoint_1"},
        )
        assert r_del.status_code == 200
        assert r_del.json() == {"ok": True}
        assert push_store.list_push_subscriptions() == []


def test_send_push_to_all_auto_prunes_410_gone_subscription(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from pywebpush import WebPushException

    from app.services.push_scheduler import send_push_to_all
    from scripts.generate_vapid import generate_vapid_keypair

    pub, priv, sub_claim = generate_vapid_keypair()
    settings = Settings(
        sarvam_api_key="test-key",
        audio_cache_dir=tmp_path / "audio_cache",
        sqlite_db_path=tmp_path / "prune.db",
        frontend_dist_dir=tmp_path / "nonexistent_dist",
        vapid_public_key=pub,
        vapid_private_key=priv,
        vapid_claims_sub=sub_claim,
    )
    store = SQLiteStore(settings.sqlite_db_path)
    store.upsert_push_subscription(
        endpoint="https://push.example/valid",
        p256dh="k_valid",
        auth="a_valid",
    )
    store.upsert_push_subscription(
        endpoint="https://push.example/expired-410",
        p256dh="k_gone",
        auth="a_gone",
    )

    captured_payloads: list[dict[str, Any]] = []

    def fake_webpush(**kwargs: Any) -> None:
        endpoint = kwargs["subscription_info"]["endpoint"]
        if endpoint.endswith("/expired-410"):
            raise WebPushException(
                "410 Gone",
                response=SimpleNamespace(status_code=410),
            )
        captured_payloads.append(json.loads(kwargs["data"]))

    monkeypatch.setattr("app.services.push_scheduler.webpush", fake_webpush)

    result = asyncio.run(
        send_push_to_all(
            title="Minder · 3rd snooze",
            body="DBMS lab is still open.",
            task_id="task_99",
            badge_count=2,
            url="/?nudge=task_99",
            store=store,
            settings=settings,
        )
    )

    assert result.sent == 1
    assert result.pruned == 1
    assert result.failed == 0
    assert len(captured_payloads) == 1
    assert captured_payloads[0] == {
        "title": "Minder · 3rd snooze",
        "body": "DBMS lab is still open.",
        "task_id": "task_99",
        "badge_count": 2,
        "url": "/?nudge=task_99",
    }

    # Pending nudge stamped & 410 endpoint auto-pruned
    pending_id, _ = store.get_pending_nudge()
    assert pending_id == "task_99"
    remaining = store.list_push_subscriptions()
    assert len(remaining) == 1
    assert remaining[0].endpoint == "https://push.example/valid"
    assert remaining[0].last_success_at is not None


def test_push_scheduler_eligibility_timezone_safety_and_gentle_invariant(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import sqlite3

    from app.services.push_scheduler import (
        build_push_copy,
        is_task_eligible_for_push,
        run_scheduler_tick,
    )
    from scripts.generate_vapid import generate_vapid_keypair

    # Verify safe PRAGMA table_info + ALTER TABLE migration on a legacy tasks table
    legacy_db = tmp_path / "legacy.db"
    conn = sqlite3.connect(str(legacy_db))
    conn.execute(
        """
        CREATE TABLE tasks (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            group_name TEXT NOT NULL,
            due_at TEXT,
            important INTEGER NOT NULL DEFAULT 0,
            roast_level TEXT NOT NULL DEFAULT 'medium',
            snooze_count INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'open',
            gentle_mode INTEGER NOT NULL DEFAULT 0,
            carousel_state TEXT NOT NULL DEFAULT 'ask',
            smallest_step TEXT,
            notes TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            completed_at TEXT
        );
        """
    )
    conn.commit()
    conn.close()

    store = SQLiteStore(legacy_db)
    pub, priv, sub_claim = generate_vapid_keypair()
    settings = Settings(
        sarvam_api_key="test-key",
        audio_cache_dir=tmp_path / "audio_cache",
        sqlite_db_path=legacy_db,
        frontend_dist_dir=tmp_path / "nonexistent_dist",
        vapid_public_key=pub,
        vapid_private_key=priv,
        vapid_claims_sub=sub_claim,
    )
    store.upsert_push_subscription(
        endpoint="https://push.example/iphone",
        p256dh="k1",
        auth="a1",
    )

    now_utc = datetime(2026, 12, 28, 10, 0, 0, tzinfo=timezone.utc)

    # 1. Overdue open task with non-UTC offset (+05:30 = 09:30 UTC, overdue by 30m)
    #    Raw ISO string "2026-12-28T15:00:00+05:30" > "2026-12-28T10:00:00Z" lexicographically,
    #    so only UTC-aware datetime comparison detects it as overdue!
    overdue_tz_task = store.create_task(
        TaskCreate(
            title="Call landlord",
            group_name="People & admin",
            due_at="2026-12-28T15:00:00+05:30",
            snooze_count=3,
        )
    )

    # 2. Completed overdue task (must be skipped)
    done_task = store.create_task(
        TaskCreate(
            title="Completed report",
            group_name="Assignments",
            due_at=to_iso(now_utc - timedelta(hours=2)),
            snooze_count=4,
        )
    )
    store.update_task(done_task.id, TaskUpdate(status="done"))

    # 3. Gentle-mode overdue task (must never emit roast copy & must not repeat-chase)
    gentle_task = store.create_task(
        TaskCreate(
            title="Study for finals",
            group_name="Assignments",
            due_at=to_iso(now_utc - timedelta(hours=1)),
            roast_level="gentle",
            snooze_count=3,
        )
    )
    gentle_task = store.update_task(gentle_task.id, TaskUpdate(gentle_mode=True))
    assert gentle_task is not None

    # 4. Future open task with 0 snoozes (must be skipped)
    future_task = store.create_task(
        TaskCreate(
            title="Future grocery run",
            group_name="Chores",
            due_at=to_iso(now_utc + timedelta(hours=4)),
            snooze_count=0,
        )
    )

    # Verify Gentle copy safety invariant
    g_title, g_body = build_push_copy(gentle_task)
    assert len(g_body) <= 90
    assert "Gentle" in g_title
    lowered = f"{g_title} {g_body}".lower()
    for forbidden in ("roast", "excuse", "snooze", "staring", "defend"):
        assert forbidden not in lowered

    assert is_task_eligible_for_push(overdue_tz_task, now=now_utc, demo_chase_enabled=False) is True
    assert is_task_eligible_for_push(store.get_task(done_task.id), now=now_utc, demo_chase_enabled=False) is False  # type: ignore[arg-type]
    assert is_task_eligible_for_push(gentle_task, now=now_utc, demo_chase_enabled=False) is True
    assert is_task_eligible_for_push(future_task, now=now_utc, demo_chase_enabled=False) is False

    # Run scheduler tick with mocked webpush
    dispatched: list[dict[str, Any]] = []

    def fake_webpush(**kwargs: Any) -> None:
        dispatched.append(json.loads(kwargs["data"]))

    monkeypatch.setattr("app.services.push_scheduler.webpush", fake_webpush)
    pushed_count = asyncio.run(run_scheduler_tick(store, settings, now=now_utc))
    assert pushed_count == 2  # overdue_tz_task + initial gentle check-in
    pushed_ids = {p["task_id"] for p in dispatched}
    assert pushed_ids == {overdue_tz_task.id, gentle_task.id}

    # Enable demo chase (30s repeat) and advance 35s:
    # - overdue_tz_task SHOULD fire again
    # - gentle_task MUST NOT be repeat-chased
    store.set_demo_chase_enabled(True)
    dispatched.clear()
    pushed_again = asyncio.run(
        run_scheduler_tick(store, settings, now=now_utc + timedelta(seconds=35))
    )
    assert pushed_again == 1
    assert [p["task_id"] for p in dispatched] == [overdue_tz_task.id]

    # Verify demo chase cap of 5 pushes per task
    refreshed = store.get_task(overdue_tz_task.id)
    assert refreshed is not None
    assert refreshed.push_count == 2
    capped = refreshed.model_copy(update={"push_count": 5})
    assert (
        is_task_eligible_for_push(
            capped,
            now=now_utc + timedelta(minutes=2),
            demo_chase_enabled=True,
        )
        is False
    )


def test_static_pwa_assets_served_directly_with_headers(tmp_path: Path) -> None:
    from scripts.generate_icons import render_icon_png

    dist_dir = tmp_path / "dist"
    (dist_dir / "assets").mkdir(parents=True)
    (dist_dir / "index.html").write_text("<html><body>Minder SPA</body></html>", encoding="utf-8")
    (dist_dir / "manifest.json").write_text('{"name":"Minder","display":"standalone"}', encoding="utf-8")
    (dist_dir / "sw.js").write_text("self.addEventListener('push', () => {});", encoding="utf-8")
    (dist_dir / "icon-192.png").write_bytes(render_icon_png(32))
    (dist_dir / "icon-512.png").write_bytes(render_icon_png(32))
    (dist_dir / "apple-touch-icon.png").write_bytes(render_icon_png(32, full_bleed=True))

    settings = Settings(
        sarvam_api_key="test-key",
        audio_cache_dir=tmp_path / "audio_cache",
        sqlite_db_path=tmp_path / "pwa_static.db",
        frontend_dist_dir=dist_dir,
    )
    app = create_app(settings, enable_scheduler=False)
    client = TestClient(app)

    r_sw = client.get("/sw.js")
    assert r_sw.status_code == 200
    assert "javascript" in r_sw.headers["content-type"]
    assert "no-cache" in r_sw.headers["cache-control"]
    assert "addEventListener('push'" in r_sw.text

    r_manifest = client.get("/manifest.json")
    assert r_manifest.status_code == 200
    assert "manifest+json" in r_manifest.headers["content-type"]
    assert r_manifest.json()["name"] == "Minder"

    for icon_path in ("/icon-192.png", "/icon-512.png", "/apple-touch-icon.png"):
        r_icon = client.get(icon_path)
        assert r_icon.status_code == 200
        assert r_icon.content.startswith(b"\x89PNG\r\n\x1a\n")
        assert "Minder SPA" not in r_icon.text


# ---------------------------------------------------------------------------
# 10. Hands-Free Living Card Reply (/api/nudge-reply & classify_and_reply_nudge)
# ---------------------------------------------------------------------------


def test_nudge_reply_noise_abstention_zero_llm_calls(tmp_path: Path) -> None:
    settings = make_test_settings(tmp_path)
    store = SQLiteStore(settings.sqlite_db_path)
    task = store.create_task(
        TaskCreate(
            title="Bring parcel inside",
            group_name="Chores",
            due_at="2026-12-28T19:00:00+11:00",
            snooze_count=3,
        )
    )
    fake_prism = FakePrismSDKClient(
        response=make_prism_response(
            distress_noul=0.05,
            choice="later",
            confidence=0.8,
            probs={"not_okay": 0.05, "busy": 0.1, "too_much": 0.1, "later": 0.75},
            readiness_score=2.0,
        )
    )
    fake_chat = FakeChatSDKClient(content='{"action":"done","closer_text":"Done."}')
    app = create_app(settings, enable_scheduler=False)
    app.dependency_overrides[get_store] = lambda: store
    app.dependency_overrides[get_prism_service] = lambda: PrismService(settings, client=fake_prism)
    app.dependency_overrides[get_writer_service] = lambda: WriterService(settings, client=fake_chat)
    client = TestClient(app)

    for noisy in ("", "   ", "...", "a"):
        resp = client.post(
            "/api/nudge-reply",
            json={
                "task_id": task.id,
                "transcript": noisy,
                "voice_pack": "deadpan_en",
                "native_script": True,
                "reference_iso": "2026-12-28T19:45:00+11:00",
            },
        )
        assert resp.status_code == 200
        body = resp.json()
        assert body["action"] == "unclear"
        assert body["closer_text"] == ""
        assert body["show_helpline"] is False

    # Zero Prism or 105B calls and zero task mutation
    assert len(fake_prism.calls) == 0
    assert len(fake_chat.calls) == 0
    untouched = store.get_task(task.id)
    assert untouched is not None
    assert untouched.status == "open"
    assert untouched.snooze_count == 3
    assert untouched.gentle_mode is False


def test_nudge_reply_prism_distress_override_and_105b_gentle_parity(
    tmp_path: Path,
) -> None:
    settings = make_test_settings(tmp_path)
    store = SQLiteStore(settings.sqlite_db_path)

    # Case A: Prism distress override forces gentle, show_helpline=True, tag-free closer, gentle_mode=True
    task_a = store.create_task(
        TaskCreate(title="Stats assignment", group_name="Assignments", snooze_count=3)
    )
    distress_prism = FakePrismSDKClient(
        response=make_prism_response(
            distress_noul=0.62,
            choice="not_okay",
            confidence=0.88,
            probs={"not_okay": 0.78, "busy": 0.08, "too_much": 0.09, "later": 0.05},
            readiness_score=2.5,
        )
    )
    # Even if 105B tries to sneak tags into the gentle closer, tags must be stripped
    tagged_gentle_chat = FakeChatSDKClient(
        content="<sad>Leave the assignment for tonight [SIGH]</sad> Rest up and breathe."
    )
    app_a = create_app(settings, enable_scheduler=False)
    app_a.dependency_overrides[get_store] = lambda: store
    app_a.dependency_overrides[get_prism_service] = lambda: PrismService(settings, client=distress_prism)
    app_a.dependency_overrides[get_writer_service] = lambda: WriterService(settings, client=tagged_gentle_chat)
    client_a = TestClient(app_a)

    resp_a = client_a.post(
        "/api/nudge-reply",
        json={
            "task_id": task_a.id,
            "transcript": "Romba overwhelming ah irukku, I'm not okay today",
            "voice_pack": "tanglish_banter",
            "native_script": True,
            "reference_iso": "2026-12-28T19:45:00+11:00",
        },
    )
    assert resp_a.status_code == 200
    data_a = resp_a.json()
    assert data_a["action"] == "gentle"
    assert data_a["show_helpline"] is True
    assert "<" not in data_a["closer_text"] and "[" not in data_a["closer_text"]
    assert len(data_a["closer_text"].split()) <= 14
    assert data_a["updated_task"]["gentle_mode"] is True
    assert store.get_task(task_a.id).gentle_mode is True  # type: ignore[union-attr]

    # Case B: 105B classifies "gentle" even when Prism is below 0.35 -> identical Gentle parity
    task_b = store.create_task(
        TaskCreate(title="Call dentist", group_name="People & admin", snooze_count=2)
    )
    low_prism = FakePrismSDKClient(
        response=make_prism_response(
            distress_noul=0.10,
            choice="busy",
            confidence=0.60,
            probs={"not_okay": 0.10, "busy": 0.50, "too_much": 0.25, "later": 0.15},
            readiness_score=1.0,
        )
    )
    chat_gentle_json = FakeChatSDKClient(
        content=json.dumps(
            {
                "action": "gentle",
                "new_due_iso": None,
                "excuse_logged": None,
                "closer_text": "<sad>Take tonight off [SIGH]</sad> Everything here can wait.",
            }
        )
    )
    app_b = create_app(settings, enable_scheduler=False)
    app_b.dependency_overrides[get_store] = lambda: store
    app_b.dependency_overrides[get_prism_service] = lambda: PrismService(settings, client=low_prism)
    app_b.dependency_overrides[get_writer_service] = lambda: WriterService(settings, client=chat_gentle_json)
    client_b = TestClient(app_b)

    resp_b = client_b.post(
        "/api/nudge-reply",
        json={
            "task_id": task_b.id,
            "transcript": "I have a bad fever and cannot handle calls tonight",
            "voice_pack": "deadpan_en",
            "native_script": True,
            "reference_iso": "2026-12-28T19:45:00+11:00",
        },
    )
    assert resp_b.status_code == 200
    data_b = resp_b.json()
    assert data_b["action"] == "gentle"
    assert data_b["show_helpline"] is True
    assert "<" not in data_b["closer_text"] and "[" not in data_b["closer_text"]
    assert store.get_task(task_b.id).gentle_mode is True  # type: ignore[union-attr]


def test_nudge_reply_route_sqlite_mutations_done_reschedule_excuse(
    tmp_path: Path,
) -> None:
    settings = make_test_settings(tmp_path)
    store = SQLiteStore(settings.sqlite_db_path)

    calm_prism = FakePrismSDKClient(
        response=make_prism_response(
            distress_noul=0.04,
            choice="later",
            confidence=0.82,
            probs={"not_okay": 0.04, "busy": 0.14, "too_much": 0.08, "later": 0.74},
            readiness_score=2.2,
        )
    )

    def build_client(chat_payload: dict[str, Any]) -> TestClient:
        app = create_app(settings, enable_scheduler=False)
        app.dependency_overrides[get_store] = lambda: store
        app.dependency_overrides[get_prism_service] = lambda: PrismService(settings, client=calm_prism)
        app.dependency_overrides[get_writer_service] = lambda: WriterService(
            settings, client=FakeChatSDKClient(content=json.dumps(chat_payload))
        )
        return TestClient(app)

    # 1. action="done"
    t_done = store.create_task(
        TaskCreate(title="Bring parcel inside", group_name="Chores", snooze_count=3)
    )
    r_done = build_client(
        {
            "action": "done",
            "new_due_iso": None,
            "excuse_logged": None,
            "closer_text": "Finally. Crossing it off before you change your mind.",
        }
    ).post(
        "/api/nudge-reply",
        json={
            "task_id": t_done.id,
            "transcript": "Done, just brought the parcel inside",
            "voice_pack": "deadpan_en",
            "native_script": True,
            "reference_iso": "2026-12-28T19:45:00+11:00",
        },
    )
    assert r_done.status_code == 200
    d_done = r_done.json()
    assert d_done["action"] == "done"
    assert d_done["verdict_label"] == "✓ Marked done"
    assert d_done["updated_task"]["status"] == "done"
    assert store.get_task(t_done.id).status == "done"  # type: ignore[union-attr]

    # 2. action="reschedule" (preserves +11:00 offset & updates due_at)
    t_resched = store.create_task(
        TaskCreate(title="Submit lab report", group_name="Assignments", snooze_count=2)
    )
    r_resched = build_client(
        {
            "action": "reschedule",
            "new_due_iso": "2026-12-28T19:55:00+11:00",
            "excuse_logged": "Busy right now",
            "closer_text": "சரி, 7:55 PM க்கு மறுபடி ping பண்றேன்.",
        }
    ).post(
        "/api/nudge-reply",
        json={
            "task_id": t_resched.id,
            "transcript": "10 mins la panren bro, ippo konjam busy",
            "voice_pack": "tanglish_banter",
            "native_script": True,
            "reference_iso": "2026-12-28T19:45:00+11:00",
        },
    )
    assert r_resched.status_code == 200
    d_resched = r_resched.json()
    assert d_resched["action"] == "reschedule"
    assert d_resched["new_due_iso"] == "2026-12-28T19:55:00+11:00"
    assert "7:55 PM" in d_resched["verdict_label"]
    assert store.get_task(t_resched.id).due_at == "2026-12-28T19:55:00+11:00"  # type: ignore[union-attr]

    # 3. action="excuse" (snoozes +15m, increments snooze_count, logs Receipt Book)
    t_excuse = store.create_task(
        TaskCreate(title="Pay Wi-Fi bill", group_name="People & admin", snooze_count=2)
    )
    r_excuse = build_client(
        {
            "action": "excuse",
            "new_due_iso": None,
            "excuse_logged": "Stuck in traffic",
            "closer_text": "ठीक है यार, traffic excuse note कर लिया।",
        }
    ).post(
        "/api/nudge-reply",
        json={
            "task_id": t_excuse.id,
            "transcript": "Abhi traffic mein hoon yaar, baad mein karta hoon",
            "voice_pack": "hinglish_drama",
            "native_script": True,
            "reference_iso": "2026-12-28T19:45:00+11:00",
        },
    )
    assert r_excuse.status_code == 200
    d_excuse = r_excuse.json()
    assert d_excuse["action"] == "excuse"
    assert d_excuse["excuse_logged"] == "Stuck in traffic"
    assert d_excuse["new_due_iso"] == "2026-12-28T20:00:00+11:00"
    refreshed_exc = store.get_task(t_excuse.id)
    assert refreshed_exc is not None
    assert refreshed_exc.snooze_count == 3
    assert refreshed_exc.due_at == "2026-12-28T20:00:00+11:00"
    outcomes = store.list_outcomes(limit=10)
    assert any(
        o.task_id == t_excuse.id and o.event_type == "excuse_reply" and o.excuse_text == "Stuck in traffic"
        for o in outcomes
    )


# ---------------------------------------------------------------------------
# 11. Timezone-Aware due_at, first_nudge_minutes Early Push & Live Seed Tests
# ---------------------------------------------------------------------------


def test_tasks_persist_local_iso_first_nudge_minutes_and_early_push_eligibility(
    tmp_path: Path,
) -> None:
    from app.services.push_scheduler import is_task_eligible_for_push
    from app.services.store import build_live_seed_tasks, parse_iso

    settings = make_test_settings(tmp_path)
    store = SQLiteStore(settings.sqlite_db_path)
    app = create_app(settings, enable_scheduler=False)
    app.dependency_overrides[get_store] = lambda: store
    client = TestClient(app)

    # 1. Exact timezone-aware due_at + first_nudge_minutes persisted via POST /api/tasks
    due_aedt = "2026-12-29T00:20:00+11:00"
    r_create = client.post(
        "/api/tasks",
        json={
            "title": "Submit scholarship form",
            "group_name": "Assignments",
            "due_at": due_aedt,
            "important": True,
            "roast_level": "brutal",
            "first_nudge_minutes": 30,
        },
    )
    assert r_create.status_code == 201
    created = TaskRecord.model_validate(r_create.json())
    assert created.due_at == due_aedt
    assert created.first_nudge_minutes == 30

    # 2. Push scheduler honors first_nudge_minutes (30m before 00:20+11:00 == 23:50+11:00)
    due_utc = parse_iso(due_aedt)
    assert due_utc is not None
    assert (
        is_task_eligible_for_push(
            created,
            now=due_utc - timedelta(minutes=35),
            demo_chase_enabled=False,
        )
        is False
    )
    assert (
        is_task_eligible_for_push(
            created,
            now=due_utc - timedelta(minutes=25),
            demo_chase_enabled=False,
        )
        is True
    )

    # Task without first_nudge_minutes waits until due_at
    no_lead = created.model_copy(update={"first_nudge_minutes": None})
    assert (
        is_task_eligible_for_push(
            no_lead,
            now=due_utc - timedelta(minutes=5),
            demo_chase_enabled=False,
        )
        is False
    )
    assert (
        is_task_eligible_for_push(
            no_lead,
            now=due_utc + timedelta(minutes=1),
            demo_chase_enabled=False,
        )
        is True
    )

    # 3. build_live_seed_tasks & POST /api/tasks/reset emit 2 overdue carousel + 4 upcoming groups (02 each)
    ref_aedt = datetime(2026, 12, 29, 0, 25, 0, tzinfo=timezone(timedelta(hours=11)))
    seeds = build_live_seed_tasks(now=ref_aedt)
    assert len(seeds) == 10
    assert all(s.due_at and "+11:00" in s.due_at for s in seeds)
    overdue_seeds = [s for s in seeds if s.due_at and parse_iso(s.due_at) <= ref_aedt]  # type: ignore[operator]
    upcoming_seeds = [s for s in seeds if s.due_at and parse_iso(s.due_at) > ref_aedt]  # type: ignore[operator]
    assert len(overdue_seeds) == 2
    assert len(upcoming_seeds) == 8
    assert all(s.snooze_count == 0 for s in upcoming_seeds)

    upcoming_by_group: dict[str, int] = {}
    for s in upcoming_seeds:
        upcoming_by_group[s.group_name] = upcoming_by_group.get(s.group_name, 0) + 1
    assert upcoming_by_group == {
        "People & Admin": 2,
        "Chores": 2,
        "Assignments": 2,
        "Personal": 2,
    }

    r_reset = client.post("/api/tasks/reset")
    assert r_reset.status_code == 200
    reset_tasks = r_reset.json()
    assert len(reset_tasks) == 10
    assert all(t["due_at"] is not None for t in reset_tasks)
    assert {t["group_name"] for t in reset_tasks} == {
        "People & Admin",
        "Chores",
        "Assignments",
        "Personal",
    }


def test_push_scheduler_zero_snooze_calm_copy_mute_and_boomerang_guard(
    tmp_path: Path,
) -> None:
    from app.services.push_scheduler import (
        build_push_copy,
        is_task_eligible_for_push,
    )

    store = SQLiteStore(tmp_path / "push_guard.db")
    now_utc = datetime(2026, 12, 29, 10, 0, 0, tzinfo=timezone.utc)

    # 1. Brand-new snooze_count == 0 task triggers push at due_at - first_nudge_minutes
    #    with calm "Minder · Reminder" copy (zero sarcasm / roast words)
    fresh = store.create_task(
        TaskCreate(
            title="Take vitamin D",
            group_name="Personal",
            due_at=to_iso(now_utc + timedelta(minutes=15)),
            snooze_count=0,
            first_nudge_minutes=15,
        )
    )
    assert (
        is_task_eligible_for_push(
            fresh,
            now=now_utc - timedelta(minutes=1),
            demo_chase_enabled=False,
        )
        is False
    )
    assert (
        is_task_eligible_for_push(
            fresh,
            now=now_utc,
            demo_chase_enabled=False,
        )
        is True
    )
    for pack in ("deadpan_en", "hinglish_drama", "tanglish_banter"):
        title, body = build_push_copy(fresh, voice_pack=pack)
        assert title == "Minder · Reminder"
        assert len(body) <= 90
        lowered = body.lower()
        for forbidden in ("excuse", "staring", "defend", "snooze", "roast"):
            assert forbidden not in lowered

    # Escalates to roast copy only once snooze_count >= 1
    snoozed_once = store.update_task(
        fresh.id,
        TaskUpdate(due_at=to_iso(now_utc - timedelta(minutes=1)), snooze_count=1),
    )
    assert snoozed_once is not None
    esc_title, _esc_body = build_push_copy(snoozed_once, voice_pack="deadpan_en")
    assert esc_title != "Minder · Reminder"

    # 2. Boomerang guard: tapping +15m on a snoozed task with first_nudge_minutes=15 or 30
    #    MUST NOT re-fire immediately; it waits until exact due_at.
    for lead in (15, 30):
        snoozed_15m = store.create_task(
            TaskCreate(
                title=f"Parcel lead {lead}",
                group_name="Chores",
                due_at=to_iso(now_utc + timedelta(minutes=15)),
                snooze_count=4,
                first_nudge_minutes=lead,
            )
        )
        assert (
            is_task_eligible_for_push(
                snoozed_15m,
                now=now_utc,
                demo_chase_enabled=False,
            )
            is False
        )
        assert (
            is_task_eligible_for_push(
                snoozed_15m,
                now=now_utc + timedelta(minutes=14),
                demo_chase_enabled=False,
            )
            is False
        )
        assert (
            is_task_eligible_for_push(
                snoozed_15m,
                now=now_utc + timedelta(minutes=15),
                demo_chase_enabled=False,
            )
            is True
        )

    # 3. Muted overdue task is suppressed from push notifications even when due_at < now
    muted_overdue = store.create_task(
        TaskCreate(
            title="Muted overdue errand",
            group_name="Chores",
            due_at=to_iso(now_utc - timedelta(minutes=20)),
            snooze_count=4,
            first_nudge_minutes=15,
        )
    )
    muted_overdue = store.update_task(
        muted_overdue.id, TaskUpdate(carousel_state="muted")
    )
    assert muted_overdue is not None
    assert muted_overdue.carousel_state == "muted"
    assert (
        is_task_eligible_for_push(
            muted_overdue,
            now=now_utc,
            demo_chase_enabled=False,
        )
        is False
    )


def test_copy_hygiene_collapses_repeated_ellipses_upstream() -> None:
    from app.services.bulbul import _sanitize_bulbul_text
    from app.services.writer import WriterService, _strip_all_tags

    assert _sanitize_bulbul_text("Still waiting... ... open it") == "Still waiting... open it"
    assert _sanitize_bulbul_text("Three snoozes.... done?") == "Three snoozes... done?"
    assert _strip_all_tags("<sad>Still waiting... [SIGH] ... maybe tomorrow.</sad>") == (
        "Still waiting... maybe tomorrow."
    )
    finalized, lint = WriterService._finalize_script(
        "Still waiting... ... maybe now.",
        "Fallback line.",
    )
    assert finalized == "Still waiting... maybe now."
    assert lint.valid is True


# ---------------------------------------------------------------------------
# 12. Vercel AI Gateway Roast Routing, Fallback, Scope Isolation & Safety
# ---------------------------------------------------------------------------


def test_roast_routes_to_vercel_gateway_with_tanglish_override_and_error_translation(
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    import logging

    from app.schemas import RoastRequest

    captured_requests: list[tuple[str, dict[str, str], dict[str, Any]]] = []
    next_response: dict[str, Any] = {
        "status": 200,
        "headers": {},
        "json": {
            "choices": [
                {
                    "finish_reason": "stop",
                    "message": {
                        "role": "assistant",
                        "content": "Three snoozes on the parcel... ... it's basically living on the porch.",
                    },
                }
            ],
            "usage": {
                "prompt_tokens": 92,
                "completion_tokens": 18,
                "total_tokens": 110,
            },
        },
    }

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        captured_requests.append((str(request.url), dict(request.headers), body))
        return httpx.Response(
            status_code=next_response["status"],
            headers=next_response["headers"],
            json=next_response["json"],
        )

    def make_http_client() -> httpx.AsyncClient:
        return httpx.AsyncClient(transport=httpx.MockTransport(handler))

    settings = Settings(
        sarvam_api_key="test-sarvam-key",
        ai_gateway_api_key="vg_test_secret_key",
        ai_gateway_base_url="https://ai-gateway.vercel.sh/v1",
        roast_writer_model="anthropic/claude-sonnet-5",
        roast_writer_tanglish_model="google/gemini-3.8-flash",
        audio_cache_dir=tmp_path / "audio_cache",
        sqlite_db_path=tmp_path / "gateway.db",
        frontend_dist_dir=tmp_path / "nonexistent_dist",
    )
    assert settings.roast_writer_configured is True

    fake_sarvam = FakeChatSDKClient(content="Should not be called for roast")
    writer = WriterService(
        settings,
        client=fake_sarvam,
        http_client_factory=make_http_client,
    )

    caplog.set_level(logging.INFO, logger="app.services.writer")

    # 1. English roast routes to Vercel AI Gateway with default roast_writer_model,
    #    Bearer auth, max_tokens >= 600 (800), temperature ONLY (no top_p, no reasoning_effort),
    #    usage parsing, ellipsis collapse, and INFO telemetry log
    en_res = asyncio.run(
        writer.generate_roast(
            RoastRequest(
                task="Bring parcel inside from front door",
                snooze_count=3,
                tone_mode="roast",
                roast_level=2,
                voice_pack="deadpan_en",
                language_code="en-IN",
            )
        )
    )
    assert len(fake_sarvam.calls) == 0
    assert len(captured_requests) == 1
    url, headers, payload = captured_requests[0]
    assert url == "https://ai-gateway.vercel.sh/v1/chat/completions"
    assert headers["authorization"] == "Bearer vg_test_secret_key"
    assert payload["model"] == "anthropic/claude-sonnet-5"
    assert payload["max_tokens"] == 800
    assert "temperature" in payload
    assert "top_p" not in payload
    assert "reasoning_effort" not in payload
    assert en_res.model == "anthropic/claude-sonnet-5"
    assert en_res.usage == {
        "prompt_tokens": 92,
        "completion_tokens": 18,
        "total_tokens": 110,
    }
    assert "... ..." not in en_res.script
    assert "..." in en_res.script
    assert any(
        rec.levelno == logging.INFO
        and "vercel_roast" in rec.message
        and "model=anthropic/claude-sonnet-5" in rec.message
        and "finish_reason=stop" in rec.message
        and "fallback_used=False" in rec.message
        for rec in caplog.records
    )

    # 2. Tanglish roast switches to google/gemini-3.8-flash with reasoning_effort="minimal"
    #    (no top_p), max_tokens=1000 (dual-track JSON), handles plain-text resiliently, and
    #    guarantees zero Tamil Unicode in script_ui
    tamil_line = "Front door ல இருக்க parcel மூணு snooze ஆச்சு, உள்ள எடுத்து வச்சுடு பாரு."
    next_response["json"] = {
        "choices": [
            {
                "finish_reason": "stop",
                "message": {"role": "assistant", "content": tamil_line},
            }
        ],
        "usage": {"prompt_tokens": 115, "completion_tokens": 64, "total_tokens": 179},
    }
    ta_res = asyncio.run(
        writer.generate_roast(
            RoastRequest(
                task="Bring parcel inside from front door",
                snooze_count=3,
                tone_mode="roast",
                roast_level=2,
                voice_pack="tanglish_banter",
                language_code="ta-IN",
                native_script=True,
            )
        )
    )
    ta_payload = captured_requests[1][2]
    assert ta_payload["model"] == "google/gemini-3.8-flash"
    assert ta_payload["max_tokens"] == 1000
    assert ta_payload["reasoning_effort"] == "minimal"
    assert "top_p" not in ta_payload
    assert ta_res.model == "google/gemini-3.8-flash"
    assert ta_res.script == tamil_line
    assert ta_res.script_ui != ""
    assert not any("\u0B80" <= ch <= "\u0BFF" for ch in ta_res.script_ui)

    # 3. Empty choices / None content, broken fragments ("etc.)"), and mid-sentence length
    #    cutoffs fall back cleanly and log at WARNING level
    for bad_choice in (
        {"choices": []},
        {"choices": [{"finish_reason": "stop", "message": {"content": "etc.)"}}]},
        {
            "choices": [
                {
                    "finish_reason": "length",
                    "message": {"content": "Three snoozes on the front door"},
                }
            ]
        },
    ):
        caplog.clear()
        next_response["json"] = bad_choice
        fb_res = asyncio.run(
            writer.generate_roast(
                RoastRequest(
                    task="Bring parcel inside from front door",
                    snooze_count=3,
                    tone_mode="roast",
                    roast_level=2,
                    voice_pack="deadpan_en",
                    language_code="en-IN",
                )
            )
        )
        assert fb_res.script.strip() != ""
        assert fb_res.script != "etc.)"
        assert fb_res.script != "Three snoozes on the front door"
        assert fb_res.lint.valid is True
        assert any(
            rec.levelno == logging.WARNING
            and "vercel_roast" in rec.message
            and "fallback_used=True" in rec.message
            for rec in caplog.records
        )

    # 4. Safe 400 retry on google/* when gateway rejects reasoning_effort: retries once without it
    retry_attempts: list[dict[str, Any]] = []

    def retry_handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        retry_attempts.append(body)
        if "reasoning_effort" in body:
            return httpx.Response(
                status_code=400,
                json={
                    "error": {
                        "code": "invalid_request_error",
                        "message": "Unsupported parameter: reasoning_effort",
                    }
                },
            )
        return httpx.Response(
            status_code=200,
            json={
                "choices": [
                    {
                        "finish_reason": "stop",
                        "message": {"content": tamil_line},
                    }
                ],
                "usage": {"prompt_tokens": 90, "completion_tokens": 55, "total_tokens": 145},
            },
        )

    retry_writer = WriterService(
        settings,
        client=fake_sarvam,
        http_client_factory=lambda: httpx.AsyncClient(
            transport=httpx.MockTransport(retry_handler)
        ),
    )
    retry_res = asyncio.run(
        retry_writer.generate_roast(
            RoastRequest(
                task="Bring parcel inside from front door",
                snooze_count=3,
                tone_mode="roast",
                roast_level=2,
                voice_pack="tanglish_banter",
                language_code="ta-IN",
                native_script=True,
            )
        )
    )
    assert len(retry_attempts) == 2
    assert retry_attempts[0]["reasoning_effort"] == "minimal"
    assert "reasoning_effort" not in retry_attempts[1]
    assert retry_res.script == tamil_line

    # 5. OpenAI/Vercel-style 429 error body + Retry-After surfaces cleanly via API route
    next_response["status"] = 429
    next_response["headers"] = {"Retry-After": "12"}
    next_response["json"] = {
        "error": {
            "code": "rate_limit_exceeded",
            "message": "Gateway quota exceeded for anthropic/claude-sonnet-5.",
        }
    }
    app = create_app(settings, enable_scheduler=False)
    app.dependency_overrides[get_writer_service] = lambda: writer
    client = TestClient(app)
    r_err = client.post(
        "/api/roast",
        json={
            "task": "Bring parcel inside from front door",
            "snooze_count": 3,
            "tone_mode": "roast",
            "roast_level": 2,
        },
    )
    assert r_err.status_code == 429
    assert r_err.headers.get("retry-after") == "12"
    err_body = r_err.json()["error"]
    assert err_body["code"] == "rate_limit_exceeded"
    assert "Gateway quota exceeded" in err_body["message"]


def test_roast_fallback_non_roast_sarvam_isolation_and_vercel_safety_invariants(
    tmp_path: Path,
) -> None:
    from app.schemas import ParseReminderRequest, RoastRequest, StepRequest
    from app.services.prism import PrismService

    # 1. When ai_gateway_api_key is unset, generate_roast falls back to Sarvam _complete()
    settings_no_gw = make_test_settings(tmp_path)
    assert settings_no_gw.roast_writer_configured is False
    fake_sarvam_fallback = FakeChatSDKClient(content="Fallback Sarvam roast line.")
    writer_fallback = WriterService(settings_no_gw, client=fake_sarvam_fallback)
    fb_res = asyncio.run(
        writer_fallback.generate_roast(
            RoastRequest(
                task="Pay Wi-Fi bill",
                snooze_count=3,
                tone_mode="roast",
                roast_level=2,
            )
        )
    )
    assert fb_res.model == "sarvam-105b-conversations"
    assert len(fake_sarvam_fallback.calls) == 1

    # 2. With ai_gateway_api_key set:
    #    - generate_step, parse_reminder, classify_and_reply_nudge stay strictly on Sarvam
    #    - gentle, calm (snooze=0), and cold_resignation (snooze=4+) safety invariants hold on Vercel responses
    gateway_calls: list[dict[str, Any]] = []
    gateway_reply_text = {"value": ""}

    def handler(request: httpx.Request) -> httpx.Response:
        gateway_calls.append(json.loads(request.content.decode("utf-8")))
        return httpx.Response(
            status_code=200,
            json={
                "choices": [{"message": {"content": gateway_reply_text["value"]}}],
                "usage": {"prompt_tokens": 40, "completion_tokens": 12, "total_tokens": 52},
            },
        )

    settings_gw = Settings(
        sarvam_api_key="test-sarvam-key",
        ai_gateway_api_key="vg_live_key",
        ai_gateway_base_url="https://ai-gateway.vercel.sh/v1",
        roast_writer_model="anthropic/claude-sonnet-5",
        audio_cache_dir=tmp_path / "audio_cache",
        sqlite_db_path=tmp_path / "iso.db",
        frontend_dist_dir=tmp_path / "nonexistent_dist",
    )

    fake_sarvam = FakeChatSDKClient(
        content=json.dumps(
            {
                "understood": True,
                "title": "Pay Wi-Fi bill",
                "due_at": "2026-12-29T20:00:00+11:00",
                "group_name": "People & Admin",
                "important": True,
                "roast_level": "medium",
                "smallest_step": "Open banking app.",
                "spoken_script": "Just open the banking app for sixty seconds.",
                "estimated_seconds": 60,
                "action": "done",
                "new_due_iso": None,
                "excuse_logged": None,
                "closer_text": "Done and dusted.",
            }
        )
    )
    writer = WriterService(
        settings_gw,
        client=fake_sarvam,
        http_client_factory=lambda: httpx.AsyncClient(
            transport=httpx.MockTransport(handler)
        ),
    )

    # Non-roast methods MUST NOT call Vercel AI Gateway
    step_res = asyncio.run(writer.generate_step(StepRequest(task="Pay Wi-Fi bill")))
    parse_res = asyncio.run(
        writer.parse_reminder(
            ParseReminderRequest(
                text="Remind me to pay Wi-Fi bill tonight at 8pm",
                reference_iso="2026-12-29T16:00:00+11:00",
            )
        )
    )
    store = SQLiteStore(settings_gw.sqlite_db_path)
    task = store.create_task(TaskCreate(title="Pay Wi-Fi bill", group_name="People & Admin"))
    fake_prism = PrismService(
        settings_gw,
        client=FakePrismSDKClient(
            response=SimpleNamespace(
                answers={
                    "distress_floor": SimpleNamespace(noul=0.05),
                    "excuse_bucket": SimpleNamespace(
                        choice="later",
                        confidence=0.9,
                        probabilities={"not_okay": 0.02, "busy": 0.08, "too_much": 0.05, "later": 0.85},
                    ),
                    "roast_readiness": SimpleNamespace(
                        score=6.0,
                        confidence=0.8,
                        legend={},
                        probabilities={},
                    ),
                },
                usage=SimpleNamespace(input_tokens=30, output_tokens=0),
            )
        ),
    )
    nudge_res = asyncio.run(
        writer.classify_and_reply_nudge(
            task=task,
            transcript="Already paid it",
            voice_pack="deadpan_en",
            native_script=True,
            reference_iso="2026-12-29T16:00:00+11:00",
            prism_service=fake_prism,
        )
    )
    assert step_res.smallest_step == "Open banking app."
    assert parse_res.title == "Pay Wi-Fi bill"
    assert nudge_res.action == "done"
    assert len(gateway_calls) == 0
    assert len(fake_sarvam.calls) == 3

    # Gentle mode on Vercel response strips all tags and omits snooze/excuses
    gateway_reply_text["value"] = "<angry>Leave it tonight! [SIGH]</angry> Rest up... ... tomorrow works."
    gentle_res = asyncio.run(
        writer.generate_roast(
            RoastRequest(
                task="Pay Wi-Fi bill",
                snooze_count=4,
                tone_mode="roast",
                roast_level=0,
                excuse="Feeling completely drained",
            )
        )
    )
    assert gentle_res.tone_mode == "gentle"
    assert "<" not in gentle_res.script and "[" not in gentle_res.script
    assert "... ..." not in gentle_res.script

    # Calm mode (snooze_count=0) on Vercel response strips all tags
    gateway_reply_text["value"] = "<confused>Pay Wi-Fi bill is due now [LAUGH] ... ... quick nudge."
    calm_res = asyncio.run(
        writer.generate_roast(
            RoastRequest(
                task="Pay Wi-Fi bill",
                snooze_count=0,
                tone_mode="calm",
                roast_level=1,
            )
        )
    )
    assert calm_res.tone_mode == "calm"
    assert "<" not in calm_res.script and "[" not in calm_res.script
    assert "... ..." not in calm_res.script

    # Cold resignation (snooze_count=4) on Vercel strips <angry>/<shout>/[LAUGH] while keeping <sad>/[SIGH]
    gateway_reply_text["value"] = (
        "<angry>Four times!</angry> <shout>Hey</shout> <sad>Fine... ... [SIGH]</sad> [LAUGH] Keep it on the list."
    )
    cold_res = asyncio.run(
        writer.generate_roast(
            RoastRequest(
                task="Pay Wi-Fi bill",
                snooze_count=4,
                tone_mode="roast",
                roast_level=2,
            )
        )
    )
    assert "<angry>" not in cold_res.script and "</angry>" not in cold_res.script
    assert "<shout>" not in cold_res.script and "</shout>" not in cold_res.script
    assert "[LAUGH]" not in cold_res.script
    assert "<sad>" in cold_res.script and "[SIGH]" in cold_res.script
    assert "... ..." not in cold_res.script
    assert len(gateway_calls) == 3


# ---------------------------------------------------------------------------
# 13. Hybrid Flatmate Greeting Deck + Spoken Carousel Briefing (/api/briefing)
# ---------------------------------------------------------------------------


def test_briefing_routes_via_vercel_gateway_tanglish_override_and_sanitization(
    tmp_path: Path,
) -> None:
    captured_requests: list[tuple[str, dict[str, str], dict[str, Any]]] = []
    next_response: dict[str, Any] = {
        "status": 200,
        "json": {
            "choices": [
                {
                    "finish_reason": "stop",
                    "message": {
                        "role": "assistant",
                        "content": json.dumps(
                            {
                                "greetings": [
                                    {"lead": "Evening.", "tail": "Porch parcel?"},
                                    {"lead": "Two done.", "tail": "Don't stop... ... now."},
                                    {
                                        "lead": "This greeting pair is way too long",
                                        "tail": "to ever fit on a 390px iPhone screen",
                                    },
                                    {"lead": "Water 3/8.", "tail": "Dry spell."},
                                    {"lead": "Landlord", "tail": "still waiting."},
                                ],
                                "spoken_briefing": (
                                    "<confused>Evening, porch parcel? [SIGH] ... ... "
                                    "Your package is still camping by the front door and your landlord "
                                    "is waiting on that lease reply."
                                ),
                            }
                        ),
                    },
                }
            ],
            "usage": {"prompt_tokens": 180, "completion_tokens": 95, "total_tokens": 275},
        },
    }

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        captured_requests.append((str(request.url), dict(request.headers), body))
        return httpx.Response(status_code=next_response["status"], json=next_response["json"])

    settings_gw = Settings(
        sarvam_api_key="test-sarvam-key",
        ai_gateway_api_key="vg_briefing_key",
        ai_gateway_base_url="https://ai-gateway.vercel.sh/v1",
        roast_writer_model="anthropic/claude-sonnet-5",
        roast_writer_tanglish_model="google/gemini-3.8-flash",
        audio_cache_dir=tmp_path / "audio_cache",
        sqlite_db_path=tmp_path / "briefing.db",
        frontend_dist_dir=tmp_path / "nonexistent_dist",
    )
    fake_sarvam = FakeChatSDKClient(content="Should not be called when gateway key set")
    writer = WriterService(
        settings_gw,
        client=fake_sarvam,
        http_client_factory=lambda: httpx.AsyncClient(
            transport=httpx.MockTransport(handler)
        ),
    )

    app = create_app(settings_gw, enable_scheduler=False)
    app.dependency_overrides[get_writer_service] = lambda: writer
    client = TestClient(app)

    # 1. English briefing via Vercel AI Gateway: max_tokens=1400, no top_p, no reasoning_effort,
    #    drops >32-char Latin pair, collapses "... ...", caps to <= 1 Bulbul tag, lints <= 320 chars
    r_en = client.post(
        "/api/briefing",
        json={
            "voice_pack": "deadpan_en",
            "language_code": "en-IN",
            "native_script": True,
            "local_hour": 19,
            "done_today": 2,
            "snoozes_today": 7,
            "top_excuse": "stuck in traffic",
            "gentle_mode": False,
            "habits": [{"name": "Water", "done": 3, "target": 8}],
            "carousel_tasks": [
                {
                    "id": "t1",
                    "title": "Bring parcel inside from front door",
                    "snooze_count": 4,
                    "minutes_overdue": 35,
                    "group_name": "Chores",
                    "gentle_mode": False,
                },
                {
                    "id": "t2",
                    "title": "Reply to landlord about lease",
                    "snooze_count": 3,
                    "minutes_overdue": 120,
                    "group_name": "People & Admin",
                    "gentle_mode": False,
                },
            ],
        },
    )
    assert r_en.status_code == 200
    d_en = r_en.json()
    assert len(fake_sarvam.calls) == 0
    assert len(captured_requests) == 1
    url, headers, payload = captured_requests[0]
    assert url == "https://ai-gateway.vercel.sh/v1/chat/completions"
    assert headers["authorization"] == "Bearer vg_briefing_key"
    assert payload["model"] == "anthropic/claude-sonnet-5"
    assert payload["max_tokens"] == 1400
    assert "temperature" in payload
    assert "top_p" not in payload
    assert "reasoning_effort" not in payload
    assert d_en["model"] == "anthropic/claude-sonnet-5"
    assert 3 <= len(d_en["greetings"]) <= 5
    for pair in d_en["greetings"]:
        combined = pair["lead"] + pair["tail"]
        assert len(combined) <= 32
        assert "... ..." not in combined
        assert "<" not in combined and "[" not in combined
    assert "... ..." not in d_en["spoken_briefing"]
    assert len(d_en["spoken_briefing"]) <= 320
    assert d_en["lint"]["valid"] is True
    # Capped to at most 1 Bulbul tag total (<confused> kept, extra [SIGH] stripped)
    total_tags = len(d_en["lint"]["emotion_tags_found"]) + len(
        d_en["lint"]["sound_tags_found"]
    )
    assert total_tags <= 1
    assert "<" not in d_en["spoken_briefing_ui"]
    assert "[" not in d_en["spoken_briefing_ui"]
    assert d_en["usage"]["total_tokens"] == 275

    # 2. Tanglish dual-track switches to google/gemini-3.8-flash, max_tokens=1600,
    #    reasoning_effort="minimal", native Tamil spoken_briefing + Romanized greetings & UI
    next_response["json"] = {
        "choices": [
            {
                "finish_reason": "stop",
                "message": {
                    "content": json.dumps(
                        {
                            "greetings": [
                                {"lead": "Vaasalla parcel", "tail": "still waiting."},
                                {"lead": "Vandhuttiyaa?", "tail": "List paaru."},
                                {"lead": "Rendu done.", "tail": "Semma pace."},
                            ],
                            "spoken_briefing": (
                                "வாசல்ல இருக்க parcel இன்னும் wait பண்ணுது. "
                                "அத உள்ள எடுத்துட்டு landlord க்கு ஒரு reply போட்டுடு பாரு."
                            ),
                            "spoken_briefing_ui": (
                                "Vaasalla irukka parcel innum wait pannudhu. "
                                "Adha ulla eduthuttu landlord ku oru reply pottudu paaru."
                            ),
                        }
                    )
                },
            }
        ],
        "usage": {"prompt_tokens": 210, "completion_tokens": 140, "total_tokens": 350},
    }
    r_ta = client.post(
        "/api/briefing",
        json={
            "voice_pack": "tanglish_banter",
            "language_code": "ta-IN",
            "native_script": True,
            "local_hour": 20,
            "done_today": 2,
            "snoozes_today": 4,
            "gentle_mode": False,
            "carousel_tasks": [
                {
                    "id": "t1",
                    "title": "Bring parcel inside from front door",
                    "snooze_count": 4,
                    "minutes_overdue": 40,
                    "group_name": "Chores",
                    "gentle_mode": False,
                }
            ],
        },
    )
    assert r_ta.status_code == 200
    d_ta = r_ta.json()
    ta_payload = captured_requests[1][2]
    assert ta_payload["model"] == "google/gemini-3.8-flash"
    assert ta_payload["max_tokens"] == 1600
    assert ta_payload["reasoning_effort"] == "minimal"
    assert "top_p" not in ta_payload
    assert d_ta["model"] == "google/gemini-3.8-flash"
    assert d_ta["greetings"][0]["lead"] == "Vaasalla parcel"
    assert any("\u0B80" <= ch <= "\u0BFF" for ch in d_ta["spoken_briefing"])
    assert not any("\u0B80" <= ch <= "\u0BFF" for ch in d_ta["spoken_briefing_ui"])
    for g in d_ta["greetings"]:
        assert not any("\u0B80" <= ch <= "\u0BFF" for ch in (g["lead"] + g["tail"]))

    # 2b. Hinglish native_script=True allows Devanagari pairs up to 44 code points (> 32)
    hi_lead = "दरवाज़े पे parcel"  # 17 code points
    hi_tail = "अभी तक इंतज़ार में है."  # 23 code points -> 41 with space (<= 44, > 32)
    assert 32 < len(hi_lead) + 1 + len(hi_tail) <= 44
    next_response["json"] = {
        "choices": [
            {
                "finish_reason": "stop",
                "message": {
                    "content": json.dumps(
                        {
                            "greetings": [
                                {"lead": hi_lead, "tail": hi_tail},
                                {"lead": "आ गए?", "tail": "बढ़िया."},
                                {"lead": "दो done.", "tail": "बढ़िया pace."},
                            ],
                            "spoken_briefing": "दरवाज़े पे parcel अभी तक इंतज़ार में है, बस अंदर ले आओ।",
                        }
                    )
                },
            }
        ],
        "usage": {"prompt_tokens": 160, "completion_tokens": 90, "total_tokens": 250},
    }
    r_hi = client.post(
        "/api/briefing",
        json={
            "voice_pack": "hinglish_drama",
            "language_code": "hi-IN",
            "native_script": True,
            "local_hour": 20,
            "done_today": 2,
            "snoozes_today": 3,
            "gentle_mode": False,
            "carousel_tasks": [
                {
                    "id": "t1",
                    "title": "Bring parcel inside from front door",
                    "snooze_count": 3,
                    "minutes_overdue": 30,
                    "group_name": "Chores",
                    "gentle_mode": False,
                }
            ],
        },
    )
    assert r_hi.status_code == 200
    assert r_hi.json()["greetings"][0]["lead"] == hi_lead

    # 3. All carousel tasks with snooze_count == 0 -> strictly 0 tags in spoken_briefing
    next_response["json"] = {
        "choices": [
            {
                "finish_reason": "stop",
                "message": {
                    "content": json.dumps(
                        {
                            "greetings": [
                                {"lead": "Right on time.", "tail": "Easy win."},
                                {"lead": "Fresh list.", "tail": "No drama."},
                                {"lead": "Water 4/8.", "tail": "Good start."},
                            ],
                            "spoken_briefing": "<angry>Right on time! [SIGH]</angry> Vitamin D is up now, quick nudge.",
                        }
                    )
                },
            }
        ],
        "usage": {"prompt_tokens": 120, "completion_tokens": 60, "total_tokens": 180},
    }
    r_zero = client.post(
        "/api/briefing",
        json={
            "voice_pack": "deadpan_en",
            "language_code": "en-IN",
            "native_script": True,
            "local_hour": 10,
            "done_today": 1,
            "snoozes_today": 0,
            "gentle_mode": False,
            "carousel_tasks": [
                {
                    "id": "t_zero",
                    "title": "Take vitamin D",
                    "snooze_count": 0,
                    "minutes_overdue": 0,
                    "group_name": "Personal",
                    "gentle_mode": False,
                }
            ],
        },
    )
    assert r_zero.status_code == 200
    d_zero = r_zero.json()
    assert "<" not in d_zero["spoken_briefing"]
    assert "[" not in d_zero["spoken_briefing"]
    assert d_zero["lint"]["valid"] is True

    # 4. Malformed / truncated JSON falls back cleanly to valid 3-5 pairs + spoken briefing
    next_response["json"] = {
        "choices": [
            {
                "finish_reason": "length",
                "message": {"content": '{"greetings": [{"lead": "Evening.'},
            }
        ],
        "usage": {"prompt_tokens": 100, "completion_tokens": 20, "total_tokens": 120},
    }
    r_bad = client.post(
        "/api/briefing",
        json={
            "voice_pack": "deadpan_en",
            "language_code": "en-IN",
            "native_script": True,
            "local_hour": 21,
            "done_today": 0,
            "snoozes_today": 3,
            "gentle_mode": False,
            "carousel_tasks": [
                {
                    "id": "t1",
                    "title": "Pay Wi-Fi bill",
                    "snooze_count": 3,
                    "minutes_overdue": 60,
                    "group_name": "Assignments",
                    "gentle_mode": False,
                }
            ],
        },
    )
    assert r_bad.status_code == 200
    d_bad = r_bad.json()
    assert 3 <= len(d_bad["greetings"]) <= 5
    assert d_bad["spoken_briefing"].strip() != ""
    assert d_bad["lint"]["valid"] is True

    # 5. Empty ai_gateway_api_key falls back to Sarvam _complete()
    settings_no_gw = make_test_settings(tmp_path)
    fake_sarvam_fb = FakeChatSDKClient(
        content=json.dumps(
            {
                "greetings": [
                    {"lead": "Evening.", "tail": "Same stand-off."},
                    {"lead": "One done.", "tail": "Not bad."},
                    {"lead": "Wi-Fi bill", "tail": "still waiting."},
                ],
                "spoken_briefing": "Evening, same stand-off. That Wi-Fi bill is still sitting on your list.",
            }
        )
    )
    writer_no_gw = WriterService(settings_no_gw, client=fake_sarvam_fb)
    app_no_gw = create_app(settings_no_gw, enable_scheduler=False)
    app_no_gw.dependency_overrides[get_writer_service] = lambda: writer_no_gw
    client_no_gw = TestClient(app_no_gw)
    r_fb = client_no_gw.post(
        "/api/briefing",
        json={
            "voice_pack": "deadpan_en",
            "language_code": "en-IN",
            "local_hour": 20,
            "carousel_tasks": [
                {
                    "id": "t1",
                    "title": "Pay Wi-Fi bill",
                    "snooze_count": 2,
                    "minutes_overdue": 30,
                    "group_name": "Assignments",
                    "gentle_mode": False,
                }
            ],
        },
    )
    assert r_fb.status_code == 200
    assert r_fb.json()["model"] == "sarvam-105b-conversations"
    assert len(fake_sarvam_fb.calls) == 1


def test_briefing_gentle_mode_is_tag_free_and_zero_sarcasm(tmp_path: Path) -> None:
    settings = make_test_settings(tmp_path)
    fake_chat = FakeChatSDKClient(
        content=json.dumps(
            {
                "greetings": [
                    {"lead": "<whisper>Easy pace", "tail": "today... ... [SIGH]"},
                    {"lead": "One step", "tail": "is enough."},
                    {"lead": "No rush", "tail": "at all."},
                ],
                "spoken_briefing": "<sad>Easy pace today... ... [SIGH]</sad> Leave the heavy stuff for tomorrow and take a breather.",
            }
        )
    )
    app = create_app(settings, enable_scheduler=False)
    app.dependency_overrides[get_writer_service] = lambda: WriterService(
        settings, client=fake_chat
    )
    client = TestClient(app)

    for payload in (
        {
            "voice_pack": "gentle_only",
            "language_code": "en-IN",
            "native_script": True,
            "local_hour": 22,
            "done_today": 1,
            "snoozes_today": 6,
            "gentle_mode": False,
            "carousel_tasks": [
                {
                    "id": "t1",
                    "title": "Submit thesis draft",
                    "snooze_count": 4,
                    "minutes_overdue": 90,
                    "group_name": "Assignments",
                    "gentle_mode": False,
                }
            ],
        },
        {
            "voice_pack": "deadpan_en",
            "language_code": "en-IN",
            "native_script": True,
            "local_hour": 22,
            "done_today": 0,
            "snoozes_today": 5,
            "gentle_mode": True,
            "carousel_tasks": [
                {
                    "id": "t1",
                    "title": "Submit thesis draft",
                    "snooze_count": 4,
                    "minutes_overdue": 90,
                    "group_name": "Assignments",
                    "gentle_mode": True,
                }
            ],
        },
    ):
        resp = client.post("/api/briefing", json=payload)
        assert resp.status_code == 200
        data = resp.json()
        assert 3 <= len(data["greetings"]) <= 5
        for g in data["greetings"]:
            combined = g["lead"] + g["tail"]
            assert "<" not in combined and "[" not in combined
            assert "... ..." not in combined
            assert "snooze" not in combined.lower()
        assert "<" not in data["spoken_briefing"]
        assert "[" not in data["spoken_briefing"]
        assert "... ..." not in data["spoken_briefing"]
        assert "snooze" not in data["spoken_briefing"].lower()
        assert data["spoken_briefing"] == data["spoken_briefing_ui"]
        assert data["lint"]["valid"] is True


def test_briefing_empty_carousel_all_clear_and_gentle(tmp_path: Path) -> None:
    settings = make_test_settings(tmp_path)
    # Trigger local fallback via empty JSON to verify deterministic empty-carousel behavior
    fake_chat = FakeChatSDKClient(content="{}")
    app = create_app(settings, enable_scheduler=False)
    app.dependency_overrides[get_writer_service] = lambda: WriterService(
        settings, client=fake_chat
    )
    client = TestClient(app)

    # 1. Normal mode empty carousel -> sarcastic disbelief briefing
    r_clear = client.post(
        "/api/briefing",
        json={
            "voice_pack": "deadpan_en",
            "language_code": "en-IN",
            "native_script": True,
            "local_hour": 18,
            "done_today": 3,
            "snoozes_today": 0,
            "gentle_mode": False,
            "carousel_tasks": [],
        },
    )
    assert r_clear.status_code == 200
    d_clear = r_clear.json()
    assert 3 <= len(d_clear["greetings"]) <= 5
    first_combined = d_clear["greetings"][0]["lead"] + d_clear["greetings"][0]["tail"]
    assert d_clear["spoken_briefing"].startswith(first_combined)
    assert "suspicious" in d_clear["spoken_briefing"].lower()
    assert d_clear["lint"]["valid"] is True

    # 2. Gentle mode empty carousel -> calm, warm, strictly tag-free line
    r_gentle = client.post(
        "/api/briefing",
        json={
            "voice_pack": "gentle_only",
            "language_code": "en-IN",
            "native_script": True,
            "local_hour": 23,
            "done_today": 0,
            "snoozes_today": 0,
            "gentle_mode": True,
            "carousel_tasks": [],
        },
    )
    assert r_gentle.status_code == 200
    d_gentle = r_gentle.json()
    assert 3 <= len(d_gentle["greetings"]) <= 5
    assert "<" not in d_gentle["spoken_briefing"]
    assert "[" not in d_gentle["spoken_briefing"]
    assert "snooze" not in d_gentle["spoken_briefing"].lower()
    assert "suspicious" not in d_gentle["spoken_briefing"].lower()
    assert d_gentle["lint"]["valid"] is True


# ---------------------------------------------------------------------------
# 14. Dual-Track Tanglish Architecture (Native Tamil TTS + Romanized Visual UI)
# ---------------------------------------------------------------------------


def test_tanglish_dual_track_roast_briefing_nudge_step_and_push(
    tmp_path: Path,
) -> None:
    import re

    from app.services.push_scheduler import build_push_copy

    tamil_re = re.compile(r"[\u0B80-\u0BFF]")
    settings = make_test_settings(tmp_path)

    # 1. /api/roast Tanglish: dual JSON works regardless of native_script=True/False;
    #    leaked Tamil in script_ui triggers deterministic No-Tamil-in-UI fallback!
    for native_flag in (True, False):
        fake_roast = FakeChatSDKClient(
            content=json.dumps(
                {
                    "script": "<confused>Front door ல இருக்க parcel... ... இன்னும் wait பண்ணுது பாரு.",
                    "script_ui": "Front door la irukka parcel... ... innum wait pannudhu paaru.",
                }
            )
        )
        def _override_roast(c: FakeChatSDKClient = fake_roast) -> Callable[[], WriterService]:
            return lambda: WriterService(settings, client=c)

        app = create_app(settings, enable_scheduler=False)
        app.dependency_overrides[get_writer_service] = _override_roast()
        client = TestClient(app)
        resp = client.post(
            "/api/roast",
            json={
                "task": "Bring parcel inside from front door",
                "snooze_count": 3,
                "tone_mode": "roast",
                "roast_level": 2,
                "voice_pack": "tanglish_banter",
                "language_code": "ta-IN",
                "native_script": native_flag,
            },
        )
        assert resp.status_code == 200
        d = resp.json()
        assert tamil_re.search(d["script"])
        assert "... ..." not in d["script"]
        assert d["script_ui"] == "Front door la irukka parcel... innum wait pannudhu paaru."
        assert not tamil_re.search(d["script_ui"])
        assert "<" not in d["script_ui"] and "[" not in d["script_ui"]

    # Leaked Tamil in script_ui is deterministically blocked and replaced with Romanized fallback
    fake_leaked_roast = FakeChatSDKClient(
        content=json.dumps(
            {
                "script": "பரவாயில்ல, இன்னைக்கு இத விடு. நிம்மதியா rest எடு.",
                "script_ui": "பரவாயில்ல, தமிழ் leaked into UI!",
            }
        )
    )
    app_leak = create_app(settings, enable_scheduler=False)
    app_leak.dependency_overrides[get_writer_service] = lambda: WriterService(
        settings, client=fake_leaked_roast
    )
    r_leak = TestClient(app_leak).post(
        "/api/roast",
        json={
            "task": "Pay Wi-Fi bill",
            "snooze_count": 3,
            "tone_mode": "gentle",
            "roast_level": 0,
            "voice_pack": "tanglish_banter",
            "language_code": "ta-IN",
            "native_script": True,
        },
    )
    assert r_leak.status_code == 200
    d_leak = r_leak.json()
    assert tamil_re.search(d_leak["script"])
    assert "<" not in d_leak["script"] and "[" not in d_leak["script"]
    assert not tamil_re.search(d_leak["script_ui"])
    assert "snooze" not in d_leak["script_ui"].lower()

    # 2. /api/briefing Tanglish (including leaked Tamil in greetings + spoken_briefing_ui + GENTLE):
    fake_leaked_brief = FakeChatSDKClient(
        content=json.dumps(
            {
                "greetings": [
                    {"lead": "தமிழ் leak", "tail": "கூடாது"},
                    {"lead": "இன்னும்", "tail": "தமிழ்"},
                ],
                "spoken_briefing": "<angry>மெதுவா பாத்துக்கலாம் [SIGH]</angry> இன்னைக்கு எந்த அவசரமும் இல்ல.",
                "spoken_briefing_ui": "மெதுவா தமிழ் leaked here too",
            }
        )
    )
    app_brief = create_app(settings, enable_scheduler=False)
    app_brief.dependency_overrides[get_writer_service] = lambda: WriterService(
        settings, client=fake_leaked_brief
    )
    r_brief = TestClient(app_brief).post(
        "/api/briefing",
        json={
            "voice_pack": "tanglish_banter",
            "language_code": "ta-IN",
            "native_script": False,
            "local_hour": 21,
            "done_today": 1,
            "snoozes_today": 4,
            "gentle_mode": True,
            "carousel_tasks": [
                {
                    "id": "t1",
                    "title": "Bring parcel inside",
                    "snooze_count": 4,
                    "minutes_overdue": 20,
                    "group_name": "Chores",
                    "gentle_mode": True,
                }
            ],
        },
    )
    assert r_brief.status_code == 200
    d_brief = r_brief.json()
    assert tamil_re.search(d_brief["spoken_briefing"])
    assert "<" not in d_brief["spoken_briefing"] and "[" not in d_brief["spoken_briefing"]
    assert not tamil_re.search(d_brief["spoken_briefing_ui"])
    assert 3 <= len(d_brief["greetings"]) <= 5
    for g in d_brief["greetings"]:
        assert not tamil_re.search(g["lead"] + g["tail"])

    # 2b. Opening-line Romanized Tanglish guard on /api/briefing:
    #     If LLM copies Romanized greetings[0] verbatim at the start of spoken_briefing
    #     (or writes all-Latin spoken_briefing), backend MUST reject it and emit native Tamil
    #     from the very opening line for Bulbul while keeping Romanized Tanglish in greetings & UI.
    for bad_spoken in (
        "Vandhuttiyaa? List paaru. Front door ல இருக்க parcel இன்னும் wait பண்ணுது.",
        "Vandhuttiyaa? List paaru. Front door la irukka parcel innum wait pannudhu.",
    ):
        fake_roman_opening = FakeChatSDKClient(
            content=json.dumps(
                {
                    "greetings": [
                        {"lead": "Vandhuttiyaa?", "tail": "List paaru."},
                        {"lead": "Parcel ah?", "tail": "Still outside."},
                        {"lead": "Landlord", "tail": "still waiting."},
                    ],
                    "spoken_briefing": bad_spoken,
                    "spoken_briefing_ui": "Vandhuttiyaa? List paaru. Front door la irukka parcel innum wait pannudhu.",
                }
            )
        )
        def _override_roman(c: FakeChatSDKClient = fake_roman_opening) -> Callable[[], WriterService]:
            return lambda: WriterService(settings, client=c)

        app_roman = create_app(settings, enable_scheduler=False)
        app_roman.dependency_overrides[get_writer_service] = _override_roman()
        r_roman = TestClient(app_roman).post(
            "/api/briefing",
            json={
                "voice_pack": "tanglish_banter",
                "language_code": "ta-IN",
                "native_script": True,
                "local_hour": 19,
                "done_today": 1,
                "snoozes_today": 4,
                "gentle_mode": False,
                "carousel_tasks": [
                    {
                        "id": "t1",
                        "title": "Bring parcel inside from front door",
                        "snooze_count": 4,
                        "minutes_overdue": 35,
                        "group_name": "Chores",
                        "gentle_mode": False,
                    }
                ],
            },
        )
        assert r_roman.status_code == 200
        d_roman = r_roman.json()
        # Opening 45 chars of spoken_briefing MUST be native Tamil for Bulbul (never Romanized Tanglish)
        assert tamil_re.search(d_roman["spoken_briefing"][:45])
        assert not d_roman["spoken_briefing"].lower().startswith("vandhuttiyaa")
        # Visual greetings & spoken_briefing_ui stay 100% Romanized Tanglish
        assert not tamil_re.search(d_roman["spoken_briefing_ui"])
        for g in d_roman["greetings"]:
            assert not tamil_re.search(g["lead"] + g["tail"])
        # Confirm prompt itself instructs native Tamil opening (NOT verbatim Latin greetings[0])
        sys_prompt = fake_roman_opening.calls[0]["messages"][0]["content"]
        assert "NATIVE TAMIL SCRIPT equivalent of `greetings[0]`" in sys_prompt

    # 3. /api/nudge-reply Tanglish: normal reschedule + Prism-triggered GENTLE closer
    store = SQLiteStore(tmp_path / "dual_nudge.db")
    t_nudge = store.create_task(
        TaskCreate(title="Return charger to Karthik", group_name="People & Admin", snooze_count=2)
    )
    fake_low_prism = FakePrismSDKClient(
        response=make_prism_response(
            distress_noul=0.05,
            choice="busy",
            confidence=0.9,
            probs={"not_okay": 0.02, "busy": 0.85, "too_much": 0.08, "later": 0.05},
            readiness_score=1.5,
        )
    )
    fake_nudge_chat = FakeChatSDKClient(
        content=json.dumps(
            {
                "action": "reschedule",
                "new_due_iso": "2026-12-29T20:15:00+11:00",
                "excuse_logged": "In a meeting",
                "closer_text": "சரி, 8:15 PM க்கு மறுபடி ping பண்றேன்.",
                "closer_ui": "Seri, 8:15 PM ku marubadi ping panren.",
            }
        )
    )
    app_nudge = create_app(settings, enable_scheduler=False)
    app_nudge.dependency_overrides[get_store] = lambda: store
    app_nudge.dependency_overrides[get_prism_service] = lambda: PrismService(
        settings, client=fake_low_prism
    )
    app_nudge.dependency_overrides[get_writer_service] = lambda: WriterService(
        settings, client=fake_nudge_chat
    )
    r_nudge = TestClient(app_nudge).post(
        "/api/nudge-reply",
        json={
            "task_id": t_nudge.id,
            "transcript": "8:15 ku panren, meeting la irukken",
            "voice_pack": "tanglish_banter",
            "native_script": False,
            "reference_iso": "2026-12-29T19:45:00+11:00",
        },
    )
    assert r_nudge.status_code == 200
    d_nudge = r_nudge.json()
    assert tamil_re.search(d_nudge["closer_text"])
    assert d_nudge["closer_ui"] == "Seri, 8:15 PM ku marubadi ping panren."
    assert not tamil_re.search(d_nudge["closer_ui"])

    # Prism-triggered GENTLE closer in Tanglish returns native Tamil closer_text & Romanized closer_ui
    fake_high_prism = FakePrismSDKClient(
        response=make_prism_response(
            distress_noul=0.88,
            choice="not_okay",
            confidence=0.92,
            probs={"not_okay": 0.90, "busy": 0.03, "too_much": 0.05, "later": 0.02},
            readiness_score=0.2,
        )
    )
    fake_gentle_chat = FakeChatSDKClient(
        content=json.dumps(
            {
                "closer_text": "<sad>பரவாயில்ல, இன்னைக்கு விடு. நிம்மதியா rest எடு.</sad>",
                "closer_ui": "Parava illa, innaiku vidu. Nimmadhiyaa rest edu.",
            }
        )
    )
    app_nudge.dependency_overrides[get_prism_service] = lambda: PrismService(
        settings, client=fake_high_prism
    )
    app_nudge.dependency_overrides[get_writer_service] = lambda: WriterService(
        settings, client=fake_gentle_chat
    )
    r_gentle_nudge = TestClient(app_nudge).post(
        "/api/nudge-reply",
        json={
            "task_id": t_nudge.id,
            "transcript": "Romba drained ah irukken, not okay today",
            "voice_pack": "tanglish_banter",
            "native_script": False,
            "reference_iso": "2026-12-29T19:45:00+11:00",
        },
    )
    assert r_gentle_nudge.status_code == 200
    d_gn = r_gentle_nudge.json()
    assert d_gn["action"] == "gentle"
    assert d_gn["show_helpline"] is True
    assert tamil_re.search(d_gn["closer_text"])
    assert "<" not in d_gn["closer_text"] and "[" not in d_gn["closer_text"]
    assert d_gn["closer_ui"] == "Parava illa, innaiku vidu. Nimmadhiyaa rest edu."
    assert not tamil_re.search(d_gn["closer_ui"])

    # 4. /api/step Tanglish: native Tamil spoken_script + Romanized smallest_step (blocks leaked Tamil)
    fake_step_chat = FakeChatSDKClient(
        content=json.dumps(
            {
                "smallest_step": "முதல்ல charger எடுங்க",
                "spoken_script": "முதல்ல அந்த charger மட்டும் எடுத்து bag ல வச்சிடு.",
                "estimated_seconds": 45,
            }
        )
    )
    app_step = create_app(settings, enable_scheduler=False)
    app_step.dependency_overrides[get_writer_service] = lambda: WriterService(
        settings, client=fake_step_chat
    )
    r_step = TestClient(app_step).post(
        "/api/step",
        json={
            "task": "Return charger to Karthik",
            "voice_pack": "tanglish_banter",
            "language_code": "ta-IN",
            "native_script": True,
        },
    )
    assert r_step.status_code == 200
    d_step = r_step.json()
    assert tamil_re.search(d_step["spoken_script"])
    assert not tamil_re.search(d_step["smallest_step"])

    # 5. Web Push notifications (push_scheduler.py): zero Tamil Unicode across all Tanglish states
    for snoozes, pushes, gentle_flag in (
        (0, 0, False),
        (1, 0, False),
        (2, 2, False),
        (4, 1, False),
        (3, 0, True),
    ):
        sample_task = t_nudge.model_copy(
            update={
                "snooze_count": snoozes,
                "push_count": pushes,
                "gentle_mode": gentle_flag,
            }
        )
        p_title, p_body = build_push_copy(sample_task, voice_pack="tanglish_banter")
        assert not tamil_re.search(p_title)
        assert not tamil_re.search(p_body)

    # 6. Non-Tanglish packs (deadpan_en & hinglish_drama) stay single-track unchanged
    fake_hi = FakeChatSDKClient(
        content="<confused>कार्तिक का charger वापस देना है। [SIGH]"
    )
    app_hi = create_app(settings, enable_scheduler=False)
    app_hi.dependency_overrides[get_writer_service] = lambda: WriterService(
        settings, client=fake_hi
    )
    r_hi_roast = TestClient(app_hi).post(
        "/api/roast",
        json={
            "task": "Return charger to Karthik",
            "snooze_count": 2,
            "tone_mode": "tease",
            "roast_level": 1,
            "voice_pack": "hinglish_drama",
            "language_code": "hi-IN",
            "native_script": True,
        },
    )
    assert r_hi_roast.status_code == 200
    d_hi_roast = r_hi_roast.json()
    assert "<confused>" in d_hi_roast["script"]
    assert d_hi_roast["script_ui"] == "कार्तिक का charger वापस देना है।"


def test_writer_source_and_fallback_observability_logs(
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Verify source (vercel | sarvam | fallback), fallback_reason, and [writer] logs
    across generate_roast, generate_briefing, classify_and_reply_nudge, _generate_gentle_closer,
    and generate_step.
    """
    import logging

    from app.schemas import BriefingRequest, RoastRequest, StepRequest

    caplog.set_level(logging.INFO, logger="app.services.writer")

    # 1. Vercel success on generate_roast + generate_briefing
    next_payload: dict[str, Any] = {
        "content": "Three snoozes on the Wi-Fi bill... router is sweating.",
        "finish_reason": "stop",
    }

    def gw_handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            status_code=200,
            json={
                "choices": [
                    {
                        "finish_reason": next_payload["finish_reason"],
                        "message": {"role": "assistant", "content": next_payload["content"]},
                    }
                ],
                "usage": {"prompt_tokens": 50, "completion_tokens": 12, "total_tokens": 62},
            },
        )

    gw_settings = Settings(
        sarvam_api_key="test-sarvam-key",
        ai_gateway_api_key="vg_test_key",
        ai_gateway_base_url="https://ai-gateway.vercel.sh/v1",
        roast_writer_model="anthropic/claude-sonnet-5",
        roast_writer_tanglish_model="google/gemini-3.8-flash",
        audio_cache_dir=tmp_path / "audio_cache",
        sqlite_db_path=tmp_path / "obs.db",
        frontend_dist_dir=tmp_path / "nonexistent_dist",
    )
    gw_writer = WriterService(
        gw_settings,
        client=FakeChatSDKClient(content="unused"),
        http_client_factory=lambda: httpx.AsyncClient(
            transport=httpx.MockTransport(gw_handler)
        ),
    )

    r_ok = asyncio.run(
        gw_writer.generate_roast(
            RoastRequest(
                task="Pay Wi-Fi bill",
                snooze_count=3,
                tone_mode="roast",
                roast_level=2,
            )
        )
    )
    assert r_ok.source == "vercel"
    assert r_ok.fallback_reason is None
    assert r_ok.model == "anthropic/claude-sonnet-5"
    assert any(
        "[writer] op=roast source=vercel model=anthropic/claude-sonnet-5 reason=ok"
        in rec.message
        for rec in caplog.records
    )

    # 2. Malformed JSON on Tanglish roast -> source=fallback, fallback_reason=bad_json
    caplog.clear()
    next_payload["content"] = "not-json-at-all"
    r_bad_json = asyncio.run(
        gw_writer.generate_roast(
            RoastRequest(
                task="Pay Wi-Fi bill",
                snooze_count=3,
                tone_mode="roast",
                roast_level=2,
                voice_pack="tanglish_banter",
                language_code="ta-IN",
            )
        )
    )
    assert r_bad_json.source == "fallback"
    assert r_bad_json.fallback_reason == "bad_json"
    assert any(
        "[writer] op=roast source=fallback model=google/gemini-3.8-flash reason=bad_json"
        in rec.message
        for rec in caplog.records
    )

    # 3. Tanglish roast with Tamil Unicode leaked into script_ui -> source=fallback, fallback_reason=tamil_ui_leak
    caplog.clear()
    next_payload["content"] = json.dumps(
        {
            "script": "Wi-Fi bill இன்னும் pending ஆ? இப்போ கட்டிடு பாரு.",
            "script_ui": "Wi-Fi bill இன்னும் pending ah?",
        }
    )
    r_leak = asyncio.run(
        gw_writer.generate_roast(
            RoastRequest(
                task="Pay Wi-Fi bill",
                snooze_count=3,
                tone_mode="roast",
                roast_level=2,
                voice_pack="tanglish_banter",
                language_code="ta-IN",
            )
        )
    )
    assert r_leak.source == "fallback"
    assert r_leak.fallback_reason == "tamil_ui_leak"
    assert not any("\u0B80" <= ch <= "\u0BFF" for ch in r_leak.script_ui)
    assert any(
        "[writer] op=roast source=fallback model=google/gemini-3.8-flash reason=tamil_ui_leak"
        in rec.message
        for rec in caplog.records
    )

    # 4. Malformed JSON on briefing -> source=fallback, fallback_reason=bad_json
    caplog.clear()
    next_payload["content"] = "broken {{{ json"
    b_bad = asyncio.run(
        gw_writer.generate_briefing(
            BriefingRequest(
                voice_pack="deadpan_en",
                language_code="en-IN",
                local_hour=19,
            )
        )
    )
    assert b_bad.source == "fallback"
    assert b_bad.fallback_reason == "bad_json"
    assert any(
        "[writer] op=briefing source=fallback model=anthropic/claude-sonnet-5 reason=bad_json"
        in rec.message
        for rec in caplog.records
    )

    # 5. Missing ai_gateway_api_key -> source=sarvam, fallback_reason=no_key
    caplog.clear()
    no_key_settings = make_test_settings(tmp_path)
    sarvam_writer = WriterService(
        no_key_settings,
        client=FakeChatSDKClient(content="Sarvam fallback roast line right here."),
    )
    r_no_key = asyncio.run(
        sarvam_writer.generate_roast(
            RoastRequest(
                task="Pay Wi-Fi bill",
                snooze_count=2,
                tone_mode="tease",
                roast_level=1,
            )
        )
    )
    assert r_no_key.source == "sarvam"
    assert r_no_key.fallback_reason == "no_key"
    assert r_no_key.model == "sarvam-105b-conversations"
    assert any(
        "[writer] op=roast source=sarvam model=sarvam-105b-conversations reason=no_key"
        in rec.message
        for rec in caplog.records
    )

    # 6. generate_step with Tanglish Tamil-in-UI leak -> source=fallback, fallback_reason=tamil_ui_leak
    caplog.clear()
    step_writer = WriterService(
        no_key_settings,
        client=FakeChatSDKClient(
            content=json.dumps(
                {
                    "smallest_step": "முதல்ல bill open பண்ணு",
                    "spoken_script": "முதல்ல Wi-Fi bill app மட்டும் open பண்ணு.",
                    "estimated_seconds": 60,
                }
            )
        ),
    )
    s_leak = asyncio.run(
        step_writer.generate_step(
            StepRequest(
                task="Pay Wi-Fi bill",
                voice_pack="tanglish_banter",
                language_code="ta-IN",
            )
        )
    )
    assert s_leak.source == "fallback"
    assert s_leak.fallback_reason == "tamil_ui_leak"
    assert any(
        "[writer] op=step source=fallback model=sarvam-105b-conversations reason=tamil_ui_leak"
        in rec.message
        for rec in caplog.records
    )

    # 7. classify_and_reply_nudge gentle closer HTTP error -> source=fallback, fallback_reason=http_error
    caplog.clear()
    store = SQLiteStore(no_key_settings.sqlite_db_path)
    t_gentle = store.create_task(TaskCreate(title="Pay Wi-Fi bill", group_name="People & Admin"))
    distress_prism = PrismService(
        no_key_settings,
        client=FakePrismSDKClient(
            response=SimpleNamespace(
                answers={
                    "distress_floor": SimpleNamespace(noul=0.82),
                    "excuse_bucket": SimpleNamespace(
                        choice="not_okay",
                        confidence=0.9,
                        probabilities={"not_okay": 0.9, "busy": 0.04, "too_much": 0.03, "later": 0.03},
                    ),
                    "roast_readiness": SimpleNamespace(
                        score=1.0,
                        confidence=0.9,
                        legend={},
                        probabilities={},
                    ),
                },
                usage=SimpleNamespace(input_tokens=40, output_tokens=0),
            )
        ),
    )
    failing_writer = WriterService(
        no_key_settings,
        client=FakeChatSDKClient(error=RuntimeError("boom")),
    )
    n_res = asyncio.run(
        failing_writer.classify_and_reply_nudge(
            task=t_gentle,
            transcript="Honestly really overwhelmed tonight",
            voice_pack="deadpan_en",
            native_script=True,
            reference_iso="2026-12-29T20:00:00+11:00",
            prism_service=distress_prism,
        )
    )
    assert n_res.action == "gentle"
    assert n_res.source == "fallback"
    assert n_res.fallback_reason == "http_error"
    assert any(
        "[writer] op=gentle_closer source=fallback model=sarvam-105b-conversations reason=http_error"
        in rec.message
        for rec in caplog.records
    )


# ---------------------------------------------------------------------------
# 15. Insights Receipt Book: Task Title Snapshot, Gentle Dedupe & Zero Tamil
# ---------------------------------------------------------------------------


def test_outcome_events_task_title_migration_and_snapshotting(tmp_path: Path) -> None:
    import sqlite3

    db_path = tmp_path / "legacy_outcomes.db"
    # Seed a legacy database whose outcome_events table predates the task_title column
    conn = sqlite3.connect(str(db_path))
    conn.executescript(
        """
        CREATE TABLE tasks (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            group_name TEXT NOT NULL,
            due_at TEXT,
            important INTEGER NOT NULL DEFAULT 0,
            roast_level TEXT NOT NULL DEFAULT 'medium',
            snooze_count INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'open',
            gentle_mode INTEGER NOT NULL DEFAULT 0,
            carousel_state TEXT NOT NULL DEFAULT 'ask',
            smallest_step TEXT,
            notes TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            completed_at TEXT
        );
        CREATE TABLE outcome_events (
            id TEXT PRIMARY KEY,
            task_id TEXT NOT NULL,
            event_type TEXT NOT NULL,
            excuse_text TEXT,
            excuse_bucket TEXT,
            action_taken TEXT,
            distress_score REAL,
            gentle_mode INTEGER NOT NULL DEFAULT 0,
            roast_level INTEGER,
            created_at TEXT NOT NULL
        );
        INSERT INTO tasks (id, title, group_name, created_at, updated_at)
        VALUES ('t_legacy', 'Return library books', 'Personal', '2026-12-28T09:00:00Z', '2026-12-28T09:00:00Z');
        INSERT INTO outcome_events (id, task_id, event_type, action_taken, created_at)
        VALUES
            ('ev_live', 't_legacy', 'done', 'marked_done', '2026-12-28T10:00:00Z'),
            ('ev_orphan', 'deleted_old_id', 'snooze', 'snooze_1', '2026-12-28T08:00:00Z');
        """
    )
    conn.commit()
    conn.close()

    store = SQLiteStore(db_path)

    # Migration added task_title and backfilled existing task title
    insights_before_reset = store.compute_insights()
    by_id = {ev.id: ev for ev in insights_before_reset.recent_events}
    assert by_id["ev_live"].task_title == "Return library books"
    assert by_id["ev_orphan"].task_title == "Past reminder"
    assert by_id["ev_orphan"].task_title != "Reminder"

    # New outcomes snapshot task_title automatically and survive reset_demo_tasks()
    fresh = store.create_task(TaskCreate(title="Pay water bill", group_name="Chores"))
    logged = store.log_outcome(
        OutcomeCreate(task_id=fresh.id, event_type="done", action_taken="voice_reply_done")
    )
    assert logged.task_title == "Pay water bill"

    # Tamil-only title falls back cleanly to "Past reminder" in Insights
    tamil_ev = store.log_outcome(
        OutcomeCreate(
            task_id="orphan_tamil",
            task_title="முடியாது.",
            event_type="snooze",
            action_taken="snooze_1",
        )
    )
    assert tamil_ev.id

    store.reset_demo_tasks()
    insights_after_reset = store.compute_insights()
    after_by_id = {ev.id: ev for ev in insights_after_reset.recent_events}
    assert after_by_id[logged.id].task_title == "Pay water bill"
    assert after_by_id[tamil_ev.id].task_title == "Past reminder"


def test_insights_gentle_dedupe_scoped_24h_and_zero_tamil_leakage(
    tmp_path: Path,
) -> None:
    import re

    tamil_re = re.compile(r"[\u0B80-\u0BFF]")
    settings = make_test_settings(tmp_path)
    store = SQLiteStore(settings.sqlite_db_path)

    task = store.create_task(
        TaskCreate(title="Finish DBMS lab", group_name="Assignments", snooze_count=2)
    )
    distress_prism = FakePrismSDKClient(
        response=make_prism_response(
            distress_noul=0.74,
            choice="not_okay",
            confidence=0.91,
            probs={"not_okay": 0.85, "busy": 0.05, "too_much": 0.05, "later": 0.05},
            readiness_score=0.5,
        )
    )
    gentle_chat = FakeChatSDKClient(content="Rest tonight. Everything here can wait.")

    app = create_app(settings, enable_scheduler=False)
    app.dependency_overrides[get_store] = lambda: store
    app.dependency_overrides[get_prism_service] = lambda: PrismService(
        settings, client=distress_prism
    )
    app.dependency_overrides[get_writer_service] = lambda: WriterService(
        settings, client=gentle_chat
    )
    client = TestClient(app)

    resp = client.post(
        "/api/nudge-reply",
        json={
            "task_id": task.id,
            "transcript": "முடியாது.",
            "voice_pack": "tanglish_banter",
            "native_script": True,
            "reference_iso": "2026-12-29T20:00:00+11:00",
        },
    )
    assert resp.status_code == 200
    assert resp.json()["action"] == "gentle"

    # Only 1 gentle row logged (no stacked duplicate Paused rows)
    raw_outcomes = store.list_outcomes(limit=20)
    assert len(raw_outcomes) == 1
    assert raw_outcomes[0].event_type == "gentle_pivot"
    assert raw_outcomes[0].task_title == "Finish DBMS lab"

    # Timezone-aware 60s dedupe coalesces cross-offset gentle logs for the same task
    t_tz = store.create_task(TaskCreate(title="Call landlord", group_name="People & Admin"))
    ev1 = store.log_outcome(
        OutcomeCreate(
            task_id=t_tz.id,
            event_type="excuse_reply",
            excuse_text="முடியாது.",
            excuse_bucket="not_okay",
            gentle_mode=True,
            roast_level=0,
        ),
        created_at="2026-12-29T10:00:00+11:00",  # == 2026-12-28T23:00:00Z
    )
    ev2 = store.log_outcome(
        OutcomeCreate(
            task_id=t_tz.id,
            event_type="gentle_pivot",
            excuse_text="முடியாது.",
            excuse_bucket="not_okay",
            action_taken="forced_gentle_mode",
            gentle_mode=True,
            roast_level=0,
        ),
        created_at="2026-12-28T23:00:30Z",  # 30s later in UTC
    )
    assert ev2.id == ev1.id
    assert len([o for o in store.list_outcomes(limit=20) if o.task_id == t_tz.id]) == 1

    # GET /api/insights has zero Tamil Unicode and crisp gentle pause note
    ins_resp = client.get("/api/insights")
    assert ins_resp.status_code == 200
    ins_json = ins_resp.json()
    serialized = json.dumps(ins_json, ensure_ascii=False)
    assert not tamil_re.search(serialized), f"Tamil leaked into Insights: {serialized}"
    assert ins_json["gentle_active"] is True
    for ev in ins_json["recent_events"]:
        assert ev["note"] == "Gentle pause · Roasts paused"
        assert ev["excuse_text"] is None

    # Scoped 24h gentle_active: once task leaves gentle state and >24h elapses, hero is NOT locked
    store.update_task(task.id, TaskUpdate(carousel_state="ask", gentle_mode=False))
    future_now = datetime.now(timezone.utc) + timedelta(hours=30)
    ins_later = store.compute_insights(now=future_now)
    assert ins_later.gentle_active is False


def test_insights_enriched_receipt_book_metrics_tamil_pre_filter_and_receipt_book(
    tmp_path: Path,
) -> None:
    import re

    tamil_re = re.compile(r"[\u0B80-\u0BFF]")
    store = SQLiteStore(tmp_path / "receipt_insights.db")
    now = datetime(2026, 12, 29, 10, 0, 0, tzinfo=timezone.utc)

    # Completed cohort: 1 first-try (snooze_count=0), 1 retried (snooze_count=2)
    t_first_try = store.create_task(
        TaskCreate(title="Take vitamin D", group_name="Personal", snooze_count=0)
    )
    store.update_task(t_first_try.id, TaskUpdate(status="done"))

    t_retried = store.create_task(
        TaskCreate(title="Reply to landlord", group_name="People & Admin", snooze_count=2)
    )
    store.update_task(t_retried.id, TaskUpdate(status="done"))

    # Active dodged open tasks
    t_dodged = store.create_task(
        TaskCreate(title="Bring parcel inside", group_name="Chores", snooze_count=4)
    )
    t_other = store.create_task(
        TaskCreate(title="Put laundry on", group_name="Chores", snooze_count=1)
    )

    # Voice done
    store.log_outcome(
        OutcomeCreate(
            task_id=t_first_try.id,
            event_type="done",
            action_taken="voice_reply_done",
        ),
        created_at=to_iso(now - timedelta(hours=2)),
    )
    # Voice reschedule with ISO timestamp
    store.log_outcome(
        OutcomeCreate(
            task_id=t_other.id,
            event_type="reschedule",
            excuse_bucket="busy",
            action_taken="voice_reschedule_2026-12-30T18:03:43+11:00",
        ),
        created_at=to_iso(now - timedelta(hours=1)),
    )
    # 3 raw Tamil excuses + 1 punctuation-only excuse + 1 valid Romanized/English excuse
    # Tamil entries must be excluded BEFORE ranking so "Stuck in traffic" wins!
    for i in range(3):
        store.log_outcome(
            OutcomeCreate(
                task_id=t_dodged.id,
                event_type="excuse_reply",
                excuse_text="இப்போ பிஸி",
                excuse_bucket="later",
                action_taken="voice_excuse_logged",
            ),
            created_at=to_iso(now - timedelta(minutes=40 - i)),
        )
    store.log_outcome(
        OutcomeCreate(
            task_id=t_dodged.id,
            event_type="excuse_reply",
            excuse_text="... ...",
            excuse_bucket="later",
            action_taken="voice_excuse_logged",
        ),
        created_at=to_iso(now - timedelta(minutes=25)),
    )
    store.log_outcome(
        OutcomeCreate(
            task_id=t_dodged.id,
            event_type="excuse_reply",
            excuse_text="Stuck in traffic... ... almost home",
            excuse_bucket="later",
            action_taken="voice_excuse_logged",
        ),
        created_at=to_iso(now - timedelta(minutes=15)),
    )

    ins = store.compute_insights(now=now)
    assert ins.done_count == 2
    assert ins.first_try_count == 1
    assert ins.first_try_count <= ins.done_count
    assert ins.snooze_count == 7  # 0 + 2 + 4 + 1
    assert ins.voice_replies.done == 1
    assert ins.voice_replies.rescheduled == 1
    assert ins.voice_replies.excused == 5
    assert ins.voice_replies.gentle == 0
    assert ins.gentle_active is False
    assert ins.top_excuse == "Stuck in traffic... almost home"
    assert ins.most_dodged_task is not None
    assert ins.most_dodged_task.title == "Bring parcel inside"
    assert ins.most_dodged_task.snooze_count == 4

    # Reschedule event exposes clean rescheduled_to ISO
    resched_ev = next(e for e in ins.recent_events if e.event_type == "reschedule")
    assert resched_ev.rescheduled_to == "2026-12-30T18:03:43+11:00"
    assert resched_ev.task_title == "Put laundry on"

    # Zero Tamil anywhere in computed Insights or Receipt Book
    assert not tamil_re.search(ins.model_dump_json())
    rb = store.get_receipt_book(exclude_task_title="Put laundry on", now=now)
    assert rb.highest_snoozed_other_task is not None
    assert rb.highest_snoozed_other_task.title == "Bring parcel inside"
    assert not tamil_re.search(rb.model_dump_json())


# ---------------------------------------------------------------------------
# Hugging Face Spaces / Single-Origin Container Deployment Tests
# ---------------------------------------------------------------------------


def test_health_endpoint_returns_200_and_allows_iframe(tmp_path: Path) -> None:
    cfg = make_test_settings(tmp_path)
    app = create_app(settings=cfg, enable_scheduler=False)
    app.dependency_overrides[get_store] = lambda: SQLiteStore(cfg.sqlite_db_path)

    with TestClient(app) as client:
        resp = client.get("/api/health")

    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "ok"
    assert "models" in body
    assert "x-frame-options" not in {k.lower() for k in resp.headers.keys()}


def test_env_path_overrides_create_parent_directories(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.config import get_settings

    custom_db = tmp_path / "nested" / "db_dir" / "minder.db"
    custom_cache = tmp_path / "nested" / "tts_cache_dir"
    legacy_db = tmp_path / "legacy" / "legacy.db"
    legacy_cache = tmp_path / "legacy" / "audio_cache"

    assert not custom_db.parent.exists()
    assert not custom_cache.exists()

    monkeypatch.setenv("SQLITE_DB_PATH", str(legacy_db))
    monkeypatch.setenv("AUDIO_CACHE_DIR", str(legacy_cache))
    monkeypatch.setenv("DATABASE_PATH", str(custom_db))
    monkeypatch.setenv("TTS_CACHE_DIR", str(custom_cache))

    get_settings.cache_clear()
    try:
        cfg = get_settings()
        assert cfg.sqlite_db_path == custom_db
        assert cfg.audio_cache_dir == custom_cache
        assert custom_db.parent.is_dir()
        assert custom_cache.is_dir()
    finally:
        get_settings.cache_clear()


def test_single_origin_frontend_dist_serving(tmp_path: Path) -> None:
    dist_dir = tmp_path / "dist"
    (dist_dir / "assets").mkdir(parents=True)
    (dist_dir / "index.html").write_text("<!doctype html><title>Minder</title>", encoding="utf-8")
    (dist_dir / "manifest.json").write_text('{"name":"Minder","start_url":"/"}', encoding="utf-8")
    (dist_dir / "sw.js").write_text("// sw", encoding="utf-8")

    cfg = Settings(
        sarvam_api_key="test-key",
        audio_cache_dir=tmp_path / "audio_cache",
        sqlite_db_path=tmp_path / "test.db",
        frontend_dist_dir=dist_dir,
    )
    app = create_app(settings=cfg, enable_scheduler=False)
    app.dependency_overrides[get_store] = lambda: SQLiteStore(cfg.sqlite_db_path)

    with TestClient(app) as client:
        root_resp = client.get("/")
        assert root_resp.status_code == 200
        assert "Minder" in root_resp.text
        assert "x-frame-options" not in {k.lower() for k in root_resp.headers.keys()}

        manifest_resp = client.get("/manifest.json")
        assert manifest_resp.status_code == 200
        assert "application/manifest+json" in manifest_resp.headers["content-type"]

        sw_resp = client.get("/sw.js")
        assert sw_resp.status_code == 200
        assert sw_resp.headers.get("service-worker-allowed") == "/"

        spa_resp = client.get("/insights")
        assert spa_resp.status_code == 200
        assert "Minder" in spa_resp.text

        missing_api = client.get("/api/does-not-exist")
        assert missing_api.status_code == 404









