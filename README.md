# SlideSync

Real-time, room-isolated PDF slide broadcast app built with **React (Vite) + FastAPI + MongoDB Atlas + Azure Blob Storage**.

## Features
- **10 predefined admin accounts** (no signup/register endpoint)
- **Shared PDF library** visible to all admins
- **Permanent `room_code` + QR code** per admin
- **Closed-room protection:** PDF SAS URLs are never returned when a room is closed
- **Read-only mobile landscape viewer:** zero buttons after a single tap, Android fullscreen orientation lock, iOS CSS 90° rotate fallback, Wake Lock API
- **60+ viewers per room:** non-blocking WebSocket broadcasts with automatic reconnect

## Project Structure
```text
slidesync/
├── backend/    # FastAPI, MongoDB (PyMongo Async), Azure Blob SAS, WebSockets
└── frontend/   # React + Vite, react-pdf, qrcode.react, html5-qrcode
```

## 1. Backend Setup
1. Copy `backend/.env.example` to `backend/.env` and paste your `MONGO_URI`, `JWT_SECRET`, and `AZURE_STORAGE_CONNECTION_STRING`.
   - Generate `JWT_SECRET`:
     ```bash
     python -c "import secrets; print(secrets.token_urlsafe(32))"
     ```
2. Edit `backend/seed_admins.json` (gitignored) with your real 10 usernames, strong passwords, and fixed room codes.
3. Install dependencies, seed MongoDB once, and run:
   ```bash
   cd backend
   python -m venv .venv
   .venv\Scripts\activate
   pip install -r requirements.txt
   python seed.py
   uvicorn app.main:app --reload --port 8000
   ```

## 2. Frontend Setup
```bash
cd frontend
npm install
npm run dev
```
Open `http://localhost:5173`.

*(Optional)* Copy `frontend/.env.example` to `frontend/.env` and set `VITE_API_URL` when pointing to a deployed backend.

## 3. Azure Deployment
- **Backend:** Deploy `backend/` (`Dockerfile`) to **Azure Container Apps** (Consumption plan) with environment variables from `backend/.env`.
- **Frontend:** Deploy `frontend/` to **Azure Static Web Apps** (Free tier) via GitHub Actions with `VITE_API_URL` set to your Container App HTTPS URL.
- **CORS:** Add your live Azure Static Web Apps URL to both `CORS_ORIGINS` (backend env) and **Azure Storage Account → Resource sharing (CORS)** (`GET`, `HEAD`, `OPTIONS`).
