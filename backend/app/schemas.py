"""Strict Pydantic v2 schemas encoding all Sarvam AI & Roast Reminder contracts.

Single source of truth for allowed models, Bulbul v4 Pro speakers/tags/limits,
Sarvam Prism 3-question payloads, Sarvam 105B outputs, Saaras v4 / Mayura v1
parameters, and SQLite domain records.
"""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

# ---------------------------------------------------------------------------
# Verified Sarvam Model IDs
# ---------------------------------------------------------------------------

BULBUL_MODEL: Literal["bulbul:v4-pro"] = "bulbul:v4-pro"
PRISM_MODEL: Literal["sarvam-prism"] = "sarvam-prism"
CHAT_MODEL: Literal["sarvam-105b-conversations"] = "sarvam-105b-conversations"
SAARAS_MODEL: Literal["saaras:v4"] = "saaras:v4"
MAYURA_MODEL: Literal["mayura:v1"] = "mayura:v1"

BULBUL_MAX_CHARS = 500
WRITER_MAX_CHARS = 350
BRIEFING_MAX_CHARS = 320
BRIEFING_LATIN_PAIR_MAX_CHARS = 32
BRIEFING_INDIC_PAIR_MAX_CHARS = 44
MAYURA_MAX_CHARS = 1000
SAARAS_MAX_KEYTERMS = 50
DISTRESS_SAFETY_THRESHOLD = 0.35
SUPPORT_LINE = "If tonight feels heavy: Tele-MANAS 14416 · Lifeline 13 11 14."

# ---------------------------------------------------------------------------
# Official Bulbul v4 Pro 12 Tags & Speaker Catalog (docs/sarvam-api/bulbul-v4-pro.md)
# ---------------------------------------------------------------------------

BULBUL_EMOTION_TAGS: tuple[str, ...] = (
    "happy",
    "sad",
    "angry",
    "fear",
    "confused",
    "lust",
    "whisper",
    "shout",
)

BULBUL_SOUND_TAGS: tuple[str, ...] = (
    "LAUGH",
    "CRY",
    "SIGH",
    "COUGH",
)

