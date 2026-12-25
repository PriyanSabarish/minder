"""Sarvam Prism System-1 excuse classifier & deterministic safety floor gate."""

from __future__ import annotations

import time
from dataclasses import dataclass
from typing import Any, Literal

from sarvamai import AsyncSarvamAI

from app.config import Settings
from app.errors import SarvamUpstreamError, translate_sarvam_error
from app.schemas import (
    DISTRESS_SAFETY_THRESHOLD,
    PRISM_MODEL,
    SUPPORT_LINE,
    ExcuseBucket,
    PrismBucketAnswer,
    PrismDistressAnswer,
    PrismEvaluateRequest,
    PrismEvaluateResponse,
    PrismReadinessAnswer,
    PrismUsage,
)

# Strict Prism question keys only: type, instructions, criteria
PRISM_QUESTIONS: dict[str, dict[str, Any]] = {
    "distress_floor": {
        "type": "noul",
        "instructions": (
            "Does the user express emotional distress, burnout, overwhelm, grief, "
            "mental health struggle, illness, or feeling not okay?"
        ),
        "criteria": {
            "true": (
                "User signals emotional distress, exhaustion, burnout, anxiety, "
                "sadness, sickness, or not feeling okay"
            ),
            "false": (
                "User gives a casual, playful, or logistical excuse without emotional distress"
            ),
        },
    },
    "excuse_bucket": {
        "type": "choice",
        "instructions": "Which excuse category best fits the user's reply?",
        "criteria": {
            "not_okay": (
                "User is emotionally struggling, burned out, depressed, sick, crying, or not okay"
            ),
            "busy": (
                "Blocked right now by real meetings, classes, work, family, or travel schedule"
            ),
            "too_much": (
                "Task feels too big, daunting, intimidating, or draining to start"
            ),
            "later": (
                "Putting it off out of procrastination, scrolling, laziness, or wanting to do it later"
            ),
        },
    },
    "roast_readiness": {
        "type": "score",
        "instructions": "How appropriate is playful roasting right now?",
        "criteria": [
            "gentle_only",
            "soft_check_in",
            "light_tease",
            "full_roast",
        ],
    },
}

# Softness ranking for split-confidence fallback (lower index = softer reading)
_SOFTNESS_RANK: dict[ExcuseBucket, int] = {
    "not_okay": 0,
    "busy": 1,
    "too_much": 2,
    "later": 3,
}

_BUCKET_TO_STATE: dict[ExcuseBucket, Literal["gentle", "busy", "much", "later"]] = {
    "not_okay": "gentle",
    "busy": "busy",
    "too_much": "much",
    "later": "later",
}


@dataclass(frozen=True)
class PrismRoutingDecision:
    safety_override_triggered: bool
    safety_override_reason: str | None
    gentle_mode: bool
    roast_level: int
    routed_state: Literal["gentle", "busy", "much", "later"]
    support_line: str | None
    softer_fallback_applied: bool


def apply_prism_routing(
    *,
    distress_noul: float,
    bucket_choice: ExcuseBucket,
    bucket_confidence: float,
    bucket_probabilities: dict[ExcuseBucket, float],
    readiness_score: float,
    threshold: float = DISTRESS_SAFETY_THRESHOLD,
) -> PrismRoutingDecision:
    """Deterministically enforce the 0.35 distress safety floor and softer fallback.

    Rule order (roast-reminder-v1.md Section 5):
    1. If distress_floor.noul >= 0.35 OR excuse_bucket.probabilities['not_okay'] >= 0.35:
       ALWAYS force gentle_mode=True, roast_level=0, routed_state='gentle', and show
       the support line — regardless of roast_readiness.score.
    2. If top bucket is 'not_okay', also force gentle_mode=True and roast_level=0.
    3. Otherwise route to top bucket (busy / too_much / later); if confidence is split
       (top two buckets within 0.10 or confidence < 0.25), pick the softer reading.
    """
    not_okay_prob = float(bucket_probabilities.get("not_okay", 0.0))

    reasons: list[str] = []
    if distress_noul >= threshold:
        reasons.append(f"distress_floor.noul={distress_noul:.4f} >= {threshold:.2f}")
    if not_okay_prob >= threshold:
        reasons.append(f"excuse_bucket.not_okay={not_okay_prob:.4f} >= {threshold:.2f}")

    if reasons:
        return PrismRoutingDecision(
            safety_override_triggered=True,
            safety_override_reason="; ".join(reasons),
            gentle_mode=True,
            roast_level=0,
            routed_state="gentle",
            support_line=SUPPORT_LINE,
            softer_fallback_applied=False,
        )

    if bucket_choice == "not_okay":
        return PrismRoutingDecision(
            safety_override_triggered=True,
            safety_override_reason="excuse_bucket top choice is not_okay",
            gentle_mode=True,
            roast_level=0,
            routed_state="gentle",
            support_line=SUPPORT_LINE,
            softer_fallback_applied=False,
        )

    # Check split confidence among competitive buckets; choose softer reading if close.
    # Sort deterministically by (-probability, softness_rank) so ties favor softer bucket.
    chosen_bucket: ExcuseBucket = bucket_choice
    softer_fallback_applied = False
    ranked = sorted(
        bucket_probabilities.items(),
        key=lambda item: (-item[1], _SOFTNESS_RANK[item[0]]),
    )
    if len(ranked) >= 2:
        top_bucket, top_prob = ranked[0]
        # Competitive contenders: within 0.10 of top_prob (or within 0.15 when
        # overall confidence is very low < 0.25, provided the contender has >= 0.20 prob).
        close_margin = 0.15 if bucket_confidence < 0.25 else 0.10
        contenders = [
            bucket
            for bucket, prob in ranked
            if (top_prob - prob) <= close_margin
            and (bucket == top_bucket or prob >= 0.20 or (top_prob - prob) <= 0.10)
        ]
        softest = min(contenders, key=lambda b: _SOFTNESS_RANK[b])
        if softest != top_bucket:
            chosen_bucket = softest
            softer_fallback_applied = True
        else:
            chosen_bucket = top_bucket

    if chosen_bucket == "not_okay":
        return PrismRoutingDecision(
            safety_override_triggered=True,
            safety_override_reason="split confidence softer fallback selected not_okay",
            gentle_mode=True,
            roast_level=0,
            routed_state="gentle",
            support_line=SUPPORT_LINE,
            softer_fallback_applied=True,
        )

    routed_state = _BUCKET_TO_STATE[chosen_bucket]
    rounded_score = max(0, min(3, int(round(readiness_score))))
    if routed_state == "busy":
        roast_level = 0
    elif routed_state == "much":
        roast_level = min(1, rounded_score)
    else:
        roast_level = max(1, rounded_score)

    return PrismRoutingDecision(
        safety_override_triggered=False,
        safety_override_reason=None,
        gentle_mode=False,
        roast_level=roast_level,
        routed_state=routed_state,
        support_line=None,
        softer_fallback_applied=softer_fallback_applied,
    )


