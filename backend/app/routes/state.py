"""SQLite state routes: tasks CRUD, outcome logs, live Insights, and Beta Tester feedback."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import PlainTextResponse

from app.dependencies import get_store
from app.schemas import (
    FeedbackCreate,
    FeedbackRecord,
    InsightsSummary,
    OutcomeCreate,
    OutcomeRecord,
    TaskCreate,
    TaskRecord,
    TaskStatus,
    TaskUpdate,
)
from app.services.store import SQLiteStore

router = APIRouter(prefix="/api", tags=["state"])


# -- Tasks ------------------------------------------------------------------


@router.get("/tasks", response_model=list[TaskRecord])
async def list_tasks(
    status: TaskStatus | None = Query(default=None),
    ordered: bool = Query(default=True),
    store: SQLiteStore = Depends(get_store),
) -> list[TaskRecord]:
    return store.list_tasks(status=status, ordered=ordered)


@router.post("/tasks", response_model=TaskRecord, status_code=201)
async def create_task(
    payload: TaskCreate,
    store: SQLiteStore = Depends(get_store),
) -> TaskRecord:
    return store.create_task(payload)


@router.post("/tasks/reset", response_model=list[TaskRecord])
async def reset_demo_tasks(
    store: SQLiteStore = Depends(get_store),
) -> list[TaskRecord]:
    """Reset tasks to live local-offset demo seed items anchored to current wall-clock time."""
    return store.reset_demo_tasks()


@router.get("/tasks/{task_id}", response_model=TaskRecord)
async def get_task(
    task_id: str,
    store: SQLiteStore = Depends(get_store),
) -> TaskRecord:
    task = store.get_task(task_id)
    if task is None:
        raise HTTPException(status_code=404, detail=f"Task '{task_id}' not found.")
    return task


@router.patch("/tasks/{task_id}", response_model=TaskRecord)
async def update_task(
    task_id: str,
    patch: TaskUpdate,
    store: SQLiteStore = Depends(get_store),
) -> TaskRecord:
    task = store.update_task(task_id, patch)
    if task is None:
        raise HTTPException(status_code=404, detail=f"Task '{task_id}' not found.")
    return task


@router.delete("/tasks/{task_id}")
async def delete_task(
    task_id: str,
    store: SQLiteStore = Depends(get_store),
) -> dict[str, object]:
    deleted = store.delete_task(task_id)
    if not deleted:
        raise HTTPException(status_code=404, detail=f"Task '{task_id}' not found.")
    return {"deleted": True, "id": task_id}


# -- Outcome Events & Live Insights ----------------------------------------


@router.post("/outcomes", response_model=OutcomeRecord, status_code=201)
async def log_outcome(
    payload: OutcomeCreate,
    store: SQLiteStore = Depends(get_store),
) -> OutcomeRecord:
    return store.log_outcome(payload)


@router.get("/outcomes", response_model=list[OutcomeRecord])
async def list_outcomes(
    limit: int = Query(default=50, ge=1, le=500),
    store: SQLiteStore = Depends(get_store),
) -> list[OutcomeRecord]:
    return store.list_outcomes(limit=limit)


@router.get("/insights", response_model=InsightsSummary)
async def get_insights(
    store: SQLiteStore = Depends(get_store),
) -> InsightsSummary:
    return store.compute_insights()


# -- Beta Tester Clip Feedback & Markdown Export ----------------------------


@router.post("/feedback", response_model=FeedbackRecord, status_code=201)
async def create_feedback(
    payload: FeedbackCreate,
    store: SQLiteStore = Depends(get_store),
) -> FeedbackRecord:
    return store.create_feedback(payload)


@router.get("/feedback", response_model=list[FeedbackRecord])
async def list_feedback(
    store: SQLiteStore = Depends(get_store),
) -> list[FeedbackRecord]:
    return store.list_feedback()


@router.get("/feedback/export", response_class=PlainTextResponse)
async def export_feedback(
    store: SQLiteStore = Depends(get_store),
) -> PlainTextResponse:
    markdown = store.export_feedback_markdown()
    return PlainTextResponse(
        content=markdown,
        media_type="text/markdown; charset=utf-8",
        headers={
            "Content-Disposition": 'attachment; filename="BULBUL_V4_PRO_FEEDBACK.md"'
        },
    )