BULBUL_PRO_SPEAKER_GROUPS: dict[str, tuple[str, ...]] = {
    "Payment reminder and recovery": (
        "roopa_hi_recovery",
        "ratan_hi_recovery",
        "simran_hi_recovery",
        "shubh_en_recovery",
        "rohan_en_recovery",
        "dev_en_recovery",
        "simran_en_recovery",
    ),
    "Friendly companion": (
        "aparna_en_companion",
        "roopa_hi_companion",
        "suman_hi_companion",
        "shalini_hi_companion",
        "shubh_enhi_companion",
        "simran_en_therapist",
    ),
    "Soft and whisper-like": (
        "simran_hi_latenight",
        "ratan_hi_latenight_warm",
        "chandrika_en_stories",
        "ratan_hi_latenight",
        "roopa_hi_narration",
        "sanchita_enhi_companion",
        "neha_en_latenight",
    ),
    "Reels and social media": (
        "rehan_hi_social",
        "shalini_hi_social",
        "chirag_hi_social",
        "ritu_hi_social_lively",
        "sunny_hi_reels",
        "vipul_hi_social",
        "suhani_hi_social",
        "ojas_en_social",
    ),
    "Podcast and casual talk": (
        "ritu_hi_conversation",
        "simran_hi_conversation",
        "mohit_hi_conversational",
        "sarika_hi_conversation",
        "roopa_hi_conversational",
        "dev_en_conversational",
        "deven_en_conversation",
    ),
    "Horror and suspense": (
        "mukul_hi_suspense",
        "rustom_en_suspense",
        "aravind_ta_suspense",
        "varun_en_suspense",
        "bimal_bn_suspense",
        "shubh_hi_stories_mixed",
    ),
    "Romantic story": (
        "sanchita_hi_romantic",
        "ishita_enhi_companion",
        "chandrika_en_stories",
        "ratan_hi_latenight",
        "simran_hi_latenight",
        "neha_en_latenight",
    ),
    "Kids' stories and cartoons": (
        "chhavi_hi_kids",
        "kunal_hi_kids",
        "ashok_hi_character",
        "ritu_hi_kids",
        "advait_hi_character",
        "nupur_en_kids",
    ),
    "Mythology and devotional": (
        "girish_hi_devotional",
        "nachiket_hi_devotional",
        "ratan_hi_devotional",
        "mani_hi_devotional",
        "ishita_hi_devotional",
        "shubh_hi_devotional",
    ),
    "Documentary": (
        "anand_hi_documentary",
        "mahesh_hi_documentary",
        "ratan_hi_documentary",
        "simran_hi_narration",
        "girish_en_documentary",
        "shubh_en_narration",
        "shubh_en_narration_gentle",
    ),
    "Ads and promos": (
        "ishita_hi_ads_informal",
        "shubh_hi_ads",
        "sunny_hi_ads",
        "ritu_hi_ads_informal",
        "sanchita_hi_ads_formal",
        "mukul_hi_ads",
        "varun_en_ads",
    ),
    "Celebrity-style host": (
        "aryaman_hi_ads",
        "ratan_hi_social",
        "nachiket_en_ads",
        "varun_en_ads",
        "ishita_hi_ads",
        "simran_en_ads",
    ),
    "News and anchors": (
        "ashok_hi_news",
        "shreya_hi_news",
        "anand_hi_news",
        "simran_hi_news",
        "simran_hi_news_breaking",
    ),
    "Sports commentary": (
        "ratan_hi_sports",
        "ashwin_en_sports_energetic",
        "ashwin_en_sports",
        "shubh_en_sports",
    ),
    "Teaching and e-learning": (
        "shruti_hi_edtech",
        "ishita_hi_edtech",
        "ritu_hi_edtech",
        "sanchita_hi_edtech",
        "payal_en_edtech",
        "shabana_en_edtech",
        "kalpit_en_edtech",
    ),
    "Customer care": (
        "ishita_enhi_customer_expressive",
        "aarti_hi_customer",
        "ratan_hi_customer_expressive",
        "aparna_hi_customer",
        "ritu_hi_customer_warm",
        "neha_en_customer",
        "simran_en_customer",
        "ishita_en_customer",
    ),
    "Banking and insurance": (
        "ishita_hi_banking",
        "shubh_enhi_banking",
        "simran_enhi_banking_expressive",
        "ritu_hi_banking",
        "sanchita_hi_banking",
        "ritu_hi_insurance",
        "sanchita_en_insurance",
    ),
    "Sales calls": (
        "tarun_hi_sales",
        "simran_hi_sales",
        "ritu_hi_sales",
        "simran_en_sales",
    ),
    "App assistant and phone menu": (
        "simran_hi_assistant",
        "sanchita_hi_assistant",
        "sanchita_hi_interview",
        "sanchita_hi_feedback",
    ),
    "Regional narration": (
        "mrunal_mr_narration",
        "mukul_mr_stories",
        "gokul_ta_narration",
        "kavitha_te_narration",
        "tarun_te_narration",
        "suchitra_kn_narration",
        "harpreet_pa_narration",
    ),
}

BULBUL_PRO_SPEAKERS: frozenset[str] = frozenset(
    speaker
    for speakers in BULBUL_PRO_SPEAKER_GROUPS.values()
    for speaker in speakers
)

# ---------------------------------------------------------------------------
# Shared Literal Types
# ---------------------------------------------------------------------------

BulbulLanguageCode = Literal[
    "bn-IN",
    "en-IN",
    "gu-IN",
    "hi-IN",
    "kn-IN",
    "ml-IN",
    "mr-IN",
    "od-IN",
    "pa-IN",
    "ta-IN",
    "te-IN",
]

BulbulCodec = Literal[
    "wav",
    "mp3",
    "aac",
    "flac",
    "opus",
    "linear16",
    "mulaw",
    "alaw",
]

BulbulRestSampleRate = Literal[8000, 16000, 22050, 24000, 32000, 44100, 48000]
BulbulStreamSampleRate = Literal[8000, 16000, 22050, 24000]

