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
        bulbul_timeout_seconds=90.0,
        prism_timeout_seconds=60.0,
        chat_timeout_seconds=60.0,
        speech_timeout_seconds=60.0,
        streaming_enabled=True,
        audio_cache_dir=tmp_path / "audio_cache",
        sqlite_db_path=tmp_path / "test.db",
        frontend_dist_dir=tmp_path / "nonexistent_dist",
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
    assert d_ok["group_name"] == "People & admin"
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

    # tanglish_banter (native_script=False): Romanized only, zero Tamil/Devanagari
    ta_roman_prompt = _capture_system_prompt(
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
    assert not tamil_re.search(ta_roman_prompt)
    assert not devanagari_re.search(ta_roman_prompt)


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

    # Hinglish native Snooze 3 brutal: intonation choreography + Hindi pitch particles + mid-line pivot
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
    assert "mid-line closing tags" in hi_brutal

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
    assert "mid-line closing tags" not in cold_prompt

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
            carousel_state="ask",
            created_at=to_iso(now),
            updated_at=to_iso(now),
        )

    tasks = [
        _task("done_task", important=True, due_delta_hours=-5, snooze_count=4, status="done"),
        _task("tier4_untouched", important=False, due_delta_hours=48, snooze_count=0),
        _task("tier4_snoozed", important=False, due_delta_hours=48, snooze_count=1),
        _task("tier3_soon", important=False, due_delta_hours=6, snooze_count=0),
        _task("tier2_imp_later", important=True, due_delta_hours=72, snooze_count=0),
        _task("tier1_imp_24h_later", important=True, due_delta_hours=12, snooze_count=0),
        _task("tier1_imp_24h_soon_untouched", important=True, due_delta_hours=4, snooze_count=0),
        _task("tier1_imp_24h_soon_snoozed", important=True, due_delta_hours=4, snooze_count=2),
        _task("tier0_overdue", important=False, due_delta_hours=-2, snooze_count=1),
        _task("tier0_dodged_3x", important=False, due_delta_hours=30, snooze_count=3),
    ]

    ordered_ids = [t.id for t in sort_tasks_by_priority(tasks, now=now)]
    assert ordered_ids == [
        "tier0_dodged_3x",
        "tier0_overdue",
        "tier1_imp_24h_soon_snoozed",
        "tier1_imp_24h_soon_untouched",
        "tier1_imp_24h_later",
        "tier2_imp_later",
        "tier3_soon",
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


