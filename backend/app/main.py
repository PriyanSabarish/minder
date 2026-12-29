"""FastAPI application entrypoint wiring all 5 Sarvam products, SQLite state,
health checks, and static frontend/dist PWA serving.
"""

from __future__ import annotations

import asyncio
import logging
from contextlib import asynccontextmanager
from pathlib import Path
from typing import AsyncIterator

from fastapi import Depends, FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from app.config import Settings, get_settings
from app.dependencies import get_store
from app.errors import SarvamUpstreamError, sarvam_error_handler
from app.routes import ai, prism, push, state, stt, tts
from app.schemas import (
    BULBUL_MODEL,
    CHAT_MODEL,
    MAYURA_MODEL,
    PRISM_MODEL,
    SAARAS_MODEL,
    HealthResponse,
)
from app.services.push_scheduler import push_scheduler_loop

logger = logging.getLogger(__name__)


def _configure_app_logging() -> None:
    """Ensure `app.*` INFO/WARNING logs print cleanly under uvicorn without duplicating pytest caplog."""
    app_logger = logging.getLogger("app")
    if app_logger.level == logging.NOTSET:
        app_logger.setLevel(logging.INFO)
    if not app_logger.handlers and not logging.getLogger().handlers:
        handler = logging.StreamHandler()
        handler.setFormatter(
            logging.Formatter("%(levelname)s:     %(name)s - %(message)s")
        )
        app_logger.addHandler(handler)


def create_app(
    settings: Settings | None = None,
    *,
    enable_scheduler: bool = True,
) -> FastAPI:
    _configure_app_logging()
    active_settings = settings or get_settings()

    @asynccontextmanager
    async def lifespan(application: FastAPI) -> AsyncIterator[None]:
        application.state.push_bg_tasks = set()
        resolved_settings = application.dependency_overrides.get(
            get_settings, lambda: active_settings
        )()
        resolved_store = application.dependency_overrides.get(
            get_store, get_store
        )()

        if not resolved_settings.push_enabled:
            logger.warning(
                "Web Push disabled: VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY not configured "
                "(run `uv run python scripts/generate_vapid.py` and add to backend/.env)."
            )

        scheduler_task: asyncio.Task[None] | None = None
        if enable_scheduler:
            scheduler_task = asyncio.create_task(
                push_scheduler_loop(resolved_store, resolved_settings)
            )
            application.state.push_scheduler_task = scheduler_task

        try:
            yield
        finally:
            if scheduler_task is not None:
                scheduler_task.cancel()
                try:
                    await scheduler_task
                except asyncio.CancelledError:
                    pass
            pending_bg: set[asyncio.Task[None]] = getattr(
                application.state, "push_bg_tasks", set()
            )
            for bg_task in list(pending_bg):
                bg_task.cancel()
            if pending_bg:
                await asyncio.gather(*pending_bg, return_exceptions=True)

    app = FastAPI(
        title="Roast Reminder API",
        version="0.1.0",
        description=(
            "Multi-product Sarvam AI backend powering Roast Reminder "
            "(bulbul:v4-pro, sarvam-prism, sarvam-105b-conversations, saaras:v4, mayura:v1)."
        ),
        lifespan=lifespan,
    )

    app.add_middleware(
        CORSMiddleware,
        allow_origins=list(active_settings.cors_origins),
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
        expose_headers=["x-tts-warnings", "Retry-After"],
    )

    app.add_exception_handler(SarvamUpstreamError, sarvam_error_handler)

    @app.get("/api/health", response_model=HealthResponse, tags=["health"])
    async def health_check(
        cfg: Settings = Depends(get_settings),
    ) -> HealthResponse:
        return HealthResponse(
            sarvam_key_configured=cfg.sarvam_key_configured,
            streaming_enabled=cfg.streaming_enabled,
            models={
                "tts": BULBUL_MODEL,
                "prism": PRISM_MODEL,
                "chat": CHAT_MODEL,
                "stt": SAARAS_MODEL,
                "translate": MAYURA_MODEL,
            },
        )

    app.include_router(tts.router)
    app.include_router(prism.router)
    app.include_router(ai.router)
    app.include_router(stt.router)
    app.include_router(state.router)
    app.include_router(push.router)

    _mount_frontend_dist(app, active_settings.frontend_dist_dir)

    return app


def _mount_frontend_dist(app: FastAPI, dist_dir: Path) -> None:
    """Serve Vite production bundle + SPA fallback when frontend/dist exists."""
    index_html = dist_dir / "index.html"
    if not dist_dir.is_dir() or not index_html.is_file():
        return

    assets_dir = dist_dir / "assets"
    if assets_dir.is_dir():
        app.mount("/assets", StaticFiles(directory=str(assets_dir)), name="assets")

    dist_root = dist_dir.resolve()

    @app.get("/", include_in_schema=False)
    async def serve_spa_root() -> FileResponse:
        return FileResponse(index_html)

    @app.get("/{full_path:path}", include_in_schema=False)
    async def serve_spa_fallback(full_path: str) -> FileResponse:
        if full_path.startswith("api/") or full_path == "api":
            raise HTTPException(status_code=404, detail="API endpoint not found.")
        candidate = (dist_root / full_path).resolve()
        if (
            candidate.is_file()
            and dist_root in candidate.parents
        ):
            if full_path == "sw.js":
                return FileResponse(
                    candidate,
                    media_type="application/javascript",
                    headers={
                        "Cache-Control": "no-cache, no-store, must-revalidate",
                        "Service-Worker-Allowed": "/",
                    },
                )
            if full_path in ("manifest.json", "manifest.webmanifest"):
                return FileResponse(
                    candidate,
                    media_type="application/manifest+json",
                    headers={"Cache-Control": "no-cache"},
                )
            return FileResponse(candidate)
        return FileResponse(index_html)


app = create_app()