ExcuseBucket = Literal["not_okay", "busy", "too_much", "later"]
CarouselState = Literal["ask", "why", "later", "much", "busy", "gentle", "muted"]
ToneMode = Literal["gentle", "calm", "tease", "roast"]
RoastLevelName = Literal["gentle", "medium", "brutal"]
VoicePackId = Literal[
    "deadpan_en",
    "hinglish_drama",
    "tanglish_banter",
    "gentle_only",
]
TaskStatus = Literal["open", "done", "paused"]
WriterSource = Literal["vercel", "sarvam", "fallback"]

SaarasMode = Literal["transcribe", "translate", "verbatim", "translit", "codemix"]

MayuraSourceLanguage = Literal[
    "auto",
    "bn-IN",
    "en-IN",
    "gu-IN",
    "hi-IN",
    "kn-IN",
    "ml-IN",
    "mr-IN",
    "od-IN",
    "pa-IN",
    "ta-IN",
    "te-IN",
]
MayuraTargetLanguage = Literal[
    "bn-IN",
    "en-IN",
    "gu-IN",
    "hi-IN",
    "kn-IN",
    "ml-IN",
    "mr-IN",
    "od-IN",
    "pa-IN",
    "ta-IN",
    "te-IN",
]
MayuraMode = Literal[
    "formal",
    "modern-colloquial",
    "classic-colloquial",
    "code-mixed",
]
MayuraOutputScript = Literal["roman", "fully-native", "spoken-form-in-native"]
MayuraNumeralsFormat = Literal["international", "native"]

OutcomeEventType = Literal[
    "snooze",
    "excuse_reply",
    "done",
    "step_done",
    "reschedule",
    "pause",
    "gentle_pivot",
]

FeedbackVerdict = Literal[
    "nailed_it",
    "weak_emotion",
    "tag_read_aloud",
    "pronunciation_issue",
    "whisper_faded",
    "wrong_tone",
    "latency_spike",
    "other",
]

# ---------------------------------------------------------------------------
# Health & Catalog Schemas
# ---------------------------------------------------------------------------


class HealthResponse(BaseModel):
    status: Literal["ok"] = "ok"
    sarvam_key_configured: bool
    streaming_enabled: bool
    models: dict[str, str]


# ---------------------------------------------------------------------------
# Bulbul v4 Pro Schemas
# ---------------------------------------------------------------------------


class TagLintIssue(BaseModel):
    severity: Literal["error", "warning"]
    code: str
    message: str
    token: str | None = None


class TagLintResult(BaseModel):
    valid: bool
    char_count: int
    max_chars: int = BULBUL_MAX_CHARS
    spoken_text_present: bool
    emotion_tags_found: list[str] = Field(default_factory=list)
    sound_tags_found: list[str] = Field(default_factory=list)
    issues: list[TagLintIssue] = Field(default_factory=list)
    sanitized_text: str


class _BulbulBaseRequest(BaseModel):
    """Shared Bulbul v4 Pro validation. Forbids unsupported Flash-only fields."""

    model_config = ConfigDict(extra="forbid")

    text: str = Field(..., min_length=1, max_length=BULBUL_MAX_CHARS)
    language_code: BulbulLanguageCode = "en-IN"
    speaker: str = "dev_en_recovery"
    pace: float = Field(default=1.0, ge=0.5, le=2.0)
    pitch: float = Field(default=0.0, ge=-0.5, le=0.5)
    loudness: float = Field(default=1.0, ge=0.1, le=2.5)
    dict_id: str | None = None

    @field_validator("text")
    @classmethod
    def _validate_non_blank_text(cls, value: str) -> str:
        stripped = value.strip()
        if not stripped:
            raise ValueError("text must not be blank.")
        if len(value) > BULBUL_MAX_CHARS:
            raise ValueError(
                f"text exceeds bulbul:v4-pro limit of {BULBUL_MAX_CHARS} characters (tags included)."
            )
        return value

    @field_validator("speaker")
    @classmethod
    def _validate_pro_speaker(cls, value: str) -> str:
        if value not in BULBUL_PRO_SPEAKERS:
            raise ValueError(
                f"Speaker '{value}' is not in the verified bulbul:v4-pro speaker catalog."
            )
        return value


