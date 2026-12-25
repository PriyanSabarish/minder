"""FastAPI dependency providers for services and SQLite store."""

from __future__ import annotations

from functools import lru_cache

from app.config import Settings, get_settings
from app.services.bulbul import BulbulService
from app.services.prism import PrismService
from app.services.speech import SpeechService
from app.services.store import SQLiteStore
from app.services.writer import WriterService


@lru_cache(maxsize=1)
def get_bulbul_service() -> BulbulService:
    return BulbulService(get_settings())


@lru_cache(maxsize=1)
def get_prism_service() -> PrismService:
    return PrismService(get_settings())


@lru_cache(maxsize=1)
def get_writer_service() -> WriterService:
    return WriterService(get_settings())


@lru_cache(maxsize=1)
def get_speech_service() -> SpeechService:
    return SpeechService(get_settings())


@lru_cache(maxsize=1)
def get_store() -> SQLiteStore:
    settings: Settings = get_settings()
    return SQLiteStore(settings.sqlite_db_path)
