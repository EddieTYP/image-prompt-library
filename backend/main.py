import asyncio
from contextlib import asynccontextmanager, nullcontext, suppress
import os
import ipaddress
import re
import sqlite3
from pathlib import Path
from urllib.parse import urlsplit

from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from starlette.datastructures import Headers, MutableHeaders
from starlette.types import Message, Receive, Scope, Send
from fastapi.responses import FileResponse, JSONResponse, Response
from .config import APP_VERSION, configured_library_path, resolve_hidden_features, resolve_library_path, resolve_library_storage_path, validate_app_owned_paths
from .db import get_db_path, init_db
from .services.app_upgrade import check_startup, initialize_library, installed_prefix, read_receipt
from .services.update_gate import GuardUpdateWrites, UpdateGate
from .routers import app_updates, cleanup, clusters, generation_jobs, generation_providers, images, import_drafts, items, tags
from .routers import openai_images
from .services.library_archives import LibraryOperationLock, check_library_reservation, library_update_lock
from .services.library_cleanup import LibraryCleanupService
from .services.image_store import queue_preview
from .services.generation_jobs import GenerationJobRepository
from .services.openai_images_api import ImageAPISessions
from .services.image_key_store import image_key_store
from .services.generation_queue import (
    AUTOMATED_PROVIDER_IDS, enqueue_generation_jobs, recover_interrupted_generation_jobs,
    start_generation_queue, stop_generation_queue,
)

DEFAULT_FRONTEND_DIST_PATH = Path(__file__).resolve().parents[1] / "frontend" / "dist"

FRONTEND_INDEX_CACHE_HEADERS = {
    "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
    "Pragma": "no-cache",
    "Expires": "0",
}
FRONTEND_ASSET_CACHE_HEADERS = {"Cache-Control": "public, max-age=31536000, immutable"}
# Windows may scan the registry on first MIME lookup. Use stable types
# for the known build and media files, and let FileResponse infer the rest.
_FRONTEND_TYPES = {".html": "text/html", ".js": "application/javascript", ".css": "text/css", ".woff2": "font/woff2"}
_IMAGE_TYPES = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif"}
SAFE_HTTP_METHODS = {"GET", "HEAD", "OPTIONS"}
DEFAULT_DEVELOPMENT_ORIGINS = {"http://127.0.0.1:5177", "http://localhost:5177"}


def _normalized_origin(value: str) -> tuple[str, str, int] | None:
    try:
        parsed = urlsplit(value)
        port = parsed.port
    except ValueError:
        return None
    if (
        parsed.scheme not in {"http", "https"}
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.path not in {"", "/"}
        or parsed.query
        or parsed.fragment
    ):
        return None
    return parsed.scheme, parsed.hostname.rstrip(".").lower(), port or (443 if parsed.scheme == "https" else 80)


def _development_origins() -> set[str]:
    origins = set(DEFAULT_DEVELOPMENT_ORIGINS)
    configured = os.environ.get("IMAGE_PROMPT_LIBRARY_DEVELOPMENT_ORIGINS", "")
    for raw_origin in configured.split(","):
        origin = raw_origin.strip().rstrip("/")
        if not origin:
            continue
        if _normalized_origin(origin) is None:
            raise ValueError(f"Invalid development origin: {raw_origin.strip()}")
        origins.add(origin)
    return origins


def _browser_write_origin_allowed(request: Request, development_origin_authorities: set[tuple[str, str, int]]) -> bool:
    origin = request.headers.get("origin")
    if origin:
        authority = _normalized_origin(origin)
        if authority is None:
            return False
        if authority in development_origin_authorities:
            return True
        host = request.headers.get("host")
        request_authority = _normalized_origin(f"{request.url.scheme}://{host}") if host else None
        return authority == request_authority
    return request.headers.get("sec-fetch-site", "").lower() != "cross-site"