class TTSRequest(_BulbulBaseRequest):
    speech_sample_rate: BulbulRestSampleRate = 22050
    output_audio_codec: BulbulCodec = "wav"
    force_new_take: bool = False

    @model_validator(mode="after")
    def _validate_opus_sample_rate(self) -> "TTSRequest":
        if self.output_audio_codec == "opus" and self.speech_sample_rate == 22050:
            raise ValueError(
                "output_audio_codec='opus' requires a speech_sample_rate other than 22050 Hz."
            )
        return self


class TTSStreamRequest(_BulbulBaseRequest):
    speech_sample_rate: BulbulStreamSampleRate = 22050
    output_audio_codec: BulbulCodec = "mp3"

    @model_validator(mode="after")
    def _validate_opus_sample_rate(self) -> "TTSStreamRequest":
        if self.output_audio_codec == "opus" and self.speech_sample_rate == 22050:
            raise ValueError(
                "output_audio_codec='opus' requires a speech_sample_rate other than 22050 Hz."
            )
        return self


class TTSTakesRequest(TTSRequest):
    num_takes: int = Field(default=3, ge=2, le=3)


class TTSResponse(BaseModel):
    audio_base64: str
    content_type: str
    request_id: str
    warnings: list[str] = Field(default_factory=list)
    latency_ms: float
    cached: bool
    take_number: int = 1
    speaker: str
    language_code: BulbulLanguageCode
    model: Literal["bulbul:v4-pro"] = BULBUL_MODEL
    lint: TagLintResult


class TTSTakesResponse(BaseModel):
    takes: list[TTSResponse]
    total_latency_ms: float
    lint: TagLintResult


class LintScriptRequest(BaseModel):
    text: str = Field(..., max_length=2000)


# ---------------------------------------------------------------------------
# Sarvam Prism Schemas
# ---------------------------------------------------------------------------


class PrismEvaluateRequest(BaseModel):
    task: str = Field(..., min_length=1, max_length=300)
    snooze_count: int = Field(default=0, ge=0, le=99)
    excuse: str = Field(..., min_length=1, max_length=1000)
    recent_excuses: list[str] = Field(default_factory=list, max_length=20)
    task_id: str | None = None


class PrismDistressAnswer(BaseModel):
    noul: float = Field(..., ge=0.0, le=1.0)


class PrismBucketAnswer(BaseModel):
    choice: ExcuseBucket
    confidence: float = Field(..., ge=0.0, le=1.0)
    probabilities: dict[ExcuseBucket, float]


class PrismReadinessAnswer(BaseModel):
    score: float = Field(..., ge=0.0, le=10.0)
    confidence: float = Field(..., ge=0.0, le=1.0)
    legend: dict[str, str] = Field(default_factory=dict)
    probabilities: dict[str, float] = Field(default_factory=dict)


class PrismUsage(BaseModel):
    input_tokens: int = Field(..., ge=0)
    output_tokens: int = Field(default=0, ge=0)


class PrismEvaluateResponse(BaseModel):
    model: Literal["sarvam-prism"] = PRISM_MODEL
    distress_floor: PrismDistressAnswer
    excuse_bucket: PrismBucketAnswer
    roast_readiness: PrismReadinessAnswer
    usage: PrismUsage
    latency_ms: float
    safety_override_triggered: bool
    safety_override_reason: str | None = None
    gentle_mode: bool
    roast_level: int = Field(..., ge=0, le=3)
    routed_state: Literal["gentle", "busy", "much", "later"]
    support_line: str | None = None
    softer_fallback_applied: bool = False


# ---------------------------------------------------------------------------
# Sarvam 105B Conversational Writer & Parser Schemas
# ---------------------------------------------------------------------------


class ReceiptBookOtherTask(BaseModel):
    title: str = Field(..., min_length=1, max_length=300)
    snooze_count: int = Field(..., ge=0, le=99)


class ReceiptBookContext(BaseModel):
    done_today: int = Field(default=0, ge=0)
    snoozes_today: int = Field(default=0, ge=0)
    top_excuse: str | None = Field(default=None, max_length=200)
    highest_snoozed_other_task: ReceiptBookOtherTask | None = None


