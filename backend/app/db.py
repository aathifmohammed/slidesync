from pymongo import AsyncMongoClient
from pymongo.asynchronous.database import AsyncDatabase

from app.config import settings

_client: AsyncMongoClient | None = None


def get_client() -> AsyncMongoClient:
    global _client
    if _client is None:
        if not settings.MONGO_URI:
            raise RuntimeError("MONGO_URI environment variable is not set")
        _client = AsyncMongoClient(settings.MONGO_URI)
    return _client


def get_db() -> AsyncDatabase:
    return get_client()[settings.DB_NAME]


async def ensure_indexes() -> None:
    db = get_db()
    await db.admins.create_index("username", unique=True)
    await db.admins.create_index("room_code", unique=True)
    await db.pdfs.create_index("created_at")


async def close_client() -> None:
    global _client
    if _client is not None:
        await _client.close()
        _client = None
