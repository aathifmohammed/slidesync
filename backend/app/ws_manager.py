import asyncio
from typing import Any

from fastapi import WebSocket


class RoomConnectionManager:
    """Manages isolated WebSocket rooms so multiple admins never mix audiences."""

    def __init__(self) -> None:
        self._viewers: dict[str, set[WebSocket]] = {}
        self._admins: dict[str, set[WebSocket]] = {}

    async def connect(self, room_code: str, ws: WebSocket, is_admin: bool = False) -> None:
        await ws.accept()
        target = self._admins if is_admin else self._viewers
        target.setdefault(room_code, set()).add(ws)

    def disconnect(self, room_code: str, ws: WebSocket, is_admin: bool = False) -> None:
        target = self._admins if is_admin else self._viewers
        if room_code in target:
            target[room_code].discard(ws)
            if not target[room_code]:
                del target[room_code]

    def viewer_count(self, room_code: str) -> int:
        return len(self._viewers.get(room_code, ()))

    async def broadcast(self, room_code: str, payload: dict[str, Any]) -> None:
        viewer_sockets = list(self._viewers.get(room_code, ()))
        admin_sockets = list(self._admins.get(room_code, ()))
        all_sockets = [(ws, False) for ws in viewer_sockets] + [
            (ws, True) for ws in admin_sockets
        ]
        if not all_sockets:
            return

        results = await asyncio.gather(
            *(ws.send_json(payload) for ws, _ in all_sockets),
            return_exceptions=True,
        )
        for (ws, is_admin), res in zip(all_sockets, results):
            if isinstance(res, Exception):
                self.disconnect(room_code, ws, is_admin=is_admin)

    async def broadcast_viewer_count(self, room_code: str) -> None:
        await self.broadcast(
            room_code,
            {"type": "VIEWER_COUNT", "count": self.viewer_count(room_code)},
        )


manager = RoomConnectionManager()
