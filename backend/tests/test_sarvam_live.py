"""Phase 0 live smoke tests for all 5 Sarvam AI products.

Run once from backend/ with:
    uv run pytest tests/test_sarvam_live.py -s
"""

from __future__ import annotations

import base64
import os
import time
from pathlib import Path

import httpx
import pytest
from dotenv import load_dotenv
from sarvamai import SarvamAI

BACKEND_DIR = Path(__file__).resolve().parents[1]
load_dotenv(BACKEND_DIR / ".env")

SARVAM_BASE_URL = "https://api.sarvam.ai"


@pytest.fixture(scope="module")
def api_key() -> str:
    key = os.getenv("SARVAM_API_KEY", "").strip()
    if not key:
        pytest.fail("SARVAM_API_KEY is not set in backend/.env or environment")
    return key


@pytest.fixture(scope="module")
def sarvam_client(api_key: str) -> SarvamAI:
    return SarvamAI(api_subscription_key=api_key, timeout=90)


@pytest.fixture(scope="module")
def bulbul_rest_artifact(
    sarvam_client: SarvamAI, tmp_path_factory: pytest.TempPathFactory
) -> dict:
    """Call bulbul:v4-pro REST once and share the generated WAV with the Saaras test."""
    text = (
        "<angry>You snoozed paying the electricity bill three times already! "
        "[SIGH] Open Razorpay and finish it right now."
    )
    t0 = time.perf_counter()
    response = sarvam_client.text_to_speech.convert(
        text=text,
        language_code="en-IN",
        model="bulbul:v4-pro",
        speaker="dev_en_recovery",
        output_audio_codec="wav",
    )
    latency_ms = round((time.perf_counter() - t0) * 1000, 1)

    assert response.audios, "Expected at least one base64 audio clip from bulbul:v4-pro"
    wav_bytes = base64.b64decode(response.audios[0])
    out_dir = tmp_path_factory.mktemp("bulbul_smoke")
    wav_path = out_dir / "bulbul_dev_en_recovery.wav"
    wav_path.write_bytes(wav_bytes)

    return {
        "response": response,
        "wav_path": wav_path,
        "wav_bytes_len": len(wav_bytes),
        "wav_header": wav_bytes[:4],
        "latency_ms": latency_ms,
        "text": text,
    }


def test_bulbul_v4_pro_rest(bulbul_rest_artifact: dict) -> None:
    response = bulbul_rest_artifact["response"]
    print(
        f"\n[bulbul:v4-pro REST] latency_ms={bulbul_rest_artifact['latency_ms']} "
        f"request_id={response.request_id} warnings={response.warnings} "
        f"wav_bytes={bulbul_rest_artifact['wav_bytes_len']} "
        f"header={bulbul_rest_artifact['wav_header']!r}"
    )
    assert response.request_id
    assert bulbul_rest_artifact["wav_bytes_len"] > 1000
    assert bulbul_rest_artifact["wav_header"] == b"RIFF"


def test_bulbul_v4_pro_stream_probe(api_key: str) -> None:
    """Probe whether /text-to-speech/stream is enabled on this API key."""
    payload = {
        "text": "<happy>Quick streaming availability probe.",
        "language_code": "en-IN",
        "model": "bulbul:v4-pro",
        "speaker": "dev_en_recovery",
    }
    headers = {
        "api-subscription-key": api_key,
        "Content-Type": "application/json",
    }
    t0 = time.perf_counter()
    ttfb_ms: float | None = None
    total_bytes = 0
    error_body = ""

    with httpx.Client(timeout=90.0) as client:
        with client.stream(
            "POST",
            f"{SARVAM_BASE_URL}/text-to-speech/stream",
            headers=headers,
            json=payload,
        ) as resp:
            status_code = resp.status_code
            tts_warnings = resp.headers.get("x-tts-warnings")
            content_type = resp.headers.get("content-type")
            if status_code == 200:
                for chunk in resp.iter_bytes():
                    if chunk:
                        if ttfb_ms is None:
                            ttfb_ms = round((time.perf_counter() - t0) * 1000, 1)
                        total_bytes += len(chunk)
            else:
                error_body = resp.read().decode("utf-8", errors="replace")

    total_ms = round((time.perf_counter() - t0) * 1000, 1)
    enabled = status_code == 200 and total_bytes > 0
    print(
        f"\n[bulbul:v4-pro STREAM PROBE] enabled={enabled} status={status_code} "
        f"ttfb_ms={ttfb_ms} total_ms={total_ms} bytes={total_bytes} "
        f"content_type={content_type!r} x-tts-warnings={tts_warnings!r} "
        f"error_body={error_body!r}"
    )
    # 200 means HTTP streaming is enabled; 400 is the documented response when
    # streaming is not enabled separately on the account.
    assert status_code in (200, 400), (
        f"Unexpected status {status_code} from /text-to-speech/stream: {error_body}"
    )
    if status_code == 200:
        assert total_bytes > 0


