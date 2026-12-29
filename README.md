# Minder

Voice-first AI reminder and accountability PWA built with React + TypeScript + Zustand and FastAPI + SQLite, powered by Sarvam AI (`bulbul:v4-pro`, `sarvam-prism`, `sarvam-105b-conversations`, `saaras:v4`, `mayura:v1`).

## Fly.io Deployment

Minder deploys as a single-origin Docker app on Fly.io (`fly.toml`) with a persistent `/data` volume for SQLite (`minder.db`) and Bulbul TTS audio caching (`tts_cache`), running a single always-on Uvicorn worker (`--workers 1`) so SQLite WAL and `push_scheduler.py` stay consistent with 0ms cold starts.

```bash
# 1. Create the Fly app (edit `app` in fly.toml if "minder-app" is taken)
fly apps create minder-app

# 2. Set secrets (replace placeholders with real values)
fly secrets set \
  SARVAM_API_KEY="<your-sarvam-key>" \
  AI_GATEWAY_API_KEY="<your-ai-gateway-key>" \
  VAPID_PUBLIC_KEY="<your-vapid-public-key>" \
  VAPID_PRIVATE_KEY="<your-vapid-private-key>" \
  VAPID_CLAIMS_SUB="mailto:you@example.com"

# 3. Deploy (automatically provisions the `minder_data` 1GB volume in primary_region)
fly deploy
```

## Local Development

```bash
# Backend (port 8000)
cd backend
uv run uvicorn app.main:app --reload

# Frontend (port 5173, proxies /api to localhost:8000)
cd frontend
npm run dev
```
