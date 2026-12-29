"""Web Push API routes for iOS PWA subscriptions, chase mode, cold-launch recovery, and live tests."""

from __future__ import annotations

import asyncio
import logging

from fastapi import APIRouter, Depends, HTTPException, Request

from app.config import Settings, get_settings
from app.dependencies import get_store
from app.schemas import (
    PushChaseModeRequest,
    PushChaseModeResponse,
    PushOkResponse,
    PushPendingNudgeResponse,
    PushSubscribeRequest,
    PushTestRequest,
    PushTestResponse,
    PushUnsubscribeRequest,
    PushVapidPublicKeyResponse,
    TaskRecord,
)
from app.services.push_scheduler import (
    build_push_copy,
    is_task_nudge_window_reached,
    send_push_to_all,
)
from app.services.store import SQLiteStore, to_iso, utc_now

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/push", tags=["push"])


@router.get("/vapid-public-key", response_model=PushVapidPublicKeyResponse)
async def get_vapid_public_key(
    cfg: Settings = Depends(get_settings),
    store: SQLiteStore = Depends(get_store),
) -> PushVapidPublicKeyResponse:
    subs = store.list_push_subscriptions()
    return PushVapidPublicKeyResponse(
        public_key=cfg.vapid_public_key if cfg.push_enabled else None,
        enabled=cfg.push_enabled,
        demo_chase_enabled=store.get_demo_chase_enabled(),
        subscription_count=len(subs),
    )


@router.post("/subscribe", response_model=PushOkResponse)
async def subscribe_push(
    payload: PushSubscribeRequest,
    request: Request,
    store: SQLiteStore = Depends(get_store),
) -> PushOkResponse:
    ua = payload.user_agent or request.headers.get("user-agent", "")
    store.upsert_push_subscription(
        endpoint=payload.endpoint,
        p256dh=payload.keys.p256dh,
        auth=payload.keys.auth,
        user_agent=ua,
    )
    return PushOkResponse(ok=True)


@router.delete("/subscribe", response_model=PushOkResponse)
async def unsubscribe_push(
    payload: PushUnsubscribeRequest,
    store: SQLiteStore = Depends(get_store),
) -> PushOkResponse:
    store.delete_push_subscription(payload.endpoint)
    return PushOkResponse(ok=True)


@router.get("/pending-nudge", response_model=PushPendingNudgeResponse)
async def get_pending_nudge(
    store: SQLiteStore = Depends(get_store),
) -> PushPendingNudgeResponse:
    task_id, created_at = store.get_pending_nudge(max_age_minutes=30)
    return PushPendingNudgeResponse(task_id=task_id, created_at=created_at)


@router.post("/pending-nudge/ack", response_model=PushOkResponse)
async def ack_pending_nudge(
    store: SQLiteStore = Depends(get_store),
) -> PushOkResponse:
    store.clear_pending_nudge()
    return PushOkResponse(ok=True)


@router.post("/chase-mode", response_model=PushChaseModeResponse)
async def set_chase_mode(
    payload: PushChaseModeRequest,
    store: SQLiteStore = Depends(get_store),
) -> PushChaseModeResponse:
    updated = store.set_demo_chase_enabled(payload.enabled)
    return PushChaseModeResponse(ok=True, demo_chase_enabled=updated)


@router.post("/test", response_model=PushTestResponse)
async def send_test_push(
    payload: PushTestRequest,
    request: Request,
    cfg: Settings = Depends(get_settings),
    store: SQLiteStore = Depends(get_store),
) -> PushTestResponse:
    if not cfg.push_enabled:
        raise HTTPException(
            status_code=503,
            detail="Web Push is not configured on the server (missing VAPID keys).",
        )

    subs = store.list_push_subscriptions()
    if len(subs) == 0:
        raise HTTPException(
            status_code=400,
            detail="No active push subscriptions found. Enable Mom Nudges on this device first.",
        )

    clamped_delay = max(0, min(15, int(payload.delay_seconds)))

    target_task: TaskRecord | None = None
    if payload.task_id:
        target_task = store.get_task(payload.task_id)
        if target_task is None:
            raise HTTPException(
                status_code=404,
                detail=f"Task '{payload.task_id}' not found.",
            )
    else:
        open_tasks = store.list_tasks(status="open", ordered=True)
        target_task = open_tasks[0] if open_tasks else None

    if target_task is not None:
        resolved_task_id = target_task.id
        title, body = build_push_copy(target_task)
    else:
        resolved_task_id = "demo-nudge"
        title = "Minder · Live test"
        body = "Lock-screen nudge check. Tap to open Minder."

    ref_now = utc_now()
    open_tasks_now = store.list_tasks(status="open", ordered=False)
    badge_count = max(
        1,
        sum(
            1
            for t in open_tasks_now
            if t.carousel_state != "muted" and is_task_nudge_window_reached(t, ref_now)
        ),
    )

    async def _fire_delayed() -> None:
        try:
            if clamped_delay > 0:
                await asyncio.sleep(clamped_delay)
            # Only stamp pending_nudge_task_id when the delayed push actually fires
            # (inside send_push_to_all) so the user's current foreground session
            # does not accidentally consume it during the countdown.
            await send_push_to_all(
                title=title,
                body=body,
                task_id=resolved_task_id,
                badge_count=badge_count,
                url=f"/?nudge={resolved_task_id}",
                store=store,
                settings=cfg,
            )
            if target_task is not None:
                store.mark_task_pushed(target_task.id, to_iso(utc_now()))
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("Failed to send delayed test push.")

    bg_tasks: set[asyncio.Task[None]] = getattr(request.app.state, "push_bg_tasks", None)
    if bg_tasks is None:
        bg_tasks = set()
        request.app.state.push_bg_tasks = bg_tasks

    task_handle = asyncio.create_task(_fire_delayed())
    bg_tasks.add(task_handle)
    task_handle.add_done_callback(bg_tasks.discard)

    return PushTestResponse(
        ok=True,
        scheduled=True,
        task_id=resolved_task_id,
        delay_seconds=clamped_delay,
        subscription_count=len(subs),
        detail=(
            f"Push scheduled in {clamped_delay}s."
            if clamped_delay > 0
            else "Push dispatched."
        ),
    )