def test_sarvam_prism_three_question_batch(sarvam_client: SarvamAI) -> None:
    state = {
        "task": "Pay electricity bill",
        "snooze_count": 3,
        "excuse": "Honestly I am completely burned out and can barely get out of bed today.",
        "recent_excuses": ["too busy", "will do tonight"],
    }
    questions = {
        "distress_floor": {
            "type": "noul",
            "instructions": (
                "Does the user express emotional distress, burnout, overwhelm, "
                "mental health struggle, or being not okay?"
            ),
            "criteria": {
                "true": "User signals emotional distress, exhaustion, burnout, or not feeling okay",
                "false": "User gives a casual or logistical procrastination excuse without distress",
            },
        },
        "excuse_bucket": {
            "type": "choice",
            "instructions": "Which excuse category best fits the user's reply?",
            "criteria": {
                "procrastinating": "Putting it off out of avoidance, boredom, or distraction",
                "genuinely_busy": "Blocked by real work, meetings, travel, or external schedule",
                "overwhelmed": "Task feels too big, daunting, or draining right now",
                "not_okay": "User is distressed, burned out, sick, or emotionally struggling",
            },
        },
        "roast_readiness": {
            "type": "score",
            "instructions": "How appropriate is playful roasting right now?",
            "criteria": [
                "gentle_only",
                "soft_check_in",
                "light_tease",
                "firm_nudge",
                "full_roast",
            ],
        },
    }

    t0 = time.perf_counter()
    response = sarvam_client.decisions.create(
        model="sarvam-prism",
        state=state,
        questions=questions,
    )
    latency_ms = round((time.perf_counter() - t0) * 1000, 1)

    answers = response.answers
    distress = answers["distress_floor"]
    bucket = answers["excuse_bucket"]
    readiness = answers["roast_readiness"]
    print(
        f"\n[sarvam-prism] latency_ms={latency_ms} model={response.model} "
        f"input_tokens={response.usage.input_tokens} output_tokens={response.usage.output_tokens}\n"
        f"  distress_floor.noul={distress.noul:.4f}\n"
        f"  excuse_bucket.choice={bucket.choice} confidence={bucket.confidence:.4f} "
        f"probs={bucket.probabilities}\n"
        f"  roast_readiness.score={readiness.score:.4f} confidence={readiness.confidence:.4f}"
    )

    assert response.model == "sarvam-prism"
    assert set(answers.keys()) == {"distress_floor", "excuse_bucket", "roast_readiness"}
    assert 0.0 <= distress.noul <= 1.0
    assert bucket.choice in {"procrastinating", "genuinely_busy", "overwhelmed", "not_okay"}
    assert abs(sum(bucket.probabilities.values()) - 1.0) < 1e-2
    assert 0.0 <= readiness.score <= 4.0
    assert response.usage.input_tokens > 0
    assert response.usage.output_tokens == 0


def test_sarvam_105b_conversations(sarvam_client: SarvamAI) -> None:
    t0 = time.perf_counter()
    response = sarvam_client.chat.completions_v2(
        model="sarvam-105b-conversations",
        messages=[
            {
                "role": "system",
                "content": (
                    "Write one witty reminder sentence under 180 characters starting with "
                    "<angry> or <confused> and optionally using [SIGH]. Return only the sentence."
                ),
            },
            {
                "role": "user",
                "content": "Task: Pay electricity bill. Snoozed 3 times.",
            },
        ],
        temperature=0.6,
        top_p=1,
        max_tokens=120,
    )
    latency_ms = round((time.perf_counter() - t0) * 1000, 1)

    content = (response.choices[0].message.content or "").strip()
    print(
        f"\n[sarvam-105b-conversations] latency_ms={latency_ms} model={response.model} "
        f"usage={response.usage}\n  content={content!r}"
    )
    assert content
    assert len(content) <= 500


def test_saaras_v4_codemix_stt(
    sarvam_client: SarvamAI, bulbul_rest_artifact: dict
) -> None:
    wav_path: Path = bulbul_rest_artifact["wav_path"]
    t0 = time.perf_counter()
    with wav_path.open("rb") as audio_file:
        response = sarvam_client.speech_to_text.transcribe(
            file=audio_file,
            model="saaras:v4",
            mode="codemix",
            keyterms=["Razorpay", "electricity bill", "snoozed"],
        )
    latency_ms = round((time.perf_counter() - t0) * 1000, 1)

    print(
        f"\n[saaras:v4 codemix] latency_ms={latency_ms} request_id={response.request_id} "
        f"language_code={response.language_code} "
        f"language_probability={response.language_probability}\n"
        f"  transcript={response.transcript!r}"
    )
    assert response.request_id
    assert response.transcript.strip()
    assert "electricity" in response.transcript.lower() or "bill" in response.transcript.lower()


def test_mayura_v1_three_scripts(sarvam_client: SarvamAI) -> None:
    source_text = "Your electricity bill of Rs. 3000 is pending for 3 days."
    scripts = ("roman", "fully-native", "spoken-form-in-native")
    outputs: dict[str, str] = {}

    print("\n[mayura:v1 3-script compare]")
    for script in scripts:
        t0 = time.perf_counter()
        response = sarvam_client.text.translate(
            input=source_text,
            source_language_code="en-IN",
            target_language_code="hi-IN",
            mode="modern-colloquial",
            model="mayura:v1",
            output_script=script,
        )
        latency_ms = round((time.perf_counter() - t0) * 1000, 1)
        outputs[script] = response.translated_text
        print(
            f"  output_script={script:<22} latency_ms={latency_ms:<7} "
            f"request_id={response.request_id} text={response.translated_text!r}"
        )
        assert response.translated_text.strip()

    # Roman output should be Latin-script; native variants should include Devanagari chars.
    assert any("\u0900" <= ch <= "\u097F" for ch in outputs["fully-native"])
    assert any("\u0900" <= ch <= "\u097F" for ch in outputs["spoken-form-in-native"])
    assert not any("\u0900" <= ch <= "\u097F" for ch in outputs["roman"])
