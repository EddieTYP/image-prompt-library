"""Local, explicitly metered image actions. Keep out of automatic generation."""
import asyncio
from contextlib import ExitStack
import ipaddress
import os
from uuid import UUID

from fastapi import APIRouter, Header, HTTPException, Request
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
from starlette.concurrency import run_in_threadpool

from backend.routers.app_updates import UPDATE_LOCK
from backend.routers.generation_jobs import _job_conflict, _sanitize_generation_job_record, repo
from backend.schemas import GenerationJobCreate, GenerationJobRecord, GenerationJobSetCreate, GenerationJobSetRecord
from backend.services.generation_jobs import MAX_API_UPLOAD_BYTES, GenerationJobConflict, MissingGenerationReceipt
from backend.services.generation_queue import enqueue_confirmed_images, open_image_gate
from backend.services.openai_images_api import SESSION_SECONDS, ImageAPIError, StaleImageKey, validate_api_request

SESSION = "/generation-providers/openai-images/session"
SEND = "/generation-jobs/openai-images"


def _loopback(host: str) -> bool:
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def _local_browser(request: Request) -> None:
    # The library normally accepts LAN and development clients. Neither a
    # library connection nor the CORS developer allowlist authorizes spending.
    host = request.headers.get("host", "")
    server = request.scope.get("server")
    if (
        not request.client or not _loopback(request.client.host)
        or not server or not _loopback(server[0])
        or not _loopback(os.environ.get("BACKEND_HOST", "127.0.0.1"))
        or not _loopback(request.url.hostname or "")
        or request.headers.getlist("origin") != [f"{request.url.scheme}://{host}"]
        or request.headers.get("sec-fetch-site", "same-origin") != "same-origin"
        or any(h == "forwarded" or h.startswith("x-forwarded-") for h in request.headers)
    ):
        raise HTTPException(403, "Open the local app on this computer to use OpenAI API.")


def _bearer(request: Request) -> str:
    _local_browser(request)
    values = request.headers.getlist("authorization")
    if len(values) != 1 or not values[0].startswith("Bearer "):
        raise HTTPException(401, "Connect OpenAI API in this tab.")
    return values[0][7:]


