import json
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, File, Form, Header, HTTPException, Query, Request, Response, UploadFile
from PIL import UnidentifiedImageError

from backend.schemas import (
    GenerationDiscardCheck,
    GenerationJobAcceptAsNewItemRequest,
    GenerationJobAcceptIntoItemRequest,
    GenerationJobAcceptResult,
    GenerationJobCreate,
    GenerationJobList,
    GenerationJobRecord,
    GenerationJobSetCreate,
    GenerationJobSetRecord,
    GenerationJobRetryResult,
)
from backend.services.generation_jobs import (
    OPENAI_IMAGES_PROVIDER,
    GenerationJobConflict,
    GenerationJobRepository,
    is_canvas_edit,
    is_direct_cutout,
    sanitize_generation_error,
    sanitize_generation_parameters,
)
from backend.services.generation_queue import (
    AUTOMATED_PROVIDER_IDS,
    _continue_generation_queue,
    enqueue_generation_jobs,
    run_generation_job_now,
    wait_for_local_edit,
)
from backend.services.openai_codex_native import (
    CodexNativeAuthError,
    CodexNativeRateLimitError,
)
from backend.services.xai_grok_oauth import GrokOAuthError, GrokOAuthRateLimitError

router = APIRouter(prefix="/generation-jobs", tags=["generation-jobs"])

MAX_UPLOAD_BYTES = 30 * 1024 * 1024


def _sanitize_generation_input_image_spec(spec: object) -> object:
    if not isinstance(spec, dict):
        return spec
    has_inline_image = any(
        str(key).lower().replace("_", "").replace("-", "").endswith(("dataurl", "imageurl"))
        or (isinstance(value, str) and value.lstrip().lower().startswith("data:image/"))
        for key, value in spec.items()
    )
    sanitized = sanitize_generation_parameters(spec, redact_image_data=True)
    if has_inline_image:
        sanitized["has_data_url"] = True
        sanitized["data_url_redacted"] = True
    return sanitized


def _sanitize_generation_job_parameters(parameters: object) -> object:
    sanitized = sanitize_generation_parameters(parameters)
    input_images = sanitized.get("input_images")
    redacted = sanitize_generation_parameters(sanitized, redact_image_data=True)
    if not isinstance(input_images, list):
        return redacted
    redacted["input_images"] = [
        _sanitize_generation_input_image_spec(item) for item in input_images
    ]
    return redacted


def _sanitize_generation_job_record(job: GenerationJobRecord) -> GenerationJobRecord:
    payload = job.model_dump()
    payload["parameters"] = _sanitize_generation_job_parameters(payload.get("parameters"))
    metadata = payload.get("metadata")
    if isinstance(metadata, dict):
        visible_metadata = {
            key: value
            for key, value in metadata.items()
            if not key.startswith("_generation_accept_")
        }
        # Current hosts project verified legacy retries into the batch columns.
        # Older metadata alone must not let the client put an unverified job
        # back into a batch that the host has intentionally kept separate.
        visible_metadata.pop("retry_group_unverified", None)
        if not job.generation_group_id and isinstance(metadata.get("retry_of_generation_job_id"), str):
            visible_metadata["retry_group_unverified"] = True
        payload["metadata"] = sanitize_generation_parameters(visible_metadata, redact_image_data=True)
    if payload.get("error"):
        payload["error"] = sanitize_generation_error(str(payload["error"]))
    return GenerationJobRecord(**payload)


def _sanitize_generation_job_list(jobs: GenerationJobList) -> GenerationJobList:
    return GenerationJobList(
        jobs=[_sanitize_generation_job_record(job) for job in jobs.jobs],
        total=jobs.total,
        limit=jobs.limit,
        offset=jobs.offset,
        status_counts=jobs.status_counts,
        pending_cleanup_count=jobs.pending_cleanup_count,
        generation_sets=[
            GenerationJobSetRecord(
                **{**group.model_dump(), "jobs": [_sanitize_generation_job_record(job) for job in group.jobs]}
            )
            for group in jobs.generation_sets
        ],
        provider_queue_states=jobs.provider_queue_states,
    )


