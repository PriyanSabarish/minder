# Minder

**Live Demo:** **[https://minder-roast.fly.dev/](https://minder-roast.fly.dev/)** · **Health Check:** [`/api/health`](https://minder-roast.fly.dev/api/health)

Growing up, we didn't need reminder apps—we had Mom nudging us from the kitchen and friends checking in before class. **Minder** brings that feeling back, turning cold, easy-to-snooze alerts into a more humane, voice-first accountability PWA. Built with **Sarvam AI**, it stays calm when you're on track, hits you with a playful roast when you dodge, and switches to a gentle check-in when you're burned out—crafted for Indian languages, starting with **Tamil (Tanglish)** and **Hindi (Hinglish)**.

---

## Key Features

* **Voice-First Indian Accountability:** Powered by **Sarvam AI** (**Bulbul v4 Pro** expressive TTS, **Saaras v4** STT, **Sarvam Prism** tone/safety guardrails, **Sarvam 105B**, and **Mayura v1**).
* **Dual-Track Indic Language Support:** Clean Romanized Tanglish/Hinglish on screen paired with native Tamil/Devanagari script fed to Bulbul v4 Pro for natural pronunciation.
* **Adaptive Emotional States:** Automatically shifts between **Calm**, **Cheeky** (escalation on snoozes/excuses), and a **Gentle** safety floor (`Tele-MANAS · 14416`) when burnout or distress is detected.
* **iOS & Mobile Web Push:** Real background push scheduler (`push_scheduler.py`) with lock-screen notifications and deep-link landing directly into the active task card.
* **Desktop Demo Harness:** On desktop viewports, Minder opens with an interactive **Demo Harness** panel on the left (for triggering nudges, inspecting Prism/writer telemetry, and testing voices/tags) right alongside the phone UI—and it can be **toggled off** anytime for a clean standalone view.

---

## Tech Stack

* **Frontend:** React + TypeScript + Vite PWA (`frontend/`) with a pure, framework-free core (`frontend/src/core/`)
* **Backend:** Python 3.12 + FastAPI + Uvicorn + SQLite (`backend/`), managed with `uv`
* **AI & Voice:** Sarvam AI (`SARVAM_API_KEY`) + optional Vercel AI Gateway roast writer (`AI_GATEWAY_API_KEY`, falls back cleanly to Sarvam 105B when unset)
* **Deployment:** Single-origin multi-stage `Dockerfile` (FastAPI serves `frontend/dist`, `manifest.json`, and `sw.js` on one HTTPS origin) + Fly.io (`fly.toml`)

---

## Desktop Demo Harness

When you open **[https://minder-roast.fly.dev/](https://minder-roast.fly.dev/)** on a **desktop browser**, the app opens in a split workspace with the **Demo Harness on the left** and the interactive phone UI on the right.

* Use the left harness to fire instant demo nudges, inspect live Sarvam Prism & writer logs, and tweak voice/tag settings without waiting for real timers.
* **Want a clean view?** You can **turn off / hide the Demo Harness** using the harness toggle control in the interface (or open Minder on a mobile viewport / installed PWA, where it automatically renders only the full-screen phone experience).

---

## Installing as a PWA & Enabling Notifications (iOS / iPhone)

iOS Safari requires a web app to be installed to the Home Screen before it can receive Web Push notifications.

1. Open **[https://minder-roast.fly.dev/](https://minder-roast.fly.dev/)** in **Safari** on your iPhone.
2. Tap the **Share** button (square with upward arrow) at the bottom of Safari.
3. Scroll down and tap **Add to Home Screen**.
4. Make sure **Open as Web App** is switched **ON**, then tap **Add**.
5. **Launch Minder from the new Home Screen icon** *(important: do not enable notifications from inside the Safari browser tab)*.
6. Inside the installed Minder app, go to **Settings → Enable Notifications**.
7. Tap **Allow** when iOS prompts for notification permission.

Once enabled, Minder can send scheduled and overdue nudges directly to your lock screen, and tapping a notification opens straight into that task card.

---

## Local Setup & Running

### Prerequisites

* **Node.js** `20+` (or `22+`) and `npm`
* **Python** `3.12+` and **[`uv`](https://docs.astral.sh/uv/)**
* A **Sarvam AI API key** (`SARVAM_API_KEY`)

### 1. Clone the repository

```bash
git clone <your-repo-url>
cd minder
```

### 2. Configure backend environment variables

Copy the example environment file and fill in your keys:

```bash
cp backend/.env.example backend/.env
```

Key environment variables (`backend/.env`):

| Variable | Required | Description |
| :--- | :--- | :--- |
| `SARVAM_API_KEY` | **Yes** | Powers Bulbul v4 Pro TTS, Saaras v4 STT, Sarvam Prism, Sarvam 105B, and Mayura v1 |
| `AI_GATEWAY_API_KEY` | Optional | Vercel AI Gateway key for the roast writer (falls back to Sarvam 105B if unset) |
| `ROAST_WRITER_MODEL` | Optional | Primary roast writer model (default: `anthropic/claude-sonnet-5`) |
| `ROAST_WRITER_TANGLISH_MODEL` | Optional | Optional model override for Tanglish roasts (e.g., `google/gemini-3.8-flash`) |
| `VAPID_PUBLIC_KEY` | Optional | Web Push VAPID public key (required with private key to enable push notifications) |
| `VAPID_PRIVATE_KEY` | Optional | Web Push VAPID private key |
| `VAPID_CLAIMS_SUB` | Optional | Contact `mailto:` URI for Web Push claims (default: `mailto:minder@local.dev`) |
| `DATABASE_PATH` | Optional | SQLite database path (default: `backend/data/roast_reminder.db`) |
| `TTS_CACHE_DIR` | Optional | Disk cache directory for Bulbul WAV audio (default: `backend/audio_cache`) |

### 3. Install dependencies & run the backend

```bash
cd backend
uv sync
uv run uvicorn app.main:app --reload --host 0.0.0.0 --port 8000 --workers 1
```

> **Note:** Always run with `--workers 1` so SQLite stays lock-free and `push_scheduler.py` only runs a single background loop.

### 4. Install dependencies & run the frontend

In a second terminal:

```bash
cd frontend
npm install
npm run dev
```

Open the local Vite URL (typically `http://localhost:5173`) in your browser.

---

## Running Tests & Checks

```bash
# Verify pure frontend core (zero DOM/browser imports)
npm --prefix frontend run check:core

# Production frontend build check
npm --prefix frontend run build

# Backend unit test suite
uv --directory backend run pytest tests/test_unit.py
```

---

## Production Deployment (Fly.io)

Minder ships with a single-origin multi-stage `Dockerfile` and `fly.toml` configured for zero cold-start (`min_machines_running = 1`, `auto_stop_machines = "off"`) and a persistent 1GB `/data` volume for SQLite and the Bulbul TTS cache.

```bash
# 1. Authenticate & create the app (match `app = "minder-roast"` and `primary_region` in fly.toml)
fly auth login
fly apps create minder-roast

# 2. Create a 1GB persistent volume (Singapore `sin` for low latency to India & Sarvam AI)
fly volumes create minder_data --region sin --size 1

# 3. Set runtime secrets
fly secrets set \
  SARVAM_API_KEY="..." \
  AI_GATEWAY_API_KEY="..." \
  VAPID_PUBLIC_KEY="..." \
  VAPID_PRIVATE_KEY="..." \
  VAPID_CLAIMS_SUB="mailto:you@example.com"

# 4. Deploy strictly as 1 always-on machine (--ha=false avoids duplicate push schedulers)
fly deploy --ha=false
```

Verify the live deployment at **[https://minder-roast.fly.dev/api/health](https://minder-roast.fly.dev/api/health)**.