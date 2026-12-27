import asyncio
import time
from collections import defaultdict, deque
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from io import BytesIO
from typing import Any

from bson import ObjectId
from fastapi import (
    Depends,
    FastAPI,
    File,
    Form,
    HTTPException,
    Request,
    UploadFile,
    WebSocket,
    WebSocketDisconnect,
    status,
)
from fastapi.middleware.cors import CORSMiddleware
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel
from pypdf import PdfReader
from pypdf.errors import PdfReadError

from app.config import settings
from app.db import close_client, ensure_indexes, get_db
from app.security import create_access_token, decode_access_token, verify_password
from app.storage import delete_pdf, generate_read_url, upload_pdf
from app.ws_manager import manager

bearer_scheme = HTTPBearer(auto_error=False)

LOGIN_WINDOW_SECONDS = 60
LOGIN_MAX_ATTEMPTS = 10
UPLOAD_CHUNK_BYTES = 1024 * 1024  # 1 MB
_login_attempts: dict[str, deque[float]] = defaultdict(deque)


def _client_ip(request: Request) -> str:
    forwarded = request.headers.get("x-forwarded-for", "")
    if forwarded:
        return forwarded.split(",")[0].strip()
    return request.client.host if request.client else "unknown"


def _check_login_rate_limit(ip: str) -> None:
    now = time.monotonic()
    bucket = _login_attempts[ip]
    while bucket and now - bucket[0] > LOGIN_WINDOW_SECONDS:
        bucket.popleft()
    if len(bucket) >= LOGIN_MAX_ATTEMPTS:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Too many login attempts. Please wait a minute and try again.",
        )
    bucket.append(now)


def _count_pdf_pages(data: bytes) -> int:
    reader = PdfReader(BytesIO(data))
    return len(reader.pages)


@asynccontextmanager
async def lifespan(app: FastAPI):
    if settings.MONGO_URI:
        await ensure_indexes()
    yield
    await close_client()


app = FastAPI(title="SlideSync API", version="1.0.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.CORS_ORIGINS,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


class LoginRequest(BaseModel):
    username: str
    password: str


class StartRoomRequest(BaseModel):
    pdf_id: str


def _serialize_pdf(doc: dict[str, Any]) -> dict[str, Any]:
    created_at = doc.get("created_at")
    return {
        "id": str(doc["_id"]),
        "title": doc["title"],
        "total_pages": doc["total_pages"],
        "uploaded_by": doc["uploaded_by"],
        "created_at": created_at.isoformat() if isinstance(created_at, datetime) else str(created_at),
    }


async def get_current_admin(
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer_scheme),
) -> dict[str, Any]:
    if not credentials or credentials.scheme.lower() != "bearer":
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication required",
        )
    payload = decode_access_token(credentials.credentials)
    if not payload or not payload.get("sub"):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or expired token",
        )
    admin_id = payload["sub"]
    if not ObjectId.is_valid(admin_id):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid token subject",
        )
    db = get_db()
    admin = await db.admins.find_one({"_id": ObjectId(admin_id)})
    if not admin:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Admin account not found",
        )
    return admin


@app.get("/health")
async def health_check() -> dict[str, str]:
    return {"status": "ok"}


@app.post("/api/auth/login")
async def login(body: LoginRequest, request: Request) -> dict[str, Any]:
    _check_login_rate_limit(_client_ip(request))
    db = get_db()
    username = body.username.strip().lower()
    admin = await db.admins.find_one({"username": username})
    if not admin or not verify_password(body.password, admin["password_hash"]):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid username or password",
        )
    token = create_access_token(
        subject=str(admin["_id"]),
        username=admin["username"],
        room_code=admin["room_code"],
    )
    return {
        "access_token": token,
        "admin": {
            "username": admin["username"],
            "display_name": admin.get("display_name", admin["username"]),
            "room_code": admin["room_code"],
        },
    }