def _allowed_hostnames() -> set[str]:
    names = {"localhost"}
    for value in os.environ.get("IMAGE_PROMPT_LIBRARY_ALLOWED_HOSTS", "").split(","):
        name = value.strip().lower().rstrip(".")
        if not name:
            continue
        if len(name) > 253 or any(
            not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label)
            for label in name.split(".")
        ):
            raise ValueError("IMAGE_PROMPT_LIBRARY_ALLOWED_HOSTS requires exact hostnames, without ports or wildcards")
        names.add(name)
    return names


def _request_host_allowed(request: Request, names: set[str]) -> bool:
    hosts = request.headers.getlist("host")
    if len(hosts) != 1 or any(char.isspace() or char in "/\\?#@" for char in hosts[0]):
        return False
    authority = _normalized_origin(f"http://{hosts[0]}")
    if authority is None:
        return False
    hostname = authority[1]
    if hostname in names:
        return True
    try:
        # Literal IPs preserve LAN/IPv6 access without trusting DNS resolution.
        if "%" in hostname:
            return False
        ipaddress.ip_address(hostname)
        return True
    except ValueError:
        return False


def frontend_file_response(path: Path, *, is_index: bool) -> FileResponse:
    headers = FRONTEND_INDEX_CACHE_HEADERS if is_index else FRONTEND_ASSET_CACHE_HEADERS
    return FileResponse(path, headers=headers, media_type=_FRONTEND_TYPES.get(path.suffix.lower()))


def _maintain_library(library: Path) -> None:
    with suppress(OSError, sqlite3.Error, ValueError, RuntimeError):
        LibraryCleanupService(library).maintain()


async def _wait_for_maintenance(worker: asyncio.Future) -> None:
    # Cancelling an asyncio wrapper cannot stop a thread writing to disk. Do
    # not yield the library to an archive process until the real worker exits.
    interrupted = None
    while not worker.done():
        try:
            await asyncio.shield(worker)
        except asyncio.CancelledError as exc:
            interrupted = exc
    worker.result()
    if interrupted is not None:
        raise interrupted