class RoastRequest(BaseModel):
    task: str = Field(..., min_length=1, max_length=300)
    snooze_count: int = Field(default=0, ge=0, le=99)
    tone_mode: ToneMode = "roast"
    roast_level: int = Field(default=2, ge=0, le=3)
    voice_pack: VoicePackId = "deadpan_en"
    language_code: BulbulLanguageCode = "en-IN"
    excuse: str | None = Field(default=None, max_length=500)
    excuse_bucket: ExcuseBucket | None = None
    recent_excuses: list[str] = Field(default_factory=list, max_length=10)
    native_script: bool = True
    late_night: bool = False
    receipt_book: ReceiptBookContext | None = None


class RoastResponse(BaseModel):
    script: str
    script_ui: str = ""
    model: str = CHAT_MODEL
    source: WriterSource = "sarvam"
    fallback_reason: str | None = None
    tone_mode: ToneMode
    lint: TagLintResult
    latency_ms: float
    usage: dict[str, int] = Field(default_factory=dict)


class BriefingHabit(BaseModel):
    name: str = Field(..., min_length=1, max_length=80)
    done: int = Field(default=0, ge=0, le=999)
    target: int = Field(default=1, ge=1, le=999)


class BriefingCarouselTask(BaseModel):
    id: str = Field(..., min_length=1, max_length=64)
    title: str = Field(..., min_length=1, max_length=300)
    snooze_count: int = Field(default=0, ge=0, le=99)
    minutes_overdue: int = Field(default=0, ge=0, le=100800)
    group_name: str = Field(default="Personal", min_length=1, max_length=80)
    gentle_mode: bool = False


class BriefingRequest(BaseModel):
    voice_pack: VoicePackId = "deadpan_en"
    language_code: BulbulLanguageCode = "en-IN"
    native_script: bool = True
    local_hour: int = Field(default=12, ge=0, le=23)
    done_today: int = Field(default=0, ge=0, le=999)
    snoozes_today: int = Field(default=0, ge=0, le=999)
    top_excuse: str | None = Field(default=None, max_length=200)
    gentle_mode: bool = False
    habits: list[BriefingHabit] = Field(default_factory=list, max_length=8)
    carousel_tasks: list[BriefingCarouselTask] = Field(
        default_factory=list, max_length=4
    )


class GreetingPair(BaseModel):
    lead: str = Field(..., min_length=1, max_length=60)
    tail: str = Field(default="", max_length=60)


class BriefingResponse(BaseModel):
    greetings: list[GreetingPair]
    spoken_briefing: str
    spoken_briefing_ui: str
    model: str = CHAT_MODEL
    source: WriterSource = "sarvam"
    fallback_reason: str | None = None
    lint: TagLintResult
    latency_ms: float
    usage: dict[str, int] = Field(default_factory=dict)


class StepRequest(BaseModel):
    task: str = Field(..., min_length=1, max_length=300)
    excuse: str | None = Field(default=None, max_length=500)
    voice_pack: VoicePackId = "deadpan_en"
    language_code: BulbulLanguageCode = "en-IN"
    native_script: bool = True


class StepResponse(BaseModel):
    smallest_step: str
    spoken_script: str
    estimated_seconds: int = Field(default=60, ge=15, le=300)
    model: Literal["sarvam-105b-conversations"] = CHAT_MODEL
    source: WriterSource = "sarvam"
    fallback_reason: str | None = None
    lint: TagLintResult
    latency_ms: float


class ParseReminderRequest(BaseModel):
    text: str = Field(..., max_length=500)
    reference_iso: str | None = None
    available_groups: list[str] = Field(
        default_factory=lambda: [
            "People & Admin",
            "Chores",
            "Assignments",
            "Personal",
        ]
    )


class ParseReminderResponse(BaseModel):
    understood: bool = True
    title: str
    due_at: str | None = None
    group_name: str
    important: bool
    roast_level: RoastLevelName
    first_nudge_minutes: int | None = Field(default=None, ge=0, le=1440)
    nudge_count: int | None = Field(default=None, ge=1, le=6)
    model: Literal["sarvam-105b-conversations"] = CHAT_MODEL
    latency_ms: float


NudgeReplyAction = Literal["done", "reschedule", "excuse", "gentle", "unclear"]


