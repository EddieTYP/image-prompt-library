"""Keep the app usable over LAN without granting remote software installation."""
from __future__ import annotations

import ipaddress
import threading

from fastapi import Request
from fastapi.responses import JSONResponse

UPDATE_PATH = "/api/app-update/jobs"


def _loopback(address: str) -> bool:
    if address == "localhost":
        return True
    try:
        return ipaddress.ip_address(address).is_loopback
    except ValueError:
        return False


def local_update_browser(request: Request) -> bool:
    server = request.scope.get("server")
    host = request.headers.get("host", "")
    return bool(
        request.client and _loopback(request.client.host)
        and server and _loopback(server[0])
        and _loopback(request.url.hostname or "")
        and (request.url.port or (443 if request.url.scheme == "https" else 80)) == server[1]
        and len(request.headers.getlist("host")) == 1
        and (request.method == "GET" or request.headers.getlist("origin") == [f"{request.url.scheme}://{host}"])
        and request.headers.get("sec-fetch-site", "same-origin") in {"same-origin", "none"}
        and not any(name == "forwarded" or name.startswith("x-forwarded-") for name in request.headers)
    )


class UpdateGate:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._writers = 0
        self._frozen = False

    def freeze(self) -> bool:
        with self._lock:
            if self._writers or self._frozen:
                return False
            self._frozen = True
            return True

    def resume(self) -> None:
        with self._lock:
            self._frozen = False

    def admit(self) -> bool:
        with self._lock:
            if self._frozen:
                return False
            self._writers += 1
            return True

    def finish(self) -> None:
        with self._lock:
            self._writers -= 1


class GuardUpdateWrites:
    """Account for the entire ASGI request, including its background work."""

    def __init__(self, app, gate: UpdateGate):
        self.app = app
        self.gate = gate

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or scope["method"] in {"GET", "HEAD", "OPTIONS"}:
            return await self.app(scope, receive, send)
        if scope["path"] == UPDATE_PATH and scope["method"] == "POST":
            if not local_update_browser(Request(scope)):
                return await JSONResponse({"detail": {"error": "local_update_only"}}, 403)(scope, receive, send)
            return await self.app(scope, receive, send)
        if not self.gate.admit():
            return await JSONResponse({"detail": {"error": "update_in_progress"}}, 409)(scope, receive, send)
        try:
            await self.app(scope, receive, send)
        finally:
            self.gate.finish()