def _job_conflict(exc: GenerationJobConflict) -> HTTPException:
    headers = {"X-Library-Conflict": exc.conflict_code} if exc.conflict_code else None
    return HTTPException(status_code=409, detail=str(exc), headers=headers)


def repo(request: Request) -> GenerationJobRepository:
    return GenerationJobRepository(request.app.state.library_path)


@router.post("", response_model=GenerationJobRecord)
def create_generation_job(payload: GenerationJobCreate, request: Request, idempotency_key: UUID | None = Header(default=None)):
    if payload.provider == OPENAI_IMAGES_PROVIDER:
        raise HTTPException(status_code=409, detail="Confirm OpenAI API billing before sending")
    try:
        created = repo(request).create_job(payload, request_id=str(idempotency_key) if idempotency_key else None)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="Source item not found") from exc
    except GenerationJobConflict as exc:
        raise _job_conflict(exc) from exc
    if created.provider in AUTOMATED_PROVIDER_IDS:
        enqueue_generation_jobs(request.app.state.library_path, provider=created.provider)
    return _sanitize_generation_job_record(created)


@router.post("/sets", response_model=GenerationJobSetRecord)
def create_generation_job_set(payload: GenerationJobSetCreate, request: Request, idempotency_key: UUID | None = Header(default=None)):
    if payload.job.provider == OPENAI_IMAGES_PROVIDER:
        raise HTTPException(status_code=409, detail="Confirm OpenAI API billing before sending")
    try:
        created = repo(request).create_job_set(payload.job, payload.count, request_id=str(idempotency_key) if idempotency_key else None)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="Source item not found") from exc
    except GenerationJobConflict as exc:
        raise _job_conflict(exc) from exc
    if created.provider in AUTOMATED_PROVIDER_IDS:
        _continue_generation_queue(request.app.state.library_path, created.provider)
    return GenerationJobSetRecord(
        **{**created.model_dump(), "jobs": [_sanitize_generation_job_record(job) for job in created.jobs]}
    )


@router.get("", response_model=GenerationJobList)
def list_generation_jobs(
    request: Request,
    status: str | None = None,
    source_item_id: str | None = None,
    limit: int = Query(100, ge=1, le=1000),
    offset: int = Query(0, ge=0),
    queue_view: Literal["all", "pending", "repairs"] | None = None,
):
    return _sanitize_generation_job_list(
        repo(request).list_jobs(
            status=status,
            source_item_id=source_item_id,
            limit=limit,
            offset=offset,
            queue_view=queue_view,
        )
    )


@router.get("/sets/{generation_group_id}", response_model=GenerationJobSetRecord)
def get_generation_job_set(generation_group_id: str, request: Request):
    try:
        created = repo(request).get_generation_set(generation_group_id)
        return GenerationJobSetRecord(
            **{**created.model_dump(), "jobs": [_sanitize_generation_job_record(job) for job in created.jobs]}
        )
    except KeyError as exc:
        raise HTTPException(status_code=404) from exc


@router.post("/sets/{generation_group_id}/cancel-remaining", response_model=GenerationJobSetRecord)
def cancel_remaining_generation_job_set(generation_group_id: str, request: Request):
    try:
        created = repo(request).cancel_generation_set(generation_group_id)
        if created.provider in AUTOMATED_PROVIDER_IDS:
            _continue_generation_queue(request.app.state.library_path, created.provider)
        return GenerationJobSetRecord(
            **{**created.model_dump(), "jobs": [_sanitize_generation_job_record(job) for job in created.jobs]}
        )
    except KeyError as exc:
        raise HTTPException(status_code=404) from exc


@router.get("/{job_id}", response_model=GenerationJobRecord)
def get_generation_job(job_id: str, request: Request):
    if request.headers.get("prefer") == "wait=1":
        wait_for_local_edit(request.app.state.library_path, job_id)
    try:
        return _sanitize_generation_job_record(repo(request).get_job(job_id, project_retry=True))
    except KeyError as exc:
        raise HTTPException(status_code=404) from exc


