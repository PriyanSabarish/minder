"""Application configuration and environment loading."""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from functools import lru_cache
from pathlib import Path

from dotenv import load_dotenv

BACKEND_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = BACKEND_DIR.parent

# Load backend/.env without clobbering explicit process env overrides (e.g. in tests)
load_dotenv(BACKEND_DIR / ".env", override=False)


def _parse_bool(value: str | None, default: bool) -> bool:
    if value is None:
        return default
    return value.strip().lower() in {"1", "true", "yes", "on"}


@dataclass(frozen=True)
class Settings:
    sarvam_api_key: str = field(
        default_factory=lambda: os.getenv("SARVAM_API_KEY", "").strip()
    )
    sarvam_base_url: str = field(
        default_factory=lambda: os.getenv(
            "SARVAM_BASE_URL", "https://api.sarvam.ai"
        ).rstrip("/")
    )
    bulbul_timeout_seconds: float = field(
        default_factory=lambda: float(os.getenv("BULBUL_TIMEOUT_SECONDS", "90.0"))
    )
    prism_timeout_seconds: float = field(
        default_factory=lambda: float(os.getenv("PRISM_TIMEOUT_SECONDS", "60.0"))
    )
    chat_timeout_seconds: float = field(
        default_factory=lambda: float(os.getenv("CHAT_TIMEOUT_SECONDS", "60.0"))
    )
    speech_timeout_seconds: float = field(
        default_factory=lambda: float(os.getenv("SPEECH_TIMEOUT_SECONDS", "60.0"))
    )
    # Verified enabled in Phase 0 live smoke probe (HTTP 200, audio/mpeg, ~646ms TTFB)
    streaming_enabled: bool = field(
        default_factory=lambda: _parse_bool(
            os.getenv("BULBUL_STREAMING_ENABLED"), default=True
        )
    )
    distress_floor_threshold: float = 0.35
    audio_cache_dir: Path = field(
        default_factory=lambda: Path(
            os.getenv("AUDIO_CACHE_DIR", str(BACKEND_DIR / "audio_cache"))
        )
    )
    sqlite_db_path: Path = field(
        default_factory=lambda: Path(
            os.getenv("SQLITE_DB_PATH", str(BACKEND_DIR / "data" / "roast_reminder.db"))
        )
    )
    frontend_dist_dir: Path = field(
        default_factory=lambda: Path(
            os.getenv("FRONTEND_DIST_DIR", str(REPO_ROOT / "frontend" / "dist"))
        )
    )
    cors_origins: tuple[str, ...] = (
        "http://localhost:5173",
        "http://127.0.0.1:5173",
        "http://localhost:4173",
        "http://127.0.0.1:4173",
    )

    @property
    def sarvam_key_configured(self) -> bool:
        return bool(self.sarvam_api_key)


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    settings = Settings()
    settings.audio_cache_dir.mkdir(parents=True, exist_ok=True)
    settings.sqlite_db_path.parent.mkdir(parents=True, exist_ok=True)
    return settings
