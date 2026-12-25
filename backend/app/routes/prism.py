"""Sarvam Prism excuse evaluation and deterministic safety gate route."""

from __future__ import annotations

from fastapi import APIRouter, Depends

from app.dependencies import get_prism_service
from app.schemas import PrismEvaluateRequest, PrismEvaluateResponse
from app.services.prism import PrismService

router = APIRouter(prefix="/api/prism", tags=["prism"])


@router.post("/evaluate", response_model=PrismEvaluateResponse)
async def evaluate_excuse(
    req: PrismEvaluateRequest,
    service: PrismService = Depends(get_prism_service),
) -> PrismEvaluateResponse:
    """Run 3-question Sarvam Prism batch and enforce the 0.35 distress safety floor."""
    return await service.evaluate_excuse(req)
