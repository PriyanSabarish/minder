"""Web Push delivery (pywebpush) and persistent Mom-style nudge scheduler."""

from __future__ import annotations

import asyncio
import json
import logging
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any

from pywebpush import WebPushException, webpush

from app.config import Settings, get_settings
from app.dependencies import get_store
from app.schemas import TaskRecord
from app.services.store import SQLiteStore, parse_iso, to_iso, utc_now

logger = logging.getLogger(__name__)

POLL_INTERVAL_SECONDS = 15.0
NORMAL_REPEAT_INTERVAL = timedelta(minutes=15)
DEMO_CHASE_INTERVAL = timedelta(seconds=30)
DEMO_CHASE_MAX_PUSHES = 5
MAX_PUSH_BODY_CHARS = 90


@dataclass(frozen=True)
class PushDispatchResult:
    sent: int = 0
    failed: int = 0
    pruned: int = 0
    skipped: bool = False


def is_task_gentle(task: TaskRecord, voice_pack: str = "deadpan_en") -> bool:
    """True when safety floor / Gentle mode disables sarcastic or roast push copy."""
    return (
        task.gentle_mode
        or task.roast_level == "gentle"
        or task.status == "paused"
        or task.carousel_state == "gentle"
        or voice_pack == "gentle_only"
    )


def _ordinal(n: int) -> str:
    if 10 <= (n % 100) <= 20:
        suffix = "th"
    else:
        suffix = {1: "st", 2: "nd", 3: "rd"}.get(n % 10, "th")
    return f"{n}{suffix}"


def _truncate_body(text: str, limit: int = MAX_PUSH_BODY_CHARS) -> str:
    cleaned = " ".join(text.split())
    if len(cleaned) <= limit:
        return cleaned
    return cleaned[: limit - 1].rstrip(" ,.;:-") + "…"


def _short_title(title: str, max_len: int = 34) -> str:
    cleaned = " ".join(title.split())
    if len(cleaned) <= max_len:
        return cleaned
    return cleaned[: max_len - 1].rstrip() + "…"


def build_push_copy(
    task: TaskRecord,
    voice_pack: str = "deadpan_en",
) -> tuple[str, str]:
    """Build crisp lock-screen push title & teaser body (<= 90 chars) without LLM calls.

    Safety invariant: Gentle-mode tasks NEVER receive sarcastic or roast copy.
    """
    short = _short_title(task.title)

    if is_task_gentle(task, voice_pack):
        title = "Minder · Gentle check-in"
        body = _truncate_body(
            f"No rush on {short}. Tap to move it to tomorrow or pause tonight."
        )
        return title, body

    snoozes = task.snooze_count
    pushes = task.push_count

    # Zero-snooze on-time reminder: calm, normal copy with zero roasting or sarcasm
    if snoozes == 0:
        title = "Minder · Reminder"
        if voice_pack == "hinglish_drama":
            body = f"{short} ka time ho gaya hai. Tap karke mark done ya reschedule kar do."
        elif voice_pack == "tanglish_banter":
            body = f"{short} time aayiduchu. Tap panni done mark pannu illa reschedule pannu."
        else:
            body = f"{short} is due now. Tap to mark done or reschedule."
        return title, _truncate_body(body)

    if snoozes >= 3:
        title = f"Minder · {_ordinal(snoozes)} snooze"
    elif pushes >= 1:
        title = f"Minder · Follow-up #{pushes + 1}"
    else:
        title = "Minder · Overdue"

    if voice_pack == "hinglish_drama":
        if snoozes >= 3 or task.roast_level == "brutal":
            body = f"{short} abhi tak pending? Bas 60 seconds shuru kar do."
        elif pushes >= 1:
            body = f"Phir se yaad dila raha hoon — {short} khud complete nahi hoga."
        else:
            body = f"{short} ka time ho gaya. Tap karke nipta do."
    elif voice_pack == "tanglish_banter":
        if snoozes >= 3 or task.roast_level == "brutal":
            body = f"{short} innum pending ah? Open panni first step mudichidu."
        elif pushes >= 1:
            body = f"Marupadiyum reminder — {short} waiting for you."
        else:
            body = f"{short} time aayiduchu. Tap panni finish pannu."
    else:
        # deadpan_en (default)
        if snoozes >= 3 or task.roast_level == "brutal":
            body = f"{short} is still open. Tap to defend your excuse."
        elif pushes >= 1:
            body = f"Still staring at {short}. Open it for 60 seconds."
        else:
            body = f"{short} is past due. Tap to mark done or explain."

    return title, _truncate_body(body)