class LocalImageRoute(APIRoute):
    def get_route_handler(self):
        handler = super().get_route_handler()

        async def bounded_handler(request: Request):
            # Validate the local caller and bound JSON before parsing uploads.
            _local_browser(request)
            length = request.headers.get("content-length")
            if request.method == "POST" and (length is None or not length.isdigit() or len(length) > 10):
                raise HTTPException(411, "Content-Length required")
            if length and (not length.isdigit() or len(length) > 10 or int(length) > MAX_API_UPLOAD_BYTES * 4 // 3 + 1024 * 1024):
                raise HTTPException(413, "Reduce the size of the reference images")
            return await handler(request)

        return bounded_handler


router = APIRouter(tags=["openai-images"], route_class=LocalImageRoute)


def _require_connection(request: Request, token: str):
    try:
        request.app.state.image_api_sessions.require(token, peer=(request.client, request.scope["server"]))
    except PermissionError:
        raise HTTPException(403, "Open the app in the host account.") from None


@router.post(SESSION + "/status")
def status(request: Request):
    try:
        _require_connection(request, _bearer(request))
    except ImageAPIError as exc:
        raise HTTPException(401, str(exc)) from None
    return {"active": True}


@router.post(SESSION + "/availability")
def availability(request: Request):
    _local_browser(request)
    sessions = request.app.state.image_api_sessions
    info = {"persistence": "unavailable"}
    if sessions.permits_storage(request.client, request.scope["server"]):
        try:
            info = sessions.saved_status()
        except OSError:
            info = {"persistence": "error"}
    return JSONResponse({"local": True, **info}, headers={"Cache-Control": "no-store"})


def _connection(sessions, token):
    loop = asyncio.get_running_loop()
    loop.call_later(SESSION_SECONDS, loop.run_in_executor, None, sessions.disconnect, token)
    return JSONResponse({"token": token, "expires_in": SESSION_SECONDS}, headers={"Cache-Control": "no-store"})


@router.post(SESSION + "/save")
@router.post(SESSION + "/restore")
@router.post(SESSION + "/forget")
async def manage(request: Request):
    sessions = request.app.state.image_api_sessions
    if not await run_in_threadpool(sessions.permits_storage, request.client, request.scope["server"]):
        raise HTTPException(403, "Saved keys are not available to this client.")
    revisions = request.headers.getlist("x-image-key-revision")
    if len(revisions) != 1:
        raise HTTPException(409, "Refresh the saved key status.")
    operation = request.scope["route"].path.rsplit("/", 1)[1]
    key = _bearer(request) if operation == "save" else None
    try:
        token = await run_in_threadpool(sessions.manage, operation, revisions[0], key)
    except StaleImageKey:
        raise HTTPException(409, "Saved key changed. Review the current settings.") from None
    except ValueError:
        raise HTTPException(400, "Check the project key or active connections.") from None
    except OSError:
        raise HTTPException(503, "Host credential storage is unavailable.") from None
    if token is None:
        return JSONResponse({"ok": True}, headers={"Cache-Control": "no-store"})
    return _connection(sessions, token)


@router.post(SESSION)
async def connect(request: Request):
    # Read the key only from the dedicated header. Body validation errors
    # must never echo it. No model call, account lookup or OAuth refresh here.
    value = _bearer(request)
    sessions = request.app.state.image_api_sessions
    try:
        token = await run_in_threadpool(sessions.connect, value)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from None
    return _connection(sessions, token)


@router.delete(SESSION)
def disconnect(request: Request):
    request.app.state.image_api_sessions.disconnect(_bearer(request))
    return {"ok": True}


def _submit(request: Request, request_id: UUID, payload: GenerationJobCreate, count: int | None):
    token = _bearer(request)
    sessions = request.app.state.image_api_sessions
    try:
        _require_connection(request, token)
        per_job = validate_api_request(payload)
        if request.headers.getlist("x-confirm-image-requests") != [str(per_job * (count or 1))]:
            raise HTTPException(409, "Confirm the number of OpenAI API image requests.")
        # Serialize the creation boundary with the installer's last active-job
        # check. After an install, the new process must obtain fresh consent.
        with UPDATE_LOCK, ExitStack() as guards:
            if getattr(request.app.state, "update_installed", False):
                raise HTTPException(409, "Restart after the update before sending another API image.")
            recovery = request.headers.getlist("x-recover-image-request")
            if recovery and recovery != ["only"]:
                raise HTTPException(409, "Invalid receipt lookup")
            # Keep Stop/Update out of the interval between the first
            # reference snapshot and handoff to the workers' own handles.
            # This also covers rollback and failed-preparation cleanup.
            try:
                preparation = open_image_gate()
            except OSError:
                raise HTTPException(409, "Local app is stopping. No image was submitted.") from None
            if preparation is not None:
                guards.enter_context(preparation)
            result, inserted = repo(request).create_once(payload, str(request_id), count, recover_only=bool(recovery))
            if inserted:
                ids = [result.id] if count is None else [job.id for job in result.jobs]
                enqueue_confirmed_images(request.app.state.library_path, ids, sessions, token, per_job)
        return result
    except ImageAPIError as exc:
        raise HTTPException(401, str(exc)) from None
    except MissingGenerationReceipt as exc:
        raise HTTPException(410, str(exc)) from None
    except GenerationJobConflict as exc:
        raise _job_conflict(exc) from None
    except KeyError:
        raise HTTPException(404, "Source item not found") from None


@router.post(SEND, response_model=GenerationJobRecord)
def send(payload: GenerationJobCreate, request: Request, idempotency_key: UUID = Header()):
    return _sanitize_generation_job_record(_submit(request, idempotency_key, payload, None))


@router.post(SEND + "/sets", response_model=GenerationJobSetRecord)
def send_set(payload: GenerationJobSetCreate, request: Request, idempotency_key: UUID = Header()):
    result = _submit(request, idempotency_key, payload.job, payload.count)
    return result.model_copy(update={"jobs": [_sanitize_generation_job_record(job) for job in result.jobs]})
