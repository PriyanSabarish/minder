# Stage 1: Build Vite React TypeScript PWA
FROM node:22-slim AS frontend-builder

WORKDIR /build/frontend

COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci

COPY frontend/ ./
RUN npm run build


# Stage 2: FastAPI + Uvicorn serving API & built frontend/dist on Fly.io (persistent /data, port 8000)
FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    UV_PYTHON_PREFERENCE=only-system \
    UV_LINK_MODE=copy \
    HOME=/home/user

COPY --from=ghcr.io/astral-sh/uv:0.11.0 /uv /usr/local/bin/uv

RUN useradd -m -u 1000 user

WORKDIR /app/backend

COPY backend/pyproject.toml backend/uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project

COPY backend/app ./app
COPY --from=frontend-builder /build/frontend/dist /app/frontend/dist

RUN mkdir -p /data/tts_cache \
    && chown -R 1000:1000 /app /data

WORKDIR /app/backend

ENV PORT=8000 \
    DATABASE_PATH=/data/minder.db \
    TTS_CACHE_DIR=/data/tts_cache \
    FRONTEND_DIST_DIR=/app/frontend/dist

EXPOSE 8000

# Fly Volumes mount /data as root:root at runtime; fix ownership on boot and exec uvicorn as uid 1000
# so PID 1 receives SIGTERM directly (clean SQLite WAL shutdown + single push_scheduler.py worker).
CMD ["sh", "-c", "DB_DIR=\"$(dirname \"${DATABASE_PATH:-/data/minder.db}\")\"; CACHE_DIR=\"${TTS_CACHE_DIR:-/data/tts_cache}\"; mkdir -p \"$DB_DIR\" \"$CACHE_DIR\"; if [ \"$(id -u)\" = \"0\" ]; then chown -R 1000:1000 \"$DB_DIR\" \"$CACHE_DIR\" && exec setpriv --reuid=1000 --regid=1000 --clear-groups -- /app/backend/.venv/bin/uvicorn app.main:app --host 0.0.0.0 --port \"${PORT:-8000}\" --workers 1 --proxy-headers --forwarded-allow-ips='*'; else exec /app/backend/.venv/bin/uvicorn app.main:app --host 0.0.0.0 --port \"${PORT:-8000}\" --workers 1 --proxy-headers --forwarded-allow-ips='*'; fi"]