@router.get("/{job_id}/cutout.png", response_class=Response)
def download_cutout(job_id: str, request: Request):
    try:
        png = repo(request).export_cutout(job_id)
    except (KeyError, FileNotFoundError) as exc:
        raise HTTPException(status_code=404) from exc
    except (OSError, ValueError) as exc:
        raise HTTPException(status_code=409, detail="This cutout is no longer available") from exc
    return Response(png, media_type="image/png", headers={
        "Content-Disposition": "attachment", "Cache-Control": "private, no-store",
    })


@router.post("/{job_id}/result", response_model=GenerationJobRecord)
async def upload_generation_result(
    job_id: str,
    request: Request,
    file: UploadFile = File(...),
    metadata: str = Form("{}"),
):
    try:
        job = repo(request).get_job(job_id)
        if job.provider == OPENAI_IMAGES_PROVIDER:
            raise HTTPException(status_code=409, detail="A paid result cannot be replaced by an upload")
        edit = job.parameters.get("image_edit")
        if is_canvas_edit(job.parameters):
            raise HTTPException(status_code=409, detail="An editor result cannot be replaced by an upload")
        if is_direct_cutout(job.parameters) or (isinstance(edit, dict) and edit.get("mode") == "refine"):
            raise HTTPException(status_code=409, detail="A cutout version cannot be replaced by an upload")
    except KeyError as exc:
        raise HTTPException(status_code=404) from exc
    data = await file.read(MAX_UPLOAD_BYTES + 1)
    if len(data) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="Generation result upload too large")
    try:
        parsed_metadata = json.loads(metadata) if metadata else {}
        if not isinstance(parsed_metadata, dict):
            parsed_metadata = {}
    except json.JSONDecodeError:
        raise HTTPException(status_code=400, detail="metadata must be a JSON object")
    # Uploaded metadata cannot attest to provider settings or a local editor run.
    for key in ("quality", "reported_quality", "reported_model", "reported_size", "pixel_size", "usage", "matte_usage", "api_requests_started"):
        parsed_metadata.pop(key, None)
    parsed_metadata["generation_route"] = "upload"
    try:
        return _sanitize_generation_job_record(
            repo(request).stage_result(
                job_id,
                data,
                file.filename or "generated.png",
                parsed_metadata,
            )
        )
    except KeyError as exc:
        raise HTTPException(status_code=404) from exc
    except (GenerationJobConflict, ValueError, UnidentifiedImageError) as exc:
        raise HTTPException(status_code=409 if isinstance(exc, GenerationJobConflict) else 400, detail=str(exc)) from exc


@router.post("/{job_id}/run", response_model=GenerationJobRecord)
def run_generation_job(job_id: str, request: Request):
    provider = ""
    try:
        provider = repo(request).get_job(job_id).provider
        result = _sanitize_generation_job_record(run_generation_job_now(request.app.state.library_path, job_id))
        if provider in AUTOMATED_PROVIDER_IDS:
            _continue_generation_queue(request.app.state.library_path, provider)
        return result
    except KeyError as exc:
        raise HTTPException(status_code=404) from exc
    except GenerationJobConflict as exc:
        raise _job_conflict(exc) from exc
    except (CodexNativeRateLimitError, GrokOAuthRateLimitError) as exc:
        if provider in AUTOMATED_PROVIDER_IDS:
            _continue_generation_queue(request.app.state.library_path, provider)
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except (CodexNativeAuthError, GrokOAuthError) as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.post("/{job_id}/accept", response_model=GenerationJobAcceptResult)
def accept_generation_job(job_id: str, request: Request, require_matching_prompt: bool = False):
    try:
        result = repo(request).accept_result(job_id, require_matching_prompt=require_matching_prompt)
        return GenerationJobAcceptResult(job=_sanitize_generation_job_record(result.job), item=result.item)
    except KeyError as exc:
        raise HTTPException(status_code=404) from exc
    except GenerationJobConflict as exc:
        raise _job_conflict(exc) from exc


@router.post("/{job_id}/accept-into-item", response_model=GenerationJobAcceptResult)
def accept_generation_job_into_item(job_id: str, payload: GenerationJobAcceptIntoItemRequest, request: Request):
    try:
        result = repo(request).accept_result(job_id, target_item_id=payload.item_id)
        return GenerationJobAcceptResult(job=_sanitize_generation_job_record(result.job), item=result.item)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail="Item not found") from exc
    except GenerationJobConflict as exc:
        raise _job_conflict(exc) from exc