class NudgeReplyRequest(BaseModel):
    task_id: str = Field(..., min_length=1, max_length=64)
    transcript: str = Field(default="", max_length=1000)
    voice_pack: VoicePackId = "deadpan_en"
    native_script: bool = True
    reference_iso: str = Field(..., min_length=1, max_length=64)


class NudgeReplyResponse(BaseModel):
    action: NudgeReplyAction
    verdict_label: str
    new_due_iso: str | None = None
    excuse_logged: str | None = None
    closer_text: str
    closer_ui: str
    show_helpline: bool = False
    updated_task: TaskRecord | None = None
    model: str = CHAT_MODEL
    source: WriterSource = "sarvam"
    fallback_reason: str | None = None


# ---------------------------------------------------------------------------
# Saaras v4 STT & Mayura v1 3-Script Schemas
# ---------------------------------------------------------------------------


class STTResponse(BaseModel):
    request_id: str
    transcript: str
    language_code: str
    language_probability: float | None = None
    mode: SaarasMode = "codemix"
    model: Literal["saaras:v4"] = SAARAS_MODEL
    keyterms_used: list[str] = Field(default_factory=list)
    latency_ms: float


class ScriptCompareRequest(BaseModel):
    text: str = Field(..., min_length=1, max_length=MAYURA_MAX_CHARS)
    source_language_code: MayuraSourceLanguage = "en-IN"
    target_language_code: MayuraTargetLanguage = "hi-IN"
    mode: MayuraMode = "modern-colloquial"
    speaker_gender: Literal["Male", "Female"] | None = None
    numerals_format: MayuraNumeralsFormat = "international"


class ScriptVariantResult(BaseModel):
    output_script: MayuraOutputScript
    translated_text: str
    request_id: str
    latency_ms: float


class ScriptCompareResponse(BaseModel):
    model: Literal["mayura:v1"] = MAYURA_MODEL
    source_text: str
    source_language_code: MayuraSourceLanguage
    target_language_code: MayuraTargetLanguage
    mode: MayuraMode
    variants: dict[MayuraOutputScript, ScriptVariantResult]
    total_latency_ms: float


# ---------------------------------------------------------------------------
# SQLite State, Insights & Beta Feedback Schemas
# ---------------------------------------------------------------------------


class TaskCreate(BaseModel):
    title: str = Field(..., min_length=1, max_length=300)
    group_name: str = Field(default="Assignments", min_length=1, max_length=80)
    due_at: str | None = None
    important: bool = False
    roast_level: RoastLevelName = "medium"
    snooze_count: int = Field(default=0, ge=0, le=99)
    notes: str | None = Field(default=None, max_length=1000)
    first_nudge_minutes: int | None = Field(default=None, ge=0, le=1440)


class TaskUpdate(BaseModel):
    title: str | None = Field(default=None, min_length=1, max_length=300)
    group_name: str | None = Field(default=None, min_length=1, max_length=80)
    due_at: str | None = None
    important: bool | None = None
    roast_level: RoastLevelName | None = None
    snooze_count: int | None = Field(default=None, ge=0, le=99)
    status: TaskStatus | None = None
    gentle_mode: bool | None = None
    carousel_state: CarouselState | None = None
    smallest_step: str | None = Field(default=None, max_length=400)
    notes: str | None = Field(default=None, max_length=1000)
    first_nudge_minutes: int | None = Field(default=None, ge=0, le=1440)


class TaskRecord(BaseModel):
    id: str
    title: str
    group_name: str
    due_at: str | None = None
    important: bool
    roast_level: RoastLevelName
    snooze_count: int
    status: TaskStatus
    gentle_mode: bool
    carousel_state: CarouselState
    smallest_step: str | None = None
    notes: str | None = None
    created_at: str
    updated_at: str
    completed_at: str | None = None
    last_pushed_at: str | None = None
    push_count: int = 0
    first_nudge_minutes: int | None = None