def is_task_overdue(task: TaskRecord, now: datetime) -> bool:
    """Timezone-safe UTC comparison for whether task.due_at has passed."""
    due_dt = parse_iso(task.due_at)
    if due_dt is None:
        return False
    ref_now = now.astimezone(timezone.utc) if now.tzinfo else now.replace(tzinfo=timezone.utc)
    return due_dt <= ref_now


def is_task_nudge_window_reached(task: TaskRecord, now: datetime) -> bool:
    """Timezone-safe UTC check honoring optional `first_nudge_minutes` lead time.

    `first_nudge_minutes` is only subtracted while `snooze_count == 0`. Once a task
    has been snoozed (`snooze_count >= 1`), its nudge window is exact `due_at` so
    tapping `+15m` on a task with a 15m or 30m lead time never immediately re-fires.
    """
    due_dt = parse_iso(task.due_at)
    if due_dt is None:
        return False
    effective_offset = (
        max(0, int(task.first_nudge_minutes or 0)) if task.snooze_count == 0 else 0
    )
    trigger_dt = due_dt - timedelta(minutes=effective_offset)
    ref_now = now.astimezone(timezone.utc) if now.tzinfo else now.replace(tzinfo=timezone.utc)
    return trigger_dt <= ref_now


def is_task_eligible_for_push(
    task: TaskRecord,
    *,
    now: datetime,
    demo_chase_enabled: bool,
    demo_max_pushes: int = DEMO_CHASE_MAX_PUSHES,
    normal_interval: timedelta = NORMAL_REPEAT_INTERVAL,
    demo_interval: timedelta = DEMO_CHASE_INTERVAL,
) -> bool:
    """Return True if an open, non-muted task should receive a Web Push nudge at `now`."""
    if task.status != "open":
        return False
    if task.carousel_state == "muted":
        return False

    ref_now = now.astimezone(timezone.utc) if now.tzinfo else now.replace(tzinfo=timezone.utc)
    if not is_task_nudge_window_reached(task, ref_now):
        return False

    # Safety invariant: Gentle-mode tasks never get aggressively repeat-chased.
    if is_task_gentle(task):
        return task.push_count == 0

    if demo_chase_enabled and task.push_count >= demo_max_pushes:
        return False

    last_pushed_dt = parse_iso(task.last_pushed_at)
    if last_pushed_dt is None:
        return True

    required_gap = demo_interval if demo_chase_enabled else normal_interval
    return (ref_now - last_pushed_dt) >= required_gap


def _extract_webpush_status_code(exc: WebPushException) -> int | None:
    response = getattr(exc, "response", None)
    if response is None:
        return None
    status = getattr(response, "status_code", None)
    return int(status) if status is not None else None


def _send_single_webpush(
    subscription_info: dict[str, Any],
    payload_json: str,
    vapid_private_key: str,
    vapid_claims_sub: str,
) -> None:
    webpush(
        subscription_info=subscription_info,
        data=payload_json,
        vapid_private_key=vapid_private_key,
        vapid_claims={"sub": vapid_claims_sub},
        ttl=3600,
        headers={"Urgency": "high"},
    )