@app.get("/api/auth/me")
async def get_me(admin: dict[str, Any] = Depends(get_current_admin)) -> dict[str, Any]:
    room_code = admin["room_code"]
    is_live = bool(admin.get("is_live"))
    active_pdf_id = admin.get("active_pdf_id")
    active_session: dict[str, Any] | None = None

    if is_live and active_pdf_id:
        db = get_db()
        pdf = await db.pdfs.find_one({"_id": active_pdf_id})
        if pdf:
            active_session = {
                "pdf_id": str(pdf["_id"]),
                "title": pdf["title"],
                "total_pages": pdf["total_pages"],
                "current_page": admin.get("current_page", 1),
                "pdf_url": generate_read_url(pdf["blob_name"]),
            }
        else:
            is_live = False

    return {
        "username": admin["username"],
        "display_name": admin.get("display_name", admin["username"]),
        "room_code": room_code,
        "is_live": is_live,
        "viewer_count": manager.viewer_count(room_code),
        "active_session": active_session,
    }


@app.get("/api/pdfs")
async def list_pdfs(_: dict[str, Any] = Depends(get_current_admin)) -> list[dict[str, Any]]:
    db = get_db()
    cursor = db.pdfs.find().sort("created_at", -1)
    docs = await cursor.to_list(length=500)
    return [_serialize_pdf(doc) for doc in docs]


@app.post("/api/pdfs/upload", status_code=status.HTTP_201_CREATED)
async def upload_pdf_endpoint(
    request: Request,
    file: UploadFile = File(...),
    title: str | None = Form(default=None),
    admin: dict[str, Any] = Depends(get_current_admin),
) -> dict[str, Any]:
    filename = file.filename or ""
    if not filename.lower().endswith(".pdf"):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Only PDF files are allowed",
        )

    max_bytes = settings.MAX_UPLOAD_MB * 1024 * 1024
    chunks: list[bytes] = []
    total_size = 0
    while True:
        if await request.is_disconnected():
            raise HTTPException(status_code=499, detail="Upload cancelled")
        chunk = await file.read(UPLOAD_CHUNK_BYTES)
        if not chunk:
            break
        total_size += len(chunk)
        if total_size > max_bytes:
            raise HTTPException(
                status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                detail=f"File exceeds {settings.MAX_UPLOAD_MB} MB limit",
            )
        chunks.append(chunk)

    if total_size == 0:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Uploaded file is empty",
        )

    data = b"".join(chunks)

    try:
        total_pages = await asyncio.to_thread(_count_pdf_pages, data)
    except PdfReadError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid or corrupted PDF file",
        ) from exc

    if total_pages < 1:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="PDF must contain at least 1 page",
        )

    if await request.is_disconnected():
        raise HTTPException(status_code=499, detail="Upload cancelled")

    try:
        blob_name = await asyncio.to_thread(upload_pdf, data)
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"Storage upload failed: {exc}",
        ) from exc

    # If client cancelled while Blob upload was finishing, delete orphan blob and skip DB insert
    if await request.is_disconnected():
        try:
            await asyncio.to_thread(delete_pdf, blob_name)
        except Exception:
            pass
        raise HTTPException(status_code=499, detail="Upload cancelled")

    clean_title = (title or "").strip() or filename.rsplit(".", 1)[0]
    doc = {
        "title": clean_title,
        "blob_name": blob_name,
        "total_pages": total_pages,
        "uploaded_by": admin["username"],
        "created_at": datetime.now(timezone.utc),
    }

    db = get_db()
    try:
        result = await db.pdfs.insert_one(doc)
    except Exception as exc:
        try:
            await asyncio.to_thread(delete_pdf, blob_name)
        except Exception:
            pass
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to save PDF metadata",
        ) from exc

    doc["_id"] = result.inserted_id
    return _serialize_pdf(doc)


@app.delete("/api/pdfs/{pdf_id}")
async def delete_pdf_endpoint(
    pdf_id: str,
    _: dict[str, Any] = Depends(get_current_admin),
) -> dict[str, str]:
    if not ObjectId.is_valid(pdf_id):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid PDF ID")

    db = get_db()
    oid = ObjectId(pdf_id)
    pdf = await db.pdfs.find_one({"_id": oid})
    if not pdf:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="PDF not found")

    in_use = await db.admins.find_one({"is_live": True, "active_pdf_id": oid})
    if in_use:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"PDF is currently being presented in room {in_use['room_code']}",
        )

    try:
        await asyncio.to_thread(delete_pdf, pdf["blob_name"])
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"Storage delete failed: {exc}",
        ) from exc

    await db.pdfs.delete_one({"_id": oid})
    return {"status": "deleted"}