@router.post("/{job_id}/accept-as-new-item", response_model=GenerationJobAcceptResult)
def accept_generation_job_as_new_item(job_id: str, request: Request, payload: GenerationJobAcceptAsNewItemRequest | None = None):
    try:
        result = repo(request).accept_result_as_new_item(job_id, payload)
        return GenerationJobAcceptResult(job=_sanitize_generation_job_record(result.job), item=result.item)
    except KeyError as exc:
        raise HTTPException(status_code=404) from exc
    except GenerationJobConflict as exc:
        raise _job_conflict(exc) from exc


@router.post("/{job_id}/cancel", response_model=GenerationJobRecord)
def cancel_generation_job(job_id: str, request: Request):
    try:
        cancelled = repo(request).cancel_job(job_id)
        if cancelled.provider in AUTOMATED_PROVIDER_IDS:
            enqueue_generation_jobs(request.app.state.library_path, provider=cancelled.provider)
        return _sanitize_generation_job_record(cancelled)
    except KeyError as exc:
        raise HTTPException(status_code=404) from exc
    except GenerationJobConflict as exc:
        raise _job_conflict(exc) from exc


@router.post("/{job_id}/mark-failed", response_model=GenerationJobRecord)
def mark_generation_job_failed(job_id: str, request: Request):
    try:
        return _sanitize_generation_job_record(repo(request).mark_stale_running_failed(job_id))
    except KeyError as exc:
        raise HTTPException(status_code=404) from exc
    except GenerationJobConflict as exc:
        raise _job_conflict(exc) from exc


@router.post("/{job_id}/discard", response_model=GenerationJobRecord)
def discard_generation_job(job_id: str, request: Request, check: GenerationDiscardCheck | None = None):
    try:
        repository = repo(request)
        discarded = repository.discard_job(job_id, check=check)
        # A previous discard-and-retry can commit both rows, then hit a
        # locked file before it wakes the worker. Cleanup owns no new job.
        replacement_id = discarded.metadata.get("retried_by_generation_job_id")
        if isinstance(replacement_id, str) and discarded.provider in AUTOMATED_PROVIDER_IDS:
            try:
                retry = repository.get_job(replacement_id)
            except KeyError:
                retry = None
            if (retry and retry.status == "queued" and retry.provider == discarded.provider
                    and retry.metadata.get("retry_of_generation_job_id") == discarded.id
                    and retry.metadata.get("retry_reason") == "discard_and_retry"):
                _continue_generation_queue(request.app.state.library_path, retry.provider)
        return _sanitize_generation_job_record(discarded)
    except KeyError as exc:
        raise HTTPException(status_code=404) from exc
    except GenerationJobConflict as exc:
        raise _job_conflict(exc) from exc


@router.post("/{job_id}/retry", response_model=GenerationJobRecord)
def retry_generation_job(job_id: str, request: Request):
    try:
        retry = repo(request).retry_failed_job(job_id)
        if retry.provider in AUTOMATED_PROVIDER_IDS:
            enqueue_generation_jobs(request.app.state.library_path, provider=retry.provider)
        return _sanitize_generation_job_record(retry)
    except KeyError as exc:
        raise HTTPException(status_code=404) from exc
    except GenerationJobConflict as exc:
        raise _job_conflict(exc) from exc


@router.post("/{job_id}/discard-and-retry", response_model=GenerationJobRetryResult)
def discard_and_retry_generation_job(job_id: str, request: Request, check: GenerationDiscardCheck | None = None):
    try:
        result = repo(request).discard_and_retry_job(job_id, check=check)
        if result.retry_job.provider in AUTOMATED_PROVIDER_IDS:
            enqueue_generation_jobs(request.app.state.library_path, provider=result.retry_job.provider)
        return GenerationJobRetryResult(
            discarded_job=_sanitize_generation_job_record(result.discarded_job),
            retry_job=_sanitize_generation_job_record(result.retry_job),
        )
    except KeyError as exc:
        raise HTTPException(status_code=404) from exc
    except GenerationJobConflict as exc:
        raise _job_conflict(exc) from exc