class _ReadCompression(GZipMiddleware):
    """Compress large lists and app bundles, never media, sessions or versioned detail."""

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or scope["method"] != "GET":
            await self.app(scope, receive, send)
            return
        path = scope["path"]
        asset = path.startswith("/assets/") and path.endswith((".js", ".css"))
        if not asset and path not in {"/api/items", "/api/generation-jobs", "/api/clusters", "/api/tags"}:
            await self.app(scope, receive, send)
            return

        async def send_response(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers = MutableHeaders(scope=message)
                if not asset:
                    headers["Cache-Control"] = "private, no-store"
                elif headers.get("content-encoding") == "gzip":
                    # Compressed bytes differ. Only the original accepts byte ranges.
                    if "etag" in headers and not headers["etag"].startswith("W/"):
                        headers["etag"] = "W/" + headers["etag"]
                    headers["Accept-Ranges"] = "none"
                vary = {field.strip().lower() for field in headers.get("Vary", "").split(",")}
                fields = ("Accept-Encoding", "Sec-Fetch-Site")
                if asset:
                    # A stale If-Range can return the entire uncompressed file.
                    fields += ("Range",)
                for field in fields:
                    if field.lower() not in vary:
                        headers.add_vary_header(field)
            await send(message)

        request = Headers(scope=scope)
        # Require an unqualified gzip token. A q=0 opt-out must not match
        # the middleware's substring check.
        encodings = request.get("accept-encoding", "").split(",")
        if ((not asset or "range" not in request) and request.get("sec-fetch-site") == "same-origin"
                and any(e.strip() == "gzip" for e in encodings)):
            await super().__call__(scope, receive, send_response)
        else:
            await self.app(scope, receive, send_response)


def create_app(library_path: Path | str | None = None, frontend_dist_path: Path | str | None = None) -> FastAPI:
    root = Path(__file__).resolve().parents[1]
    trial = os.environ.pop("IMAGE_PROMPT_LIBRARY_UPDATE_TRIAL", None)
    configured = configured_library_path(library_path)
    prefix = check_startup(root, trial, configured)
    expected = os.environ.pop("IMAGE_PROMPT_LIBRARY_UPDATE_LIBRARY", None)
    if trial and expected:
        if configured.resolve() != Path(expected).resolve():
            raise RuntimeError("The configured library changed during update")
    # Only the validated trial can cross the lease handoff between versions.
    # Another installation may point to the same Library.
    with LibraryOperationLock(configured) if trial else library_update_lock(configured):
        if trial:
            # A launcher can disappear after the first check. Verify again
            # under the very lock that excludes rollback, before creating files.
            check_startup(root, trial, configured)
        else:
            check_library_reservation(configured)
        library = resolve_library_path(configured)
        validate_app_owned_paths(library)
        if trial:
            init_db(library)
        else:
            initialize_library(library, root)
    frontend_dist = Path(frontend_dist_path).resolve() if frontend_dist_path is not None else DEFAULT_FRONTEND_DIST_PATH.resolve()

    maintenance = None

    def prepare_queue():
        for provider in AUTOMATED_PROVIDER_IDS:
            recover_interrupted_generation_jobs(library, provider=provider)
        repo = GenerationJobRepository(library)
        repo.recover_api_jobs()
        start_generation_queue(library)
        if trial:
            # Validate the new schema and queue reads before confirming health.
            for provider in AUTOMATED_PROVIDER_IDS:
                state = repo.get_provider_queue_state(provider)
                repo.next_queued_provider_jobs(provider, limit=1, local_only=state.paused)

    def dispatch_work():
        nonlocal maintenance
        for provider in AUTOMATED_PROVIDER_IDS:
            enqueue_generation_jobs(library, provider=provider)
        maintenance = asyncio.get_running_loop().run_in_executor(None, _maintain_library, library)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        with LibraryOperationLock(library):
            try:
                with nullcontext() if trial else library_update_lock(library):
                    if trial:
                        check_startup(root, trial, library)
                    else:
                        check_library_reservation(library)
                    prepare_queue()
                if not trial:
                    dispatch_work()
                yield
            finally:
                try:
                    app.state.image_api_sessions.clear()
                    await stop_generation_queue(library)
                finally:
                    if maintenance is not None:
                        await _wait_for_maintenance(maintenance)

    app = FastAPI(title="Image Prompt Library", version=APP_VERSION, lifespan=lifespan)
    app.state.image_api_sessions = ImageAPISessions(image_key_store(library))
    app.state.library_path = library
    app.state.frontend_dist_path = frontend_dist
    app.state.update_gate = UpdateGate()
    app.add_middleware(GuardUpdateWrites, gate=app.state.update_gate)
    allowed_hostnames = _allowed_hostnames()
    development_origins = _development_origins()
    development_origin_authorities = {
        authority for origin in development_origins if (authority := _normalized_origin(origin)) is not None
    }
    app.add_middleware(_ReadCompression, minimum_size=4096, compresslevel=1)
    app.add_middleware(CORSMiddleware, allow_origins=sorted(development_origins), allow_credentials=True, allow_methods=["*"], allow_headers=["*"], expose_headers=["ETag", "X-Library-Conflict"])

    @app.middleware("http")
    async def reject_cross_origin_api_writes(request: Request, call_next):
        nonlocal trial
        if not _request_host_allowed(request, allowed_hostnames):
            return JSONResponse(status_code=400, content={"detail": "Unrecognized request host"})
        if trial and prefix:
            receipt = read_receipt(prefix)
            # A failed candidate must never consume the source app's restart
            # receipt, even if its process survived a controller interruption.
            if (receipt and receipt["id"] == trial and not os.path.lexists(prefix / "app" / "update.active")
                    and installed_prefix(root) == prefix
                    and (receipt["phase"] == "complete" if receipt["target_version"] == root.name
                         else receipt["phase"] in {"recovered", "backup_failed", "failed", "busy"})):
                trial = None
                dispatch_work()
            elif request.url.path != "/api/health":
                return JSONResponse(status_code=503, content={"detail": "Update starting"})
        if (
            request.url.path.startswith("/api/")
            and request.method.upper() not in SAFE_HTTP_METHODS
            and not _browser_write_origin_allowed(request, development_origin_authorities)
        ):
            return JSONResponse(status_code=403, content={"detail": "Cross-origin write requests are not allowed"})
        response = await call_next(request)
        if request.url.path == "/api/health":
            response.headers["Cache-Control"] = "no-store"
            if trial:
                response.headers["X-IPL-Update"] = trial
        return response

    app.include_router(items.router, prefix="/api")
    app.include_router(images.router, prefix="/api")
    app.include_router(clusters.router, prefix="/api")
    app.include_router(tags.router, prefix="/api")
    app.include_router(import_drafts.router, prefix="/api")
    app.include_router(openai_images.router, prefix="/api")
    app.include_router(generation_jobs.router, prefix="/api")
    app.include_router(generation_providers.router, prefix="/api")
    app.include_router(app_updates.router, prefix="/api")
    app.include_router(cleanup.router, prefix="/api")
    @app.get("/api/health")
    def health(): return {"ok": True, "version": APP_VERSION}
    @app.get("/api/config")
    def config(): return {"version": APP_VERSION, "library_path": str(library), "database_path": str(get_db_path(library)), "preferred_prompt_language": "zh_hant", "features": resolve_hidden_features()}
    @app.api_route("/api/{api_path:path}", methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"])
    def unknown_api(api_path: str):
        raise HTTPException(status_code=404)
    @app.get("/media/{media_path:path}")
    def media(media_path: str, request: Request):
        safe_roots = {"originals", "thumbs", "previews", "generation-results", "generation-references"}
        parts = Path(media_path).parts
        if not parts or parts[0] not in safe_roots:
            raise HTTPException(status_code=404)
        queue_view = (
            request.query_params.get("preview") == "queue"
            and re.fullmatch(r"generation-results/gen_[0-9a-f]{16}/result-[0-9a-f]{12}\.png", media_path) is not None
        )
        headers = {"Cache-Control": "private, no-store"} if queue_view else None
        try:
            candidate = resolve_library_storage_path(library, media_path)
            allowed_root = resolve_library_storage_path(library, parts[0])
            candidate.relative_to(allowed_root)
        except ValueError as exc:
            raise HTTPException(status_code=404, headers=headers) from exc
        if not candidate.is_file():
            raise HTTPException(status_code=404, headers=headers)
        if queue_view and "range" not in request.headers and request.headers.get("sec-fetch-site", "").lower() != "cross-site":
            preview = queue_preview(candidate)
            # A concurrent discard can finish during the read or encode.
            if not candidate.is_file():
                raise HTTPException(status_code=404, headers=headers)
            if preview is not None:
                return Response(preview, media_type="image/webp", headers={
                    "Cache-Control": "private, no-store", "Accept-Ranges": "none",
                })
        return FileResponse(candidate, media_type=_IMAGE_TYPES.get(candidate.suffix.lower()), headers=headers)

    def serve_frontend_path(frontend_path: str = ""):
        if frontend_path == "api" or frontend_path.startswith("api/"):
            raise HTTPException(status_code=404)
        index = frontend_dist / "index.html"
        if not index.is_file():
            raise HTTPException(status_code=404, detail="Frontend build not found. Run `npm run build` first, or use `./scripts/dev.sh` for development.")
        candidate = (frontend_dist / frontend_path).resolve() if frontend_path else index.resolve()
        try:
            candidate.relative_to(frontend_dist)
        except ValueError as exc:
            raise HTTPException(status_code=404) from exc
        if candidate.is_file():
            return frontend_file_response(candidate, is_index=candidate == index.resolve())
        return frontend_file_response(index, is_index=True)

    @app.get("/")
    def frontend_root():
        return serve_frontend_path()

    @app.get("/{frontend_path:path}")
    def frontend_app(frontend_path: str):
        return serve_frontend_path(frontend_path)
    return app

app = create_app()