async def send_push_to_all(
    title: str,
    body: str,
    task_id: str,
    badge_count: int = 1,
    url: str | None = None,
    *,
    store: SQLiteStore | None = None,
    settings: Settings | None = None,
) -> PushDispatchResult:
    """Send a Web Push notification to all stored subscriptions without blocking the event loop.

    - Always stamps `pending_nudge_task_id` in SQLite before dispatching so iOS cold-launch
      query-param drops still recover the exact task.
    - Auto-prunes subscriptions that return HTTP 404 or 410 (revoked/expired iOS endpoints).
    """
    active_store = store or get_store()
    active_settings = settings or get_settings()

    active_store.set_pending_nudge(task_id)

    if not active_settings.push_enabled:
        return PushDispatchResult(skipped=True)

    subscriptions = active_store.list_push_subscriptions()
    if not subscriptions:
        return PushDispatchResult(sent=0, failed=0, pruned=0, skipped=False)

    payload_json = json.dumps(
        {
            "title": title,
            "body": _truncate_body(body),
            "task_id": task_id,
            "badge_count": max(0, int(badge_count)),
            "url": url or f"/?nudge={task_id}",
        },
        ensure_ascii=False,
    )

    sent = 0
    failed = 0
    pruned = 0
    now_iso = to_iso(utc_now())

    for sub in subscriptions:
        sub_info = {
            "endpoint": sub.endpoint,
            "keys": {
                "p256dh": sub.p256dh,
                "auth": sub.auth,
            },
        }
        try:
            await asyncio.to_thread(
                _send_single_webpush,
                sub_info,
                payload_json,
                active_settings.vapid_private_key,
                active_settings.vapid_claims_sub,
            )
            active_store.mark_push_subscription_success(sub.endpoint, now_iso)
            sent += 1
        except WebPushException as exc:
            status_code = _extract_webpush_status_code(exc)
            if status_code in (404, 410):
                active_store.delete_push_subscription(sub.endpoint)
                pruned += 1
                logger.info(
                    "Pruned expired Web Push subscription (HTTP %s): %s",
                    status_code,
                    sub.endpoint[:60],
                )
            else:
                failed += 1
                logger.warning(
                    "Web Push send failed (status=%s): %s",
                    status_code,
                    exc,
                )
        except Exception as exc:
            failed += 1
            logger.warning("Unexpected Web Push send error: %s", exc)

    return PushDispatchResult(sent=sent, failed=failed, pruned=pruned, skipped=False)


async def run_scheduler_tick(
    store: SQLiteStore,
    settings: Settings,
    *,
    now: datetime | None = None,
    voice_pack: str = "deadpan_en",
) -> int:
    """Single poll tick of the persistent nudge scheduler. Returns count of tasks pushed."""
    if not settings.push_enabled:
        return 0

    subscriptions = store.list_push_subscriptions()
    if not subscriptions:
        return 0

    ref_now = now or utc_now()
    if ref_now.tzinfo is None:
        ref_now = ref_now.replace(tzinfo=timezone.utc)
    else:
        ref_now = ref_now.astimezone(timezone.utc)

    demo_chase = store.get_demo_chase_enabled()
    open_tasks = store.list_tasks(status="open", ordered=True, now=ref_now)
    eligible = [
        task
        for task in open_tasks
        if is_task_eligible_for_push(
            task,
            now=ref_now,
            demo_chase_enabled=demo_chase,
        )
    ]
    if not eligible:
        return 0

    badge_count = sum(
        1
        for t in open_tasks
        if t.carousel_state != "muted" and is_task_nudge_window_reached(t, ref_now)
    )
    badge_count = max(1, badge_count)
    now_iso = to_iso(ref_now)

    pushed_tasks = 0
    for task in eligible:
        title, body = build_push_copy(task, voice_pack=voice_pack)
        result = await send_push_to_all(
            title=title,
            body=body,
            task_id=task.id,
            badge_count=badge_count,
            url=f"/?nudge={task.id}",
            store=store,
            settings=settings,
        )
        if result.sent > 0 or not result.skipped:
            store.mark_task_pushed(task.id, now_iso)
            pushed_tasks += 1

    return pushed_tasks


async def push_scheduler_loop(
    store: SQLiteStore,
    settings: Settings,
    *,
    interval_seconds: float = POLL_INTERVAL_SECONDS,
) -> None:
    """Background loop polling SQLite for overdue/escalated tasks every 15 seconds."""
    logger.info("Web Push scheduler started (poll interval: %.0fs).", interval_seconds)
    try:
        while True:
            try:
                await run_scheduler_tick(store, settings)
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("Error during Web Push scheduler tick.")
            await asyncio.sleep(interval_seconds)
    except asyncio.CancelledError:
        logger.info("Web Push scheduler stopped.")
        raise