@app.post("/api/rooms/start")
async def start_room(
    body: StartRoomRequest,
    admin: dict[str, Any] = Depends(get_current_admin),
) -> dict[str, Any]:
    if not ObjectId.is_valid(body.pdf_id):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid PDF ID")

    db = get_db()
    pdf_oid = ObjectId(body.pdf_id)
    pdf = await db.pdfs.find_one({"_id": pdf_oid})
    if not pdf:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="PDF not found")

    await db.admins.update_one(
        {"_id": admin["_id"]},
        {
            "$set": {
                "is_live": True,
                "active_pdf_id": pdf_oid,
                "current_page": 1,
            }
        },
    )

    sas_url = generate_read_url(pdf["blob_name"])
    room_code = admin["room_code"]
    payload = {
        "type": "ROOM_LIVE",
        "room_code": room_code,
        "title": pdf["title"],
        "pdf_url": sas_url,
        "total_pages": pdf["total_pages"],
        "current_page": 1,
    }
    await manager.broadcast(room_code, payload)

    return {
        "is_live": True,
        "room_code": room_code,
        "pdf_id": str(pdf["_id"]),
        "title": pdf["title"],
        "pdf_url": sas_url,
        "total_pages": pdf["total_pages"],
        "current_page": 1,
    }


@app.post("/api/rooms/stop")
async def stop_room(admin: dict[str, Any] = Depends(get_current_admin)) -> dict[str, Any]:
    db = get_db()
    await db.admins.update_one(
        {"_id": admin["_id"]},
        {
            "$set": {
                "is_live": False,
                "active_pdf_id": None,
                "current_page": 1,
            }
        },
    )
    room_code = admin["room_code"]
    await manager.broadcast(room_code, {"type": "ROOM_CLOSED", "room_code": room_code})
    return {"is_live": False, "room_code": room_code}


@app.get("/api/rooms/{room_code}")
async def get_room(room_code: str) -> dict[str, Any]:
    normalized = room_code.strip().upper()
    db = get_db()
    room = await db.admins.find_one({"room_code": normalized})
    if not room or not room.get("is_live") or not room.get("active_pdf_id"):
        # Never leak pdf_url when the room is closed or missing
        return {"is_live": False, "room_code": normalized}

    pdf = await db.pdfs.find_one({"_id": room["active_pdf_id"]})
    if not pdf:
        return {"is_live": False, "room_code": normalized}

    return {
        "is_live": True,
        "room_code": normalized,
        "title": pdf["title"],
        "pdf_url": generate_read_url(pdf["blob_name"]),
        "total_pages": pdf["total_pages"],
        "current_page": room.get("current_page", 1),
    }


@app.websocket("/ws/{room_code}")
async def room_websocket(ws: WebSocket, room_code: str) -> None:
    normalized = room_code.strip().upper()
    role = (ws.query_params.get("role") or "viewer").lower()
    query_token = ws.query_params.get("token") or ""

    is_admin_socket = False
    if role == "admin" and query_token:
        payload = decode_access_token(query_token)
        if payload and payload.get("room_code", "").upper() == normalized:
            is_admin_socket = True

    await manager.connect(normalized, ws, is_admin=is_admin_socket)
    await manager.broadcast_viewer_count(normalized)

    try:
        while True:
            data = await ws.receive_json()
            msg_type = data.get("type")

            if msg_type == "PING":
                await ws.send_json({"type": "PONG"})
                continue

            if msg_type != "CHANGE_SLIDE":
                continue

            token = data.get("token", "")
            payload = decode_access_token(token)
            if not payload or payload.get("room_code", "").upper() != normalized:
                await ws.send_json({"type": "ERROR", "detail": "Unauthorized"})
                continue

            raw_page = data.get("page")
            if not isinstance(raw_page, int):
                continue

            db = get_db()
            room = await db.admins.find_one({"room_code": normalized})
            if not room or not room.get("is_live") or not room.get("active_pdf_id"):
                continue

            pdf = await db.pdfs.find_one({"_id": room["active_pdf_id"]})
            if not pdf:
                continue

            total_pages = int(pdf["total_pages"])
            page = max(1, min(raw_page, total_pages))

            await db.admins.update_one(
                {"_id": room["_id"]},
                {"$set": {"current_page": page}},
            )
            await manager.broadcast(
                normalized,
                {"type": "SLIDE_CHANGED", "page": page},
            )
    except WebSocketDisconnect:
        pass
    finally:
        manager.disconnect(normalized, ws, is_admin=is_admin_socket)
        await manager.broadcast_viewer_count(normalized)
