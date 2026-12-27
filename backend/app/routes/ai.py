"""Sarvam 105B Conversational routes: roast writer, smallest step, and NL reminder parser."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException

from app.dependencies import get_store, get_writer_service
from app.schemas import (
    ParseReminderRequest,
    ParseReminderResponse,
    RoastRequest,
    RoastResponse,
    StepRequest,
    StepResponse,
)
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
