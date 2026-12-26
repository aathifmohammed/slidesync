import asyncio
import json
from datetime import datetime, timezone
from pathlib import Path

from app.db import close_client, ensure_indexes, get_db
from app.security import hash_password

SEED_FILE = Path(__file__).parent / "seed_admins.json"


async def run_seed() -> None:
    if not SEED_FILE.exists():
        raise FileNotFoundError(
            f"Missing {SEED_FILE}. Copy seed_admins.example.json to seed_admins.json and fill in 10 admins."
        )

    admins_data = json.loads(SEED_FILE.read_text(encoding="utf-8"))
    await ensure_indexes()
    db = get_db()

    inserted = 0
    existing = 0
    for item in admins_data:
        username = item["username"].strip().lower()
        room_code = item["room_code"].strip().upper()
        display_name = item.get("display_name", username).strip()
        password_hash = hash_password(item["password"])

        result = await db.admins.update_one(
            {"username": username},
            {
                "$setOnInsert": {
                    "username": username,
                    "password_hash": password_hash,
                    "room_code": room_code,
                    "display_name": display_name,
                    "is_live": False,
                    "active_pdf_id": None,
                    "current_page": 1,
                    "created_at": datetime.now(timezone.utc),
                }
            },
            upsert=True,
        )
        if result.upserted_id is not None:
            inserted += 1
            print(f"[INSERTED] {username} -> room {room_code}")
        else:
            existing += 1
            print(f"[SKIPPED]  {username} (already exists)")

    print(f"\nDone. Inserted: {inserted}, Already existed: {existing}")
    await close_client()


if __name__ == "__main__":
    asyncio.run(run_seed())