class OutcomeCreate(BaseModel):
    task_id: str = Field(..., min_length=1, max_length=64)
    task_title: str | None = Field(default=None, max_length=300)
    event_type: OutcomeEventType
    excuse_text: str | None = Field(default=None, max_length=1000)
    excuse_bucket: ExcuseBucket | None = None
    action_taken: str | None = Field(default=None, max_length=120)
    distress_score: float | None = Field(default=None, ge=0.0, le=1.0)
    gentle_mode: bool = False
    roast_level: int | None = Field(default=None, ge=0, le=3)


class OutcomeRecord(OutcomeCreate):
    id: str
    created_at: str
    note: str | None = None
    rescheduled_to: str | None = None


class InsightsBucketConversion(BaseModel):
    bucket: ExcuseBucket
    total_replies: int
    acted_within_24h: int
    conversion_rate: float


class InsightsVoiceReplies(BaseModel):
    done: int = 0
    rescheduled: int = 0
    excused: int = 0
    gentle: int = 0


class InsightsSummary(BaseModel):
    total_tasks: int
    open_tasks: int
    done_tasks: int
    dodged_tasks: int
    total_snoozes: int
    total_answered: int
    action_rate_24h: float
    bucket_conversions: list[InsightsBucketConversion]
    recent_events: list[OutcomeRecord]
    done_count: int = 0
    first_try_count: int = 0
    snooze_count: int = 0
    voice_replies: InsightsVoiceReplies = Field(default_factory=InsightsVoiceReplies)
    top_excuse: str | None = None
    most_dodged_task: ReceiptBookOtherTask | None = None
    gentle_active: bool = False


class FeedbackCreate(BaseModel):
    request_id: str = Field(..., min_length=1, max_length=128)
    speaker: str
    language_code: BulbulLanguageCode = "en-IN"
    script: str = Field(..., min_length=1, max_length=BULBUL_MAX_CHARS)
    tags_used: list[str] = Field(default_factory=list)
    verdict: FeedbackVerdict
    rating: int | None = Field(default=None, ge=1, le=5)
    take_number: int = Field(default=1, ge=1, le=10)
    latency_ms: float | None = Field(default=None, ge=0.0)
    warnings: list[str] = Field(default_factory=list)
    notes: str = Field(default="", max_length=1000)
    scenario: str = Field(default="sandbox", max_length=100)

    @field_validator("speaker")
    @classmethod
    def _validate_speaker(cls, value: str) -> str:
        if value not in BULBUL_PRO_SPEAKERS:
            raise ValueError(
                f"Speaker '{value}' is not in the verified bulbul:v4-pro speaker catalog."
            )
        return value


class FeedbackRecord(FeedbackCreate):
    id: str
    created_at: str


# ---------------------------------------------------------------------------
# Web Push (iOS PWA Persistent Nudges) Schemas
# ---------------------------------------------------------------------------


class PushSubscriptionKeys(BaseModel):
    p256dh: str = Field(..., min_length=1, max_length=512)
    auth: str = Field(..., min_length=1, max_length=512)


class PushSubscribeRequest(BaseModel):
    endpoint: str = Field(..., min_length=1, max_length=2048)
    keys: PushSubscriptionKeys
    user_agent: str = Field(default="", max_length=512)


class PushUnsubscribeRequest(BaseModel):
    endpoint: str = Field(..., min_length=1, max_length=2048)


class PushSubscriptionRecord(BaseModel):
    id: int
    endpoint: str
    p256dh: str
    auth: str
    user_agent: str = ""
    created_at: str
    last_success_at: str | None = None


class PushVapidPublicKeyResponse(BaseModel):
    public_key: str | None = None
    enabled: bool
    demo_chase_enabled: bool
    subscription_count: int


class PushPendingNudgeResponse(BaseModel):
    task_id: str | None = None
    created_at: str | None = None


class PushChaseModeRequest(BaseModel):
    enabled: bool


class PushChaseModeResponse(BaseModel):
    ok: bool = True
    demo_chase_enabled: bool


class PushTestRequest(BaseModel):
    task_id: str | None = None
    delay_seconds: int = 0


class PushTestResponse(BaseModel):
    ok: bool
    scheduled: bool
    task_id: str | None = None
    delay_seconds: int = 0
    subscription_count: int = 0
    detail: str | None = None


class PushOkResponse(BaseModel):
    ok: bool = True
