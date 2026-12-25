"""Sarvam 105B Conversational routes: roast writer, smallest step, and NL reminder parser."""

from __future__ import annotations

from fastapi import APIRouter, Depends

from app.dependencies import get_writer_service
from app.schemas import (
    ParseReminderRequest,
    ParseReminderResponse,
    RoastRequest,
    RoastResponse,
    StepRequest,
    StepResponse,
)
from app.services.writer import WriterService

router = APIRouter(prefix="/api", tags=["ai"])


@router.post("/roast", response_model=RoastResponse)
async def create_roast(
    req: RoastRequest,
    service: WriterService = Depends(get_writer_service),
) -> RoastResponse:
    """Generate a history-aware, 12-tag-validated spoken reminder script (<=350 chars)."""
    return await service.generate_roast(req)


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
    return await service.parse_reminder(req)
