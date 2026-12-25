"""FastAPI application entrypoint wiring all 5 Sarvam products, SQLite state,
health checks, and static frontend/dist PWA serving.
"""

from __future__ import annotations

from pathlib import Path

from fastapi import Depends, FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from app.config import Settings, get_settings
from app.errors import SarvamUpstreamError, sarvam_error_handler
from app.routes import ai, prism, state, stt, tts
from app.schemas import (
    BULBUL_MODEL,
    CHAT_MODEL,
    MAYURA_MODEL,
    PRISM_MODEL,
    SAARAS_MODEL,
    HealthResponse,
)


def create_app(settings: Settings | None = None) -> FastAPI:
    active_settings = settings or get_settings()

    app = FastAPI(
        title="Roast Reminder API",
        version="0.1.0",
        description=(
            "Multi-product Sarvam AI backend powering Roast Reminder "
            "(bulbul:v4-pro, sarvam-prism, sarvam-105b-conversations, saaras:v4, mayura:v1)."
        ),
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
            return FileResponse(candidate)
        return FileResponse(index_html)


app = create_app()
