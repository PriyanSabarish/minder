"""Sarvam 105B Conversational routes: roast writer, smallest step, NL reminder parser,
and hands-free Living Card nudge reply classifier.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException

from app.dependencies import get_prism_service, get_store, get_writer_service
from app.schemas import (
    BriefingRequest,
    BriefingResponse,
    NudgeReplyRequest,
    NudgeReplyResponse,
    OutcomeCreate,
    ParseReminderRequest,
    ParseReminderResponse,
    RoastRequest,
    RoastResponse,
    StepRequest,
    StepResponse,
    TaskUpdate,
)
from app.services.prism import PrismService
from app.services.store import SQLiteStore
from app.services.writer import (
    PARSE_ABSTAIN_MESSAGE,
    WriterService,
    has_meaningful_transcript,
)

router = APIRouter(prefix="/api", tags=["ai"])


@router.post("/roast", response_model=RoastResponse)
async def create_roast(
    req: RoastRequest,
    service: WriterService = Depends(get_writer_service),
    store: SQLiteStore = Depends(get_store),
) -> RoastResponse:
    """Generate a history-aware, 12-tag-validated spoken reminder script (<=350 chars)."""
    effective_req = req
    if (
        req.receipt_book is None
        and req.roast_level != 0
        and req.tone_mode != "gentle"
    ):
        receipt_book = store.get_receipt_book(exclude_task_title=req.task)
        effective_req = req.model_copy(update={"receipt_book": receipt_book})
    return await service.generate_roast(effective_req)


@router.post("/briefing", response_model=BriefingResponse)
async def create_briefing(
    req: BriefingRequest,
    service: WriterService = Depends(get_writer_service),
    store: SQLiteStore = Depends(get_store),
) -> BriefingResponse:
    """Generate a hybrid flatmate greeting deck (3-5 pairs) + spoken carousel briefing."""
    effective_req = req
    if (
        req.top_excuse is None
        and not req.gentle_mode
        and req.voice_pack != "gentle_only"
    ):
        receipt_book = store.get_receipt_book()
        if receipt_book.top_excuse:
            effective_req = req.model_copy(
                update={"top_excuse": receipt_book.top_excuse}
            )
    return await service.generate_briefing(effective_req)


@router.post("/step", response_model=StepResponse)
async def create_smallest_step(
    req: StepRequest,
    service: WriterService = Depends(get_writer_service),
) -> StepResponse:
    """Generate a 60-second smallest first step + soft spoken script for 'Too much'."""
    return await service.generate_step(req)


@router.post("/parse", response_model=ParseReminderResponse)
async def parse_reminder(
    req: ParseReminderRequest,
    service: WriterService = Depends(get_writer_service),
) -> ParseReminderResponse:
    """Parse a natural-language spoken or typed reminder into structured task fields."""
    if not has_meaningful_transcript(req.text):
        raise HTTPException(status_code=422, detail=PARSE_ABSTAIN_MESSAGE)
    result = await service.parse_reminder(req)
    if not result.understood or not result.title.strip():
        raise HTTPException(status_code=422, detail=PARSE_ABSTAIN_MESSAGE)
    return result


@router.post("/nudge-reply", response_model=NudgeReplyResponse)
async def reply_to_nudge(
    req: NudgeReplyRequest,
    writer: WriterService = Depends(get_writer_service),
    prism: PrismService = Depends(get_prism_service),
    store: SQLiteStore = Depends(get_store),
) -> NudgeReplyResponse:
    """Classify a 1-turn spoken Living Card reply, persist SQLite mutation, and return closer."""
    task = store.get_task(req.task_id)
    if task is None:
        raise HTTPException(status_code=404, detail=f"Task '{req.task_id}' not found.")

    reply = await writer.classify_and_reply_nudge(
        task=task,
        transcript=req.transcript,
        voice_pack=req.voice_pack,
        native_script=req.native_script,
        reference_iso=req.reference_iso,
        prism_service=prism,
    )

    updated_task = task
    if reply.action == "done":
        updated_task = store.update_task(task.id, TaskUpdate(status="done")) or task
        store.log_outcome(
            OutcomeCreate(
                task_id=task.id,
                task_title=task.title,
                event_type="done",
                excuse_text=req.transcript.strip() or None,
                action_taken="voice_reply_done",
                gentle_mode=updated_task.gentle_mode,
            )
        )
    elif reply.action == "reschedule":
        updated_task = (
            store.update_task(
                task.id,
                TaskUpdate(due_at=reply.new_due_iso, carousel_state="ask"),
            )
            or task
        )
        store.log_outcome(
            OutcomeCreate(
                task_id=task.id,
                task_title=task.title,
                event_type="reschedule",
                excuse_text=reply.excuse_logged or req.transcript.strip() or None,
                excuse_bucket="busy",
                action_taken=f"voice_reschedule_{reply.new_due_iso or 'later'}",
                gentle_mode=updated_task.gentle_mode,
                roast_level=0 if updated_task.gentle_mode else 1,
            )
        )
    elif reply.action == "excuse":
        next_snooze = min(99, task.snooze_count + 1)
        updated_task = (
            store.update_task(
                task.id,
                TaskUpdate(
                    due_at=reply.new_due_iso,
                    snooze_count=next_snooze,
                    carousel_state="ask",
                ),
            )
            or task
        )
        store.log_outcome(
            OutcomeCreate(
                task_id=task.id,
                task_title=task.title,
                event_type="snooze",
                excuse_text=reply.excuse_logged or req.transcript.strip() or None,
                excuse_bucket="later",
                action_taken=f"voice_excuse_snooze_{next_snooze}",
                gentle_mode=updated_task.gentle_mode,
                roast_level=0 if updated_task.gentle_mode else min(3, next_snooze),
            )
        )
        store.log_outcome(
            OutcomeCreate(
                task_id=task.id,
                task_title=task.title,
                event_type="excuse_reply",
                excuse_text=reply.excuse_logged or req.transcript.strip() or None,
                excuse_bucket="later",
                action_taken="voice_excuse_logged",
                gentle_mode=updated_task.gentle_mode,
                roast_level=0 if updated_task.gentle_mode else min(3, next_snooze),
            )
        )
    elif reply.action == "gentle":
        updated_task = (
            store.update_task(
                task.id,
                TaskUpdate(gentle_mode=True, carousel_state="gentle"),
            )
            or task
        )
        store.log_outcome(
            OutcomeCreate(
                task_id=task.id,
                task_title=task.title,
                event_type="gentle_pivot",
                excuse_text=None,
                excuse_bucket="not_okay",
                action_taken="voice_gentle_mode",
                gentle_mode=True,
                roast_level=0,
            )
        )
    # action == "unclear": zero task mutation

    return reply.model_copy(update={"updated_task": updated_task})