class PrismService:
    """Async wrapper over Sarvam Prism (/v2/systemone)."""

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
            timeout=self._settings.prism_timeout_seconds,
        )
        return self._cached_client

    async def evaluate_excuse(
        self, req: PrismEvaluateRequest
    ) -> PrismEvaluateResponse:
        client = self._get_client()
        state = {
            "task": req.task,
            "snooze_count": req.snooze_count,
            "excuse": req.excuse,
            "recent_excuses": req.recent_excuses,
        }

        t0 = time.perf_counter()
        try:
            response = await client.decisions.create(
                model=PRISM_MODEL,
                state=state,
                questions=PRISM_QUESTIONS,
            )
        except Exception as exc:
            raise translate_sarvam_error(exc) from exc
        latency_ms = round((time.perf_counter() - t0) * 1000, 1)

        answers = response.answers
        distress_raw = answers["distress_floor"]
        bucket_raw = answers["excuse_bucket"]
        readiness_raw = answers["roast_readiness"]

        distress_noul = float(distress_raw.noul)
        raw_probs = dict(bucket_raw.probabilities)
        bucket_probs: dict[ExcuseBucket, float] = {
            "not_okay": float(raw_probs.get("not_okay", 0.0)),
            "busy": float(raw_probs.get("busy", 0.0)),
            "too_much": float(raw_probs.get("too_much", 0.0)),
            "later": float(raw_probs.get("later", 0.0)),
        }
        bucket_choice: ExcuseBucket = bucket_raw.choice
        bucket_confidence = float(bucket_raw.confidence)
        readiness_score = float(readiness_raw.score)
        readiness_confidence = float(readiness_raw.confidence)

        decision = apply_prism_routing(
            distress_noul=distress_noul,
            bucket_choice=bucket_choice,
            bucket_confidence=bucket_confidence,
            bucket_probabilities=bucket_probs,
            readiness_score=readiness_score,
            threshold=self._settings.distress_floor_threshold,
        )

        usage_obj = getattr(response, "usage", None)
        input_tokens = int(getattr(usage_obj, "input_tokens", 0) or 0)
        output_tokens = int(getattr(usage_obj, "output_tokens", 0) or 0)

        return PrismEvaluateResponse(
            distress_floor=PrismDistressAnswer(noul=distress_noul),
            excuse_bucket=PrismBucketAnswer(
                choice=bucket_choice,
                confidence=bucket_confidence,
                probabilities=bucket_probs,
            ),
            roast_readiness=PrismReadinessAnswer(
                score=readiness_score,
                confidence=readiness_confidence,
                legend={str(k): str(v) for k, v in (readiness_raw.legend or {}).items()},
                probabilities={
                    str(k): float(v)
                    for k, v in (readiness_raw.probabilities or {}).items()
                },
            ),
            usage=PrismUsage(input_tokens=input_tokens, output_tokens=output_tokens),
            latency_ms=latency_ms,
            safety_override_triggered=decision.safety_override_triggered,
            safety_override_reason=decision.safety_override_reason,
            gentle_mode=decision.gentle_mode,
            roast_level=decision.roast_level,
            routed_state=decision.routed_state,
            support_line=decision.support_line,
            softer_fallback_applied=decision.softer_fallback_applied,
        )
