from __future__ import annotations

import hashlib
import base64
import binascii
import json
import logging
import math
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path
from contextlib import closing, contextmanager, nullcontext, suppress
from io import BytesIO
from threading import Lock, RLock
from typing import NamedTuple, Sequence

from PIL import Image, UnidentifiedImageError

from backend.config import resolve_library_storage_path
from backend.db import connect
from backend.repositories import ItemRepository, StoredImageInput, item_etag, new_id, now
from backend.schemas import (
    GenerationDiscardCheck,
    GenerationJobAcceptAsNewItemRequest,
    GenerationJobAcceptResult,
    GenerationJobCreate,
    GenerationJobList,
    GenerationJobRecord,
    GenerationJobSetRecord,
    GenerationJobRetryResult,
    GenerationProviderQueueState,
    ImageRecord,
    ItemCreate,
    ItemDetail,
    PromptIn,
)
from backend.services.credential_safety import contains_embedded_credential, sanitize_structured_credentials
from backend.services.library_cleanup import LibraryCleanupService
from backend.services.image_store import (
    MAX_IMAGE_PIXELS, PreparedImage, _atomic_write_bytes, _file_sha256, media_write_lock,
    prepare_image, store_image, store_prepared_image,
)


class _SetMember(NamedTuple):
    """The fields needed to resolve retries and count a set without loading its inputs."""
    id: str
    status: str
    generation_group_id: str | None
    generation_group_index: int | None
    metadata: dict
    generation_group_size: int | None
    provider: str
    source_item_id: str | None

    @classmethod
    def from_row(cls, row) -> _SetMember:
        metadata = _from_json(row["metadata"], {})
        return cls(row["id"], row["status"], row["generation_group_id"],
                   row["generation_group_index"], metadata if isinstance(metadata, dict) else {},
                   row["generation_group_size"], row["provider"], row["source_item_id"])

    def apply_slot(self, row) -> dict:
        return dict(row, generation_group_id=self.generation_group_id,
                    generation_group_index=self.generation_group_index,
                    generation_group_size=self.generation_group_size)


_SET_MEMBER_COLUMNS = """id, status, generation_group_id, generation_group_index, metadata,
                         generation_group_size, provider, source_item_id"""


def _legacy_retry_slots(records: list[_SetMember], conn=None) -> dict[str, _SetMember]:
    """Project verified, ungrouped retries onto their original slots without migrating any rows."""
    known = {record.id: record for record in records}
    roots = [row for row in records if row.generation_group_id and row.generation_group_size
             and row.generation_group_index and 1 <= row.generation_group_index <= row.generation_group_size
             and row.status in {"discarded", "failed"}
             and isinstance(row.metadata.get("retried_by_generation_job_id"), str)]
    if conn is not None:
        # Batch detail and cancel start with physical members only. Skip the
        # legacy lookup completely for current-format batches.
        if all(row.metadata["retried_by_generation_job_id"] in known for row in roots):
            return {}
        for row in conn.execute(f"""
            SELECT {_SET_MEMBER_COLUMNS} FROM generation_jobs
            WHERE generation_group_id IS NULL AND metadata LIKE '%retry_of_generation_job_id%'
        """):
            known[row["id"]] = _SetMember.from_row(row)
    projected = {}
    for root in roots:
        parent = root
        while parent.status in {"failed", "discarded"}:
            target = parent.metadata.get("retried_by_generation_job_id")
            child = known.get(target) if isinstance(target, str) else None
            if (not child or child.id in projected or child.generation_group_id is not None
                    or child.generation_group_index is not None or child.generation_group_size is not None
                    or child.metadata.get("retry_of_generation_job_id") != parent.id
                    or child.provider != parent.provider or child.source_item_id != parent.source_item_id):
                break
            # Do not infer membership when an older host explicitly assigned
            # this retry to a different batch or position in its metadata.
            slot = {"generation_group_id": root.generation_group_id, "generation_group_index": root.generation_group_index,
                    "generation_group_size": root.generation_group_size}
            if any(child.metadata.get(prefix + name) not in (None, value)
                   for name, value in slot.items() for prefix in ("", "retry_")):
                break
            projected[child.id] = child._replace(**slot)
            parent = child
    return projected


def _project_visible_retries(conn, rows) -> dict[str, _SetMember]:
    """Resolve only the parent chains of ungrouped retries on a raw history page."""
    known = {row["id"]: _SetMember.from_row(row) for row in rows
             if row["generation_group_id"] is None and "retry_of_generation_job_id" in (row["metadata"] or "")}
    pending = list(known.values())
    while pending:
        ids = {record.metadata.get("retry_of_generation_job_id") for record in pending
               if isinstance(record.metadata.get("retry_of_generation_job_id"), str)} - known.keys()
        if not ids:
            break
        ancestors = [_SetMember.from_row(row) for row in conn.execute(
            f"SELECT {_SET_MEMBER_COLUMNS} FROM generation_jobs WHERE id IN (SELECT value FROM json_each(?))",
            (_to_json(list(ids)),),
        )]
        known.update((row.id, row) for row in ancestors)
        pending = [row for row in ancestors if row.generation_group_id is None]
    return _legacy_retry_slots(list(known.values())) if known else {}


class _QueueVisibility(NamedTuple):
    condition: str
    params: list[str]
    removed: dict[str, int]
    legacy: dict[str, _SetMember]
    pending_cleanup_count: int


class GenerationJobConflict(ValueError):
    conflict_code: str | None = None


class GenerationUploadLimit(GenerationJobConflict):
    conflict_code = "generation-upload-limit"


@contextmanager
def _reference_problem(index: int):
    """Let a composer identify the affected input without exposing a file path."""
    try:
        yield
    except GenerationUploadLimit:
        raise
    except (GenerationJobConflict, FileNotFoundError) as exc:
        error = exc if isinstance(exc, GenerationJobConflict) else GenerationJobConflict("Missing generation reference")
        error.conflict_code = f"generation-reference-{index}"
        if error is exc:
            raise
        raise error from exc


class GenerationSaveInProgress(GenerationJobConflict):
    conflict_code = "generation-save-in-progress"

    def __init__(self):
        super().__init__("Generation job is already being accepted")


class InterruptedGenerationSave(GenerationJobConflict):
    conflict_code = "generation-save-interrupted"


class GenerationSaveTargetLost(GenerationJobConflict):
    conflict_code = "generation-save-target-lost"

    def __init__(self):
        super().__init__("The target item or image changed during the interrupted save. Download the result or discard it.")


class MissingGenerationReceipt(GenerationJobConflict):
    """Do not dispatch when a tab is looking up an unacknowledged request."""


class GenerationSaveChanged(GenerationJobConflict):
    """A retry changed the request after this result had already been saved."""

    conflict_code = "generation-save-changed"

    def __init__(self):
        super().__init__(
            "This result was already saved. The latest changes were not applied. Open the saved item to edit it."
        )


OPENAI_IMAGES_PROVIDER = "openai_images_api"
MAX_GENERATION_INPUT_IMAGES = 4
MAX_API_UPLOAD_BYTES = 30 * 1024 * 1024
API_IMAGE_FORMATS = {"PNG", "JPEG", "WEBP"}
GENERATION_INPUT_LIMITS = {"xai_grok_oauth": 3}
PreparedReferenceImage = tuple[int, bytes, str, str | None, str | None, str | None]
STALE_RUNNING_JOB_AFTER = timedelta(minutes=10)
STALE_RUNNING_JOB_ERROR = "Generation took too long and may have stalled. Retry to run it again."
GENERATION_RESULT_ROOT = "generation-results"
GENERATION_REFERENCE_ROOT = "generation-references"
GENERATION_INPUT_IMAGE_ROOTS = {GENERATION_RESULT_ROOT, GENERATION_REFERENCE_ROOT}
_ACCEPT_CLAIM_METADATA_KEY = "_generation_accept_claim"
_ACCEPT_CLAIM_TIMESTAMP_METADATA_KEY = "_generation_accept_claim_at"
_ACCEPT_ARTIFACTS_METADATA_KEY = "_generation_accept_artifacts"
_SELECT_JOBS_WITH_DESTINATION = """
    SELECT generation_jobs.*,
           accepted_item.id AS accepted_item_id,
           accepted_item.title AS accepted_item_title
    FROM generation_jobs
    LEFT JOIN images AS accepted_image ON accepted_image.id=generation_jobs.accepted_image_id
    LEFT JOIN items AS accepted_item ON accepted_item.id=accepted_image.item_id
"""
# Persist UTC wall-clock age so a lease remains recoverable after restart.
ACCEPT_CLAIM_LEASE_AFTER = timedelta(minutes=10)
_DISCARD_REPAIR_LOCK = RLock()
_ACTIVE_DISCARDS: set[tuple[Path, str]] = set()
_ACTIVE_DISCARDS_LOCK = Lock()
logger = logging.getLogger(__name__)


def _verify_image_file(path: Path, *, for_api: bool = False) -> str:
    try:
        with Image.open(path) as image:
            image_format = image.format
            image.verify()
    except (UnidentifiedImageError, OSError, ValueError) as exc:
        raise GenerationJobConflict("Generation edit input image is invalid") from exc
    # Some Pillow decoders have no registered MIME type. Never let the
    # native preview fallback below decide whether an API upload is allowed.
    if for_api and image_format not in API_IMAGE_FORMATS:
        raise GenerationUploadLimit("Check image type and combined upload size")
    return Image.MIME.get(image_format or "", "image/png")


def _validate_storeable_image_bytes(data: bytes, *, staging: bool = False) -> tuple[int, int]:
    try:
        with Image.open(BytesIO(data)) as image:
            width, height = image.size
            if width * height > MAX_IMAGE_PIXELS:
                raise GenerationJobConflict(f"Generation image is too large: {width}x{height}")
            # JPEG verify() only checks the header. Decode before publishing
            # success, so a truncated response can't fail later at save time.
            if staging and image.format == "JPEG":
                image.load()
            else:
                image.verify()
            return width, height
    except GenerationJobConflict:
        raise
    except (UnidentifiedImageError, OSError, ValueError, Image.DecompressionBombError) as exc:
        raise GenerationJobConflict("Generation image is invalid") from exc


def _ensure_resolved_child(path: Path, parent: Path) -> None:
    try:
        path.relative_to(parent)
    except ValueError as exc:
        raise GenerationJobConflict("Generation image path is invalid") from exc


def _reject_symlink_path_components(base: Path, relative_path: Path, *, message: str) -> None:
    current = base
    for part in relative_path.parts:
        current = current / part
        if current.is_symlink():
            raise GenerationJobConflict(message)


def resolve_generation_write_path(
    library_path: Path | str,
    relative_path: str,
    *,
    allowed_root: str,
) -> Path:
    rel = Path(relative_path)
    if not relative_path or rel.is_absolute() or ".." in rel.parts or len(rel.parts) < 3 or rel.parts[0] != allowed_root:
        raise GenerationJobConflict("Generation image path is invalid")
    library_abs = Path(library_path).resolve()
    root_path = library_abs / allowed_root
    if root_path.is_symlink():
        raise GenerationJobConflict("Generation image path is invalid")
    _reject_symlink_path_components(library_abs, rel.parent, message="Generation image path is invalid")
    try:
        root_abs = resolve_library_storage_path(library_abs, allowed_root)
        dest_abs = resolve_library_storage_path(library_abs, rel)
    except ValueError as exc:
        raise GenerationJobConflict("Generation image path is invalid") from exc
    if dest_abs.is_symlink():
        raise GenerationJobConflict("Generation image path is invalid")
    if dest_abs.exists():
        _ensure_resolved_child(dest_abs.resolve(), root_abs)
    return dest_abs


def resolve_generation_input_image_path(
    library_path: Path | str,
    result_path: str,
    *,
    allowed_roots: set[str] | None = None,
    for_api: bool = False,
) -> tuple[Path, str]:
    roots = allowed_roots or GENERATION_INPUT_IMAGE_ROOTS
    rel = Path(result_path)
    if not result_path or rel.is_absolute() or ".." in rel.parts or len(rel.parts) < 3 or rel.parts[0] not in roots:
        raise GenerationJobConflict("Generation edit input image path is invalid")
    library_abs = Path(library_path).resolve()
    allowed_root_path = library_abs / rel.parts[0]
    if allowed_root_path.is_symlink():
        raise GenerationJobConflict("Generation edit input image path is invalid")
    _reject_symlink_path_components(library_abs, rel, message="Generation edit input image path is invalid")
    try:
        allowed_root = resolve_library_storage_path(library_abs, rel.parts[0])
        candidate = resolve_library_storage_path(library_abs, rel)
    except ValueError as exc:
        raise GenerationJobConflict("Generation edit input image path is invalid") from exc
    if not candidate.is_file():
        raise GenerationJobConflict("Generation edit input image is missing")
    return candidate, _verify_image_file(candidate, for_api=for_api)


def _to_json(value) -> str:
    return json.dumps(value, ensure_ascii=False)


def _from_json(raw: str | None, fallback):
    if not raw:
        return fallback
    try:
        parsed = json.loads(raw)
        return parsed if parsed is not None else fallback
    except json.JSONDecodeError:
        return fallback


def _classify_error(message: str) -> str:
    lowered = (message or "").lower()
    if lowered.startswith("direct input "):
        return "direct_input"
    if lowered.startswith("direct overlay "):
        return "direct_overlay"
    if lowered.startswith(("direct returned ", "direct requires ", "direct did not return ")):
        return "direct_cutout"
    if any(term in lowered for term in ("rate limit", "rate_limit", "rate-limit", "too many", "slow down", "retry later", "429")):
        return "rate_limited"
    if any(term in lowered for term in ("timeout", "timed out")):
        return "provider_timeout"
    if any(term in lowered for term in ("unavailable", "temporarily", "gateway", "500", "502", "503", "504")):
        return "provider_unavailable"
    if any(term in lowered for term in ("policy", "safety", "not allowed", "violat")):
        return "policy_violation"
    if any(term in lowered for term in (
        "auth",
        "login",
        "token",
        "credential",
        "unauthorized",
        "forbidden",
        "permission denied",
        "invalid_grant",
        "invalid grant",
        "api key",
        "api_key",
        "apikey",
        "401",
        "403",
    )) or _contains_sensitive_error_material(message):
        return "auth_required"
    if "refus" in lowered:
        return "policy_violation"
    return "unknown"


_SENSITIVE_ERROR_MARKERS = (
    "bearer",
    "authorization",
    "access_token",
    "refresh_token",
    "id_token",
    "authorization_code",
    "code_verifier",
    "device_auth_id",
    "user_code",
    "api key",
    "api_key",
    "apikey",
    "client secret",
    "client_secret",
    "cookie",
    "session",
    "session token",
    "session_token",
    "session id",
    "session_id",
    "password",
)
_SENSITIVE_ERROR_PATTERNS = (
    re.compile(r"\bsk-[A-Za-z0-9_-]{8,}\b", re.IGNORECASE),
    re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b"),
    re.compile(r"(?:^|[?&,\s{])[\"']?(?:token|secret|password|key)[\"']?\s*[:=]\s*[\"']?[^\s,;&}\"']+", re.IGNORECASE),
)


def _contains_sensitive_error_material(error: str) -> bool:
    message = str(error or "")
    lowered = message.lower()
    return contains_embedded_credential(message) or any(marker in lowered for marker in _SENSITIVE_ERROR_MARKERS) or any(
        pattern.search(message) for pattern in _SENSITIVE_ERROR_PATTERNS
    )


def sanitize_generation_error(error: str) -> str:
    message = str(error or "Generation failed")
    if _contains_sensitive_error_material(message):
        return "Generation failed; provider returned a credential-related error"
    return message[:1000]


def reported_image_quality(image: dict, envelope: dict) -> str | None:
    """A response may report a level the provider doesn't offer as an input."""
    for entry in (image, envelope):
        value = entry.get("quality")
        if isinstance(value, str) and value.strip().lower() in {"auto", "low", "medium", "standard", "high", "xhigh", "max"}:
            return value.strip().lower()
    return None


def sanitize_generation_parameters(parameters: object, *, redact_image_data: bool = False) -> dict:
    return sanitize_structured_credentials(parameters, redact_image_data=redact_image_data)


def _has_private_cutout_inputs(parameters: dict) -> bool:
    edit = parameters.get("image_edit")
    return isinstance(edit, dict) and (edit.get("mode") in ("refine", "local_cutout") or is_direct_cutout(parameters))


def is_canvas_edit(parameters: dict) -> bool:
    edit = parameters.get("image_edit")
    return isinstance(edit, dict) and edit.get("mode") in ("whole", "notes", "erase")


def canvas_source_sha256(job: GenerationJobRecord, spec: dict, library_path: Path) -> str:
    """Recover the checksum of an editor snapshot, including pre-digest jobs."""
    if spec.get("source_sha256"):
        return spec["source_sha256"]
    path = Path(spec.get("result_path") or "")
    owner_id = job.metadata.get("legacy_edit_source_id", job.id)
    if len(path.parts) != 3 or path.parts[:2] != (GENERATION_REFERENCE_ROOT, owner_id):
        raise GenerationJobConflict("Reopen the source image to edit it again")
    for item in job.metadata.get("reference_image_copies", []):
        if isinstance(item, dict) and item.get("copied_path") == path.as_posix() and item.get("sha256"):
            return item["sha256"]
    # Older gallery snapshots have no copy metadata. Only accept the exact
    # job-owned filename and content recorded by the historical gallery clone.
    if spec.get("cloned_from_library") and spec.get("image_id") and spec.get("source") == "library":
        source, _ = resolve_generation_input_image_path(library_path, path.as_posix())
        digest = hashlib.sha256(source.read_bytes()).hexdigest()
        if path.stem == f"from-library-{spec['image_id']}-{digest[:12]}":
            return digest
    raise GenerationJobConflict("This generation reference is no longer available")


def is_direct_cutout(parameters: dict) -> bool:
    edit = parameters.get("image_edit")
    return isinstance(edit, dict) and edit.get("mode") == "cutout" and edit.get("method") == "direct"


LOCAL_EDIT_MODES = ("resize", "refine", "local_cutout")


def is_subject_cutout(job: GenerationJobRecord) -> bool:
    edit = job.parameters.get("image_edit")
    return isinstance(edit, dict) and edit.get("mode") == "local_cutout" and edit.get("method") == "subject"


def _generation_provenance_parameters(parameters: dict) -> dict:
    # Working marks belong to the job, not the saved card or its exports.
    edit = parameters.get("image_edit")
    if _has_private_cutout_inputs(parameters):
        # The pre-cutout image and working cutout are local editor snapshots,
        # not reusable generation references on the saved card.
        parameters = {key: value for key, value in parameters.items() if key != "input_images"}
    if isinstance(edit, dict) and edit.get("mode") in ("whole", "notes", "selection", "erase", "refine", "local_cutout"):
        summary = {"mode": edit["mode"]}
        if edit["mode"] == "refine" and edit.get("method") == "overlay":
            summary["method"] = "overlay"
        parameters = {**parameters, "image_edit": summary}
    return sanitize_generation_parameters(parameters, redact_image_data=True)


def _saved_variant_prompts(prompts: list[PromptIn], provenance: dict) -> list[PromptIn]:
    # The first stored prompt is displayed by default. It can be a translation.
    usable = [i for i, prompt in enumerate(prompts) if prompt.text.strip()]
    if not usable:
        raise GenerationJobConflict("Provide a non-empty prompt to save the result")
    originals = [i for i in usable if prompts[i].is_original]
    if len(originals) > 1:
        raise GenerationJobConflict("Choose one original prompt to save the result")
    primary = next((i for i in usable if prompts[i].is_primary), usable[0])
    original = originals[0] if originals else primary
    result = []
    for index, prompt in enumerate(prompts):
        details = sanitize_generation_parameters(prompt.provenance, redact_image_data=True)
        details.update(provenance, source_language=prompts[original].language)
        result.append(PromptIn(
            language=prompt.language, text=prompt.text, is_primary=index == primary,
            is_original=index == original, provenance=details,
        ))
    result.insert(0, result.pop(primary))
    return result


def _parse_timestamp(value: str | None) -> datetime | None:
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _accept_claim_info(metadata: dict, updated_at: str | None) -> tuple[object, datetime | None, bool]:
    """Return (token, claimed_at, present), including legacy bare-token claims.

    New claims keep the token in the existing metadata key and persist their
    wall-clock lease start in a companion key. Older claims have no companion
    timestamp, so their row update time is the safest available age signal.
    """
    if not isinstance(metadata, dict):
        return None, None, False
    raw_claim = metadata.get(_ACCEPT_CLAIM_METADATA_KEY)
    if not raw_claim:
        return None, None, False
    token = raw_claim
    timestamp_value = metadata.get(_ACCEPT_CLAIM_TIMESTAMP_METADATA_KEY)
    claimed_at = _parse_timestamp(timestamp_value) if isinstance(timestamp_value, str) else None
    if isinstance(raw_claim, dict):
        token = raw_claim.get("token") or raw_claim.get("claim_token")
        if claimed_at is None:
            for key in ("claimed_at", "created_at", "timestamp"):
                nested_timestamp = raw_claim.get(key)
                if isinstance(nested_timestamp, str):
                    claimed_at = _parse_timestamp(nested_timestamp)
                    if claimed_at is not None:
                        break
    if claimed_at is None:
        claimed_at = _parse_timestamp(updated_at)
    return token, claimed_at, True


def _accept_claim_mode(metadata: dict) -> str | None:
    if not isinstance(metadata, dict):
        return None
    raw_claim = metadata.get(_ACCEPT_CLAIM_METADATA_KEY)
    if isinstance(raw_claim, dict) and raw_claim.get("mode") in {"existing_item", "new_item"}:
        return raw_claim["mode"]
    artifacts = metadata.get(_ACCEPT_ARTIFACTS_METADATA_KEY)
    if isinstance(artifacts, dict) and artifacts.get("mode") in {"existing_item", "new_item"}:
        return artifacts["mode"]
    return None


def _legacy_accept_claim(metadata: dict) -> bool:
    claim = metadata.get(_ACCEPT_CLAIM_METADATA_KEY)
    return bool(claim) and not (isinstance(claim, dict) and claim.get("atomic") is True)


def _accept_claim_is_stale(metadata: dict, updated_at: str | None) -> bool:
    _, claimed_at, present = _accept_claim_info(metadata, updated_at)
    if not present or claimed_at is None:
        return False
    return datetime.now(timezone.utc) - claimed_at >= ACCEPT_CLAIM_LEASE_AFTER


class GenerationJobRepository:

    def __init__(self, library_path: Path | str):
        self.library_path = Path(library_path)
        # ItemRepository initializes the same database, including migrations.
        self.items = ItemRepository(self.library_path)

    def create_once(self, payload: GenerationJobCreate, request_id: str, count: int | None, *, recover_only: bool = False):
        """Return the durable result and whether this call actually inserted it.

        A receipt replay can recover a lost response. It can never authorize
        another paid execution, even if the original record still says queued.
        """
        fingerprint = hashlib.sha256(json.dumps(
            {"job": payload.model_dump(), "count": count}, sort_keys=True, separators=(",", ":"),
        ).encode("utf-8")).hexdigest()
        with connect(self.library_path) as conn:
            # Serialize creation and commit the request receipt with its jobs.
            # A lost response or a competing process must not create new jobs.
            conn.execute("BEGIN IMMEDIATE")
            existing = conn.execute(
                "SELECT payload_hash, result_id FROM generation_creation_requests WHERE request_id=?",
                (request_id,),
            ).fetchone()
            if existing:
                if existing["payload_hash"] != fingerprint:
                    raise GenerationJobConflict("Generation request ID was already used with different content")
                if existing["result_id"] == "":
                    raise MissingGenerationReceipt("This request is closed. Check API usage before sending again.")
                try:
                    return (self.get_job(existing["result_id"], _connection=conn) if count is None
                            else self.get_generation_set(existing["result_id"], _connection=conn)), False
                except KeyError as exc:
                    raise GenerationJobConflict("Original generation request is no longer available; it will not be recreated") from exc
            if recover_only:
                # A receipt lookup can overtake the original POST. Close its
                # UUID in this transaction before allowing the tab to release
                # it. An empty result ID cannot identify a real job or set.
                conn.execute(
                    "INSERT INTO generation_creation_requests(request_id, payload_hash, result_id, created_at) VALUES(?,?,?,?)",
                    (request_id, fingerprint, "", now()),
                )
                conn.commit()
                raise MissingGenerationReceipt("No matching receipt in this library. Check API usage before sending again.")
            if payload.provider == OPENAI_IMAGES_PROVIDER:
                payload = self._verified_sources(payload, conn)
            else:
                payload = self._prepare_draft_sources(payload, conn)
            created_ids = []
            try:
                if count is None:
                    # Reserve the ID before the first snapshot. A later reference
                    # can fail validation before _create_job inserts a row.
                    job_id = new_id("gen")
                    directory = self.library_path / GENERATION_REFERENCE_ROOT / job_id
                    if directory.exists() or directory.is_symlink():
                        raise GenerationJobConflict("A reference directory already exists for this request")
                    created_ids.append(job_id)
                    result = self._create_job(payload, _connection=conn, _job_id=job_id)
                    result_id = result.id
                else:
                    result = self._create_job_set(payload, count, _connection=conn)
                    created_ids.extend(job.id for job in result.jobs)
                    result_id = result.generation_group_id
                conn.execute(
                    "INSERT INTO generation_creation_requests(request_id, payload_hash, result_id, created_at) VALUES(?,?,?,?)",
                    (request_id, fingerprint, result_id, now()),
                )
                conn.commit()
            except Exception:
                conn.rollback()
                for job_id in created_ids:
                    # Do not remove references if a commit actually survived.
                    if conn.execute("SELECT 1 FROM generation_jobs WHERE id=?", (job_id,)).fetchone() is None:
                        self._cleanup_generation_reference_clones(job_id)
                raise
            return result, True

    def _prepare_draft_sources(self, payload, conn=None):
        images = payload.parameters.get("input_images")
        if isinstance(images, list) and any(isinstance(spec, dict) and "draft_result_path" in spec for spec in images):
            return self._verified_sources(payload, conn, drafts_only=True)
        return payload

    def _draft_owner(self, path, digest, conn):
        # A generated attachment is held in the composing tab. Another tab
        # may discard the file before submission, but cannot change its digest.
        if isinstance(path, str) and self._is_generation_result_path(path):
            try:
                owner = self.get_job(Path(path).parts[1], _connection=conn)
            except KeyError:
                pass
            else:
                if owner.status in {"succeeded", "accepted"} and owner.result_path == path and owner.result_sha256 == digest:
                    return owner.id
                if (owner.status == "discarded" and owner.metadata.get("discarded_result_path") == path
                        and owner.metadata.get("discarded_result_sha256") == digest):
                    return owner.id
        raise GenerationJobConflict("The draft reference no longer matches its source")

    def _verified_sources(self, payload: GenerationJobCreate, conn, *, drafts_only=False) -> GenerationJobCreate:
        """Authorize only named originals and intact, recorded generation outputs.

        Check after receipt replay so a lost acknowledgement is recoverable even
        after the source was discarded. Bind the bytes used later by the worker.
        """
        inputs = []
        images = payload.parameters.get("input_images", [])
        input_limit = GENERATION_INPUT_LIMITS.get(payload.provider, MAX_GENERATION_INPUT_IMAGES)
        if len(images) > input_limit:
            raise GenerationJobConflict(f"Generation edit supports up to {input_limit} input images")
        formats = {"data:image/png;base64": ".png", "data:image/jpeg;base64": ".jpg",
                   "data:image/webp;base64": ".webp"}
        if drafts_only:
            # Native generation reuses staged originals, including GIF and BMP. Only
            # the direct API applies a single upload budget to all inputs.
            formats["data:image/gif;base64"] = ".gif"
            formats["data:image/bmp;base64"] = ".bmp"
        paid = payload.provider == OPENAI_IMAGES_PROVIDER
        remaining = MAX_API_UPLOAD_BYTES
        for index, raw in enumerate(images, 1):
            if drafts_only and (not isinstance(raw, dict) or "draft_result_path" not in raw):
                inputs.append(raw)
                continue
            spec = dict(raw)
            recorded_file = None
            if "draft_result_path" in spec and (
                spec.get("source") != "generated_result" or not isinstance(spec.get("data_url"), str)
                or not spec["data_url"] or spec.get("result_path") or spec.get("image_id") or "image_edit" in payload.parameters
            ):
                raise GenerationJobConflict("Choose one draft result per reference")
            if spec.get("data_url"):
                # Decode once per submission. Each job retains a verified file
                # for history, never a copy of the large data URL in SQLite.
                header, _, encoded = spec.pop("data_url").partition(",")
                suffix = formats.get(header)
                if drafts_only:
                    remaining = MAX_API_UPLOAD_BYTES
                if not suffix or not encoded or len(encoded) > 4 * ((remaining + 2) // 3):
                    raise GenerationUploadLimit("Check image type and combined upload size")
                try:
                    data = base64.b64decode(encoded, validate=True)
                    remaining -= len(data)
                    if remaining < 0:
                        raise GenerationUploadLimit("Combined uploads exceed the limit")
                    with Image.open(BytesIO(data)) as image:
                        if paid and image.format not in API_IMAGE_FORMATS:
                            raise GenerationUploadLimit("Check image type and combined upload size")
                        if image.width * image.height > MAX_IMAGE_PIXELS or Image.MIME.get(image.format) != header[5:-7]:
                            raise GenerationJobConflict("Check image type and dimensions")
                        image.verify()
                except GenerationJobConflict:
                    raise
                except (Image.DecompressionBombError, OSError, ValueError, SyntaxError) as exc:
                    raise GenerationJobConflict("Invalid API reference image") from exc
                spec.update(source="uploaded", upload_bytes=data, upload_suffix=suffix,
                            source_sha256=hashlib.sha256(data).hexdigest())
                if "draft_result_path" in spec:
                    source_path = spec.pop("draft_result_path")
                    with _reference_problem(index):
                        source_id = self._draft_owner(source_path, spec["source_sha256"], conn)
                    spec.update(source="generated_result", source_result_path=source_path,
                                source_generation_job_id=source_id, cloned_from_generation_result=True)
            elif spec.get("image_id"):
                with _reference_problem(index):
                    image, recorded_file, _ = self.resolve_library_reference(spec["image_id"], for_api=paid)
                spec["source_sha256"] = image.file_sha256
            elif spec.get("result_path"):
                path = Path(spec["result_path"])
                if len(path.parts) != 3 or path.parts[0] not in GENERATION_INPUT_IMAGE_ROOTS:
                    raise GenerationJobConflict("Choose a recorded image result")
                with _reference_problem(index):
                    try:
                        owner = self.get_job(path.parts[1], _connection=conn)
                    except KeyError as exc:
                        raise GenerationJobConflict("Choose a recorded image result") from exc
                digest = None
                if path.parts[0] == GENERATION_RESULT_ROOT:
                    if owner.status in ("succeeded", "accepted") and owner.result_path == path.as_posix():
                        digest = owner.result_sha256
                else:
                    # 'Use these settings' can refer to a retained copy after
                    # its original result has been discarded.
                    for item in owner.metadata.get("reference_image_copies", []):
                        if isinstance(item, dict) and item.get("copied_path") == path.as_posix():
                            digest = item.get("sha256")
                            break
                    if not digest and (owner.provider == OPENAI_IMAGES_PROVIDER or is_direct_cutout(owner.parameters)
                                       or is_canvas_edit(owner.parameters)):
                        for item in owner.parameters.get("input_images", []):
                            if isinstance(item, dict) and item.get("result_path") == path.as_posix():
                                digest = (canvas_source_sha256(owner, item, self.library_path)
                                          if is_canvas_edit(owner.parameters) else item.get("source_sha256"))
                                break
                if not digest:
                    with _reference_problem(index):
                        raise GenerationJobConflict("This generation reference is no longer available")
                spec["source_sha256"] = digest
                if paid:
                    with _reference_problem(index):
                        recorded_file, _ = resolve_generation_input_image_path(self.library_path, path.as_posix(), for_api=True)
            # Restoring a draft can replace an inline upload with a recorded
            # path. Count the actual original once, before creating any jobs.
            if paid and recorded_file is not None:
                with _reference_problem(index):
                    remaining -= recorded_file.stat().st_size
                if remaining < 0:
                    raise GenerationUploadLimit("Check image type and combined upload size")
            inputs.append(spec)
        return payload.model_copy(update={"parameters": {**payload.parameters, "input_images": inputs}})

    def create_job(self, payload: GenerationJobCreate, *, request_id: str | None = None) -> GenerationJobRecord:
        if request_id:
            return self.create_once(payload, request_id, None)[0]
        return self._create_job(self._prepare_draft_sources(payload))

    def _refinement_sources(self, parameters, conn):
        # Never use an arbitrary second file as the restore brush. Both
        # snapshots must be from the selected, completed cutout revision.
        current, original = parameters["input_images"]
        path = Path(current["result_path"])
        if len(path.parts) != 3 or path.parts[0] != GENERATION_RESULT_ROOT:
            raise GenerationJobConflict("Choose a completed cutout")
        try:
            parent = self.get_job(path.parts[1], _connection=conn)
        except KeyError as exc:
            raise GenerationJobConflict("Cutout is unavailable") from exc
        if parameters["image_edit"].get("method") == "overlay" and (
            not is_direct_cutout(parent.parameters) or parent.metadata.get("generation_route") != "images"
        ):
            raise GenerationJobConflict("Choose a completed Direct cutout")
        refs = parent.parameters.get("input_images")
        if (parent.status not in ("succeeded", "accepted") or not parent.result_sha256
                or parent.result_path != current["result_path"]
                or (parent.parameters.get("image_edit") or {}).get("mode") not in ("cutout", "refine", "local_cutout")
                or not refs or refs[-1].get("result_path") != original["result_path"]):
            raise GenerationJobConflict("Choose the original saved with this cutout")
        raw_path = Path(original["result_path"])
        if len(raw_path.parts) != 3 or raw_path.parts[:2] != (GENERATION_REFERENCE_ROOT, parent.id):
            raise GenerationJobConflict("Cutout input is unavailable")
        digest = refs[-1].get("source_sha256")
        if not digest:
            digest = next((item.get("sha256") for item in parent.metadata.get("reference_image_copies", [])
                           if item.get("copied_path") == original["result_path"]), None)
        if not digest:
            raise GenerationJobConflict("Cutout input could not be verified")
        return [{"source": "generated", "result_path": current["result_path"], "source_sha256": parent.result_sha256},
                {"source": "generated", "result_path": original["result_path"], "source_sha256": digest}]

    def _create_job(self, payload: GenerationJobCreate, *, _connection=None, _job_id=None) -> GenerationJobRecord:
        if payload.source_item_id:
            self.items.get_item(payload.source_item_id)
        parameters = sanitize_generation_parameters(payload.parameters)
        from backend.services.image_edit import validate_edit, open_edit_image
        try:
            validate_edit(parameters, payload.provider)
            if parameters.get("image_edit", {}).get("mode") == "refine":
                parameters["input_images"] = self._refinement_sources(parameters, _connection)
            elif "image_edit" in parameters:
                if (parameters["image_edit"]["mode"] == "local_cutout" or is_direct_cutout(parameters)
                        or (is_canvas_edit(parameters) and payload.provider != OPENAI_IMAGES_PROVIDER)):
                    # Only client input must be exclusive. After admission a
                    # gallery reference also has its own verified result_path.
                    source = parameters["input_images"][0]
                    if source.get("image_id") and source.get("result_path"):
                        raise ValueError("Choose a single recorded source")
                    checked = payload.model_copy(update={"parameters": parameters})
                    parameters = self._verified_sources(checked, _connection).parameters
                spec = parameters["input_images"][0]
                if spec.get("image_id"):
                    _, source_path, _ = self.resolve_library_reference(spec["image_id"])
                else:
                    source_path, _ = resolve_generation_input_image_path(self.library_path, spec["result_path"])
                open_edit_image(source_path.read_bytes())
        except (ValueError, OSError, KeyError) as exc:
            raise GenerationJobConflict("Invalid image editor input: " + str(exc)) from exc
        input_images = parameters.get("input_images")
        input_limit = GENERATION_INPUT_LIMITS.get(payload.provider, MAX_GENERATION_INPUT_IMAGES)
        if isinstance(input_images, list) and len(input_images) > input_limit:
            raise GenerationJobConflict(f"Generation edit supports up to {input_limit} input images")
        job_id = _job_id or new_id("gen")
        prepared_parameters, library_reference_ids = self._prepare_library_reference_inputs(job_id, parameters)
        prepared_parameters, reference_image_copies = self._prepare_reference_input_clones(job_id, prepared_parameters, paid=payload.provider == OPENAI_IMAGES_PROVIDER)
        prepared_parameters = sanitize_generation_parameters(prepared_parameters)
        metadata = {"reference_image_copies": reference_image_copies} if reference_image_copies else {}
        timestamp = now()
        with nullcontext(_connection) if _connection is not None else connect(self.library_path) as conn:
            conn.execute(
                """
                INSERT INTO generation_jobs(
                    id, source_item_id, mode, provider, model, status, prompt_language,
                    prompt_text, edited_prompt_text, reference_image_ids, parameters,
                    metadata, created_at, updated_at
                ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                """,
                (
                    job_id,
                    payload.source_item_id,
                    payload.mode,
                    payload.provider,
                    payload.model,
                    "queued",
                    payload.prompt_language,
                    payload.prompt_text,
                    payload.edited_prompt_text,
                    _to_json(library_reference_ids or payload.reference_image_ids),
                    _to_json(prepared_parameters),
                    _to_json(metadata),
                    timestamp,
                    timestamp,
                ),
            )
            if _connection is None:
                conn.commit()
        return self.get_job(job_id, _connection=_connection)

    def _prepare_library_reference_inputs(self, job_id: str, parameters: dict) -> tuple[dict, list[str]]:
        prepared = dict(parameters or {})
        raw_images = prepared.get("input_images")
        if not isinstance(raw_images, list):
            return prepared, []
        library_reference_ids: list[str] = []
        input_specs = []
        for index, raw in enumerate(raw_images, 1):
            if not isinstance(raw, dict):
                input_specs.append(raw)
                continue
            spec = dict(raw)
            image_id = spec.get("image_id")
            if spec.get("source") == "library" or image_id:
                if not isinstance(image_id, str) or not image_id:
                    raise GenerationJobConflict("Library generation reference requires image_id")
                try:
                    image = self.items.get_image(image_id)
                except KeyError as exc:
                    preserved_result_path = spec.get("result_path")
                    if isinstance(preserved_result_path, str) and preserved_result_path:
                        with _reference_problem(index):
                            resolve_generation_input_image_path(self.library_path, preserved_result_path)
                        input_specs.append(spec)
                        continue
                    with _reference_problem(index):
                        raise GenerationJobConflict("Library generation reference image not found") from exc
                with _reference_problem(index):
                    source_path, _ = resolve_generation_input_image_path(
                        self.library_path,
                        image.original_path,
                        allowed_roots={"originals"},
                    )
                    data = source_path.read_bytes()
                sha = hashlib.sha256(data).hexdigest()
                if "source_sha256" in spec:
                    if spec["source_sha256"] and spec["source_sha256"] != sha:
                        raise GenerationJobConflict("The selected library image has changed")
                    # Older libraries may have a NULL file_sha256. Bind the
                    # actual snapshot without altering the original image row.
                    spec["source_sha256"] = sha
                suffix = Path(image.original_path).suffix.lower()
                if suffix not in {".png", ".jpg", ".jpeg", ".webp", ".gif"}:
                    suffix = ".png"
                copied_rel = Path(GENERATION_REFERENCE_ROOT) / job_id / f"from-library-{image.id}-{sha[:12]}{suffix}"
                copied_path = resolve_generation_write_path(
                    self.library_path,
                    copied_rel.as_posix(),
                    allowed_root=GENERATION_REFERENCE_ROOT,
                )
                copied_path.parent.mkdir(parents=True, exist_ok=True)
                if copied_path.exists() and hashlib.sha256(copied_path.read_bytes()).hexdigest() != sha:
                    raise GenerationJobConflict("Reference clone path collision")
                if not copied_path.exists():
                    copied_path.write_bytes(data)
                if prepared.get("image_edit", {}).get("mode") in ("cutout", "local_cutout"):
                    spec["source_sha256"] = sha
                spec.update({
                    "source": "library",
                    "image_id": image.id,
                    "source_item_id": image.item_id,
                    "role": image.role,
                    "name": str(spec.get("name") or f"Library image {len(library_reference_ids) + 1}"),
                    "source_original_path": image.original_path,
                    "result_path": copied_rel.as_posix(),
                    "preview_path": copied_rel.as_posix(),
                    "cloned_from_library": True,
                })
                library_reference_ids.append(image.id)
            input_specs.append(spec)
        prepared["input_images"] = input_specs
        return prepared, library_reference_ids

    def resolve_library_reference(self, image_id: str, *, for_api: bool = False):
        try:
            image = self.items.get_image(image_id)
        except KeyError as exc:
            raise GenerationJobConflict("Library generation reference image not found") from exc
        path, mime_type = resolve_generation_input_image_path(
            self.library_path,
            image.original_path,
            allowed_roots={"originals"},
            for_api=for_api,
        )
        return image, path, mime_type

    def _is_generation_result_path(self, value: str) -> bool:
        path = Path(value)
        return (
            not path.is_absolute()
            and ".." not in path.parts
            and len(path.parts) >= 3
            and path.parts[0] == GENERATION_RESULT_ROOT
        )

    def _clone_generation_result_input(
        self, *, job_id: str, result_path: str, name: str | None = None, expected_sha256: str | None = None,
    ) -> tuple[str, dict] | None:
        if not expected_sha256 and not self._is_generation_result_path(result_path):
            return None
        source_rel = Path(result_path)
        source_abs, _ = resolve_generation_input_image_path(
            self.library_path,
            result_path,
            allowed_roots=GENERATION_INPUT_IMAGE_ROOTS if expected_sha256 else {GENERATION_RESULT_ROOT},
        )
        try:
            data = source_abs.read_bytes()
        except FileNotFoundError as exc:
            raise GenerationJobConflict("Generation reference source image is missing") from exc
        sha = hashlib.sha256(data).hexdigest()
        if expected_sha256 and sha != expected_sha256:
            raise GenerationJobConflict("The selected generation image has changed")
        suffix = source_rel.suffix.lower() or Path(name or "reference.png").suffix.lower() or ".png"
        if suffix not in {".png", ".jpg", ".jpeg", ".webp", ".gif"}:
            suffix = ".png"
        source_job_id = source_rel.parts[1]
        dest_rel = Path(GENERATION_REFERENCE_ROOT) / job_id / f"from-{source_job_id}-{sha[:12]}{suffix}"
        dest_abs = resolve_generation_write_path(
            self.library_path,
            dest_rel.as_posix(),
            allowed_root=GENERATION_REFERENCE_ROOT,
        )
        dest_abs.parent.mkdir(parents=True, exist_ok=True)
        if not dest_abs.exists() or hashlib.sha256(dest_abs.read_bytes()).hexdigest() != sha:
            _atomic_write_bytes(dest_abs, data)
        copy_meta = {
            "source_generation_job_id": source_job_id,
            "source_result_path": source_rel.as_posix(),
            "copied_path": dest_rel.as_posix(),
            "sha256": sha,
        }
        return dest_rel.as_posix(), copy_meta

    def _prepare_reference_input_clones(
        self, job_id: str, parameters: dict, *, paid: bool = False,
    ) -> tuple[dict, list[dict]]:
        prepared = dict(parameters or {})
        raw_images = prepared.get("input_images")
        if not isinstance(raw_images, list):
            return prepared, []
        cloned_specs = []
        copy_metadata = []
        for index, raw in enumerate(raw_images, 1):
            if not isinstance(raw, dict):
                cloned_specs.append(raw)
                continue
            spec = dict(raw)
            if isinstance(spec.get("upload_bytes"), bytes) and (paid or spec.get("cloned_from_generation_result")):
                data = spec.pop("upload_bytes")
                filename = f"upload-{spec['source_sha256']}{spec.pop('upload_suffix')}"
                relative = (Path(GENERATION_REFERENCE_ROOT) / job_id / filename).as_posix()
                target = resolve_generation_write_path(self.library_path, relative, allowed_root=GENERATION_REFERENCE_ROOT)
                target.parent.mkdir(parents=True, exist_ok=True)
                _atomic_write_bytes(target, data)
                spec.update(result_path=relative, preview_path=relative)
                if spec.get("cloned_from_generation_result"):
                    copy_metadata.append({
                        "source_generation_job_id": spec["source_generation_job_id"],
                        "source_result_path": spec["source_result_path"],
                        "copied_path": relative,
                        "sha256": spec["source_sha256"],
                    })
                cloned_specs.append(spec)
                continue
            result_path = spec.get("result_path")
            if isinstance(result_path, str) and result_path:
                # A fresh library reference already belongs to this job. On
                # retry, verify and copy the previous job's working snapshot.
                verified_snapshot = (_has_private_cutout_inputs(prepared) or is_canvas_edit(prepared)) and (
                    Path(result_path).parts[:2] != (GENERATION_REFERENCE_ROOT, job_id)
                )
                # Large or unusual originals can be referenced by their recorded
                # path. Bind the copy to the bytes seen when composing the draft.
                recorded_result = spec.get("source") == "generated_result" and self._is_generation_result_path(result_path)
                with _reference_problem(index):
                    clone = self._clone_generation_result_input(
                        job_id=job_id, result_path=result_path, name=str(spec.get("name") or ""),
                        expected_sha256=spec.get("source_sha256") if (
                            (paid and not spec.get("image_id")) or verified_snapshot or recorded_result
                        ) else None,
                    )
                if clone is not None:
                    copied_path, meta = clone
                    spec["result_path"] = copied_path
                    if prepared.get("image_edit", {}).get("mode") in ("cutout", "local_cutout"):
                        spec["source_sha256"] = meta["sha256"]
                    if spec.get("preview_path") == result_path:
                        spec["preview_path"] = copied_path
                    spec["source_result_path"] = result_path
                    spec["source_generation_job_id"] = meta["source_generation_job_id"]
                    spec["cloned_from_generation_result"] = True
                    copy_metadata.append(meta)
                else:
                    with _reference_problem(index):
                        resolve_generation_input_image_path(self.library_path, result_path)
            cloned_specs.append(spec)
        prepared["input_images"] = cloned_specs
        return prepared, copy_metadata

    def get_job(self, job_id: str, *, _connection=None, project_retry: bool = False) -> GenerationJobRecord:
        with nullcontext(_connection) if _connection is not None else closing(connect(self.library_path)) as conn:
            row = conn.execute(f"{_SELECT_JOBS_WITH_DESTINATION} WHERE generation_jobs.id=?", (job_id,)).fetchone()
            if row and project_retry:
                slot = _project_visible_retries(conn, [row]).get(job_id)
                if slot:
                    row = slot.apply_slot(row)
        if row is None:
            raise KeyError(job_id)
        return self._record_from_row(row)

    def get_generation_set(self, generation_group_id: str, *, _connection=None) -> GenerationJobSetRecord:
        with nullcontext(_connection) if _connection is not None else closing(connect(self.library_path)) as conn:
            if _connection is None:
                conn.execute("BEGIN")
            group = conn.execute(
                "SELECT * FROM generation_sets WHERE generation_group_id=?",
                (generation_group_id,),
            ).fetchone()
            if group is None:
                raise KeyError(generation_group_id)
            rows = conn.execute(
                f"{_SELECT_JOBS_WITH_DESTINATION} WHERE generation_group_id=? ORDER BY generation_group_index ASC",
                (generation_group_id,),
            ).fetchall()
            legacy = _legacy_retry_slots([_SetMember.from_row(row) for row in rows], conn)
            if legacy:
                rows.extend(legacy[row["id"]].apply_slot(row) for row in conn.execute(
                    f"{_SELECT_JOBS_WITH_DESTINATION} WHERE generation_jobs.id IN (SELECT value FROM json_each(?))",
                    (_to_json(list(legacy)),),
                ))
                rows.sort(key=lambda row: row["generation_group_index"] or 0)
        return self._generation_set_from_rows(group, rows)

    def cancel_generation_set(self, generation_group_id: str) -> GenerationJobSetRecord:
        timestamp = now()
        with connect(self.library_path) as conn:
            conn.execute("BEGIN IMMEDIATE")
            group = conn.execute(
                "SELECT * FROM generation_sets WHERE generation_group_id=?",
                (generation_group_id,),
            ).fetchone()
            if group is None:
                raise KeyError(generation_group_id)
            members = [_SetMember.from_row(row) for row in conn.execute(
                f"SELECT {_SET_MEMBER_COLUMNS} FROM generation_jobs WHERE generation_group_id=?", (generation_group_id,),
            )]
            legacy = _legacy_retry_slots(members, conn)
            changed = conn.execute(
                """
                UPDATE generation_jobs
                SET status='cancelled', cancelled_at=?, completed_at=?, updated_at=?
                WHERE (generation_group_id=? OR id IN (SELECT value FROM json_each(?)))
                  AND (status='queued' OR (status='running' AND provider<>?))
                """,
                (timestamp, timestamp, timestamp, generation_group_id, _to_json(list(legacy)), OPENAI_IMAGES_PROVIDER),
            )
            conn.execute(
                "UPDATE generation_sets SET updated_at=? WHERE generation_group_id=?",
                (timestamp, generation_group_id),
            )
            conn.commit()
        return self.get_generation_set(generation_group_id).model_copy(update={"cancelled_now": changed.rowcount})

    @staticmethod
    def _current_generation_set_records(
        records: Sequence[GenerationJobRecord | _SetMember],
        *,
        include_standalone: bool = False,
    ) -> list[GenerationJobRecord | _SetMember]:
        records_by_id = {record.id: record for record in records}
        valid_replacements: dict[str, str] = {}
        for record in records:
            replacement_id = record.metadata.get("retried_by_generation_job_id")
            if (
                record.status not in {"failed", "discarded"}
                or not isinstance(replacement_id, str)
                or not (
                    (record.generation_group_id and isinstance(record.generation_group_index, int)
                     and record.generation_group_index >= 1)
                    or (include_standalone and record.generation_group_id is None
                        and record.generation_group_index is None)
                )
            ):
                continue
            replacement = records_by_id.get(replacement_id)
            if (
                replacement is None
                or replacement.metadata.get("retry_of_generation_job_id") != record.id
                or replacement.provider != record.provider or replacement.source_item_id != record.source_item_id
                or replacement.generation_group_id != record.generation_group_id
                or replacement.generation_group_index != record.generation_group_index
                or replacement.generation_group_size != record.generation_group_size
            ):
                continue
            valid_replacements[record.id] = replacement.id

        superseded_ids: set[str] = set()
        for record_id in valid_replacements:
            chain: set[str] = set()
            current_id = record_id
            while current_id in valid_replacements:
                if current_id in chain:
                    chain.clear()
                    break
                chain.add(current_id)
                current_id = valid_replacements[current_id]
            superseded_ids.update(chain)
        return [record for record in records if record.id not in superseded_ids]

    def _generation_set_from_rows(self, group, rows, *, include_jobs: bool = True) -> GenerationJobSetRecord:
        counts = {status: 0 for status in ("queued", "running", "succeeded", "failed", "accepted", "discarded", "cancelled")}
        jobs = [self._record_from_row(row) for row in rows] if include_jobs else []
        members = jobs if include_jobs else [row if isinstance(row, _SetMember) else _SetMember.from_row(row)
                                             for row in rows]
        for record in self._current_generation_set_records(members):
            counts[record.status] = counts.get(record.status, 0) + 1
        total = int(group["total"])
        completed = counts["succeeded"] + counts["failed"] + counts["accepted"] + counts["discarded"] + counts["cancelled"]
        return GenerationJobSetRecord(
            generation_group_id=group["generation_group_id"],
            provider=group["provider"],
            created_at=group["created_at"],
            total=total,
            queued=counts["queued"],
            running=counts["running"],
            succeeded=counts["succeeded"],
            failed=counts["failed"],
            accepted=counts["accepted"],
            discarded=counts["discarded"],
            cancelled=counts["cancelled"],
            completed=completed,
            remaining=max(0, total - completed),
            jobs=jobs,
        )

    def _queue_visibility(self, conn, *, view: str) -> _QueueVisibility:
        """Hide superseded attempts before paging, without touching raw history or reading input blobs."""
        # Fetch only the possible retry links and outstanding file repairs. Use
        # the same reciprocal, slot and cycle checks as the batch aggregate.
        records = [_SetMember.from_row(row) for row in conn.execute(f"""
            SELECT {_SET_MEMBER_COLUMNS}
            FROM generation_jobs
            WHERE metadata LIKE '%retry_of_generation_job_id%'
               OR (status IN ('failed','discarded') AND
                  (metadata LIKE '%retried_by_generation_job_id%' OR metadata LIKE '%discard_repair_pending%'))
        """)]
        legacy = _legacy_retry_slots(records)
        records = [legacy.get(record.id, record) for record in records]
        current = {row.id for row in self._current_generation_set_records(records, include_standalone=True)}
        hidden = []
        repair = []
        removed: dict[str, int] = {}
        for row in records:
            if row.status == "discarded" and row.metadata.get("discard_repair_pending") is True:
                repair.append(row.id)
            elif row.id not in current:
                hidden.append(row.id)
                removed[row.status] = removed.get(row.status, 0) + 1
        # Bind lists as JSON so deep histories do not exhaust SQLite variables.
        visible = "generation_jobs.id NOT IN (SELECT value FROM json_each(?))"
        params = [_to_json(hidden)]
        if view == "repairs":
            return _QueueVisibility("generation_jobs.id IN (SELECT value FROM json_each(?))",
                                    [_to_json(repair)], removed, legacy, len(repair))
        if view != "pending":
            return _QueueVisibility(visible if hidden else "", params if hidden else [], removed, legacy, len(repair))
        needs_attention = """(status IN ('queued','running','succeeded','failed')
                              OR generation_jobs.id IN (SELECT value FROM json_each(?)))"""
        # Keep saved and discarded siblings visible inside an unfinished batch.
        group = "generation_group_id"
        params.append(_to_json(repair))
        if legacy:
            locations = _to_json({key: row.generation_group_id for key, row in legacy.items()})
            group = "coalesce(generation_group_id, (SELECT value FROM json_each(?) WHERE key=generation_jobs.id))"
            params.extend((locations, locations))
        visible += f""" AND ({needs_attention} OR {group} IN (
            SELECT {group} FROM generation_jobs WHERE {visible} AND {needs_attention}
        ))"""
        params.extend((_to_json(hidden), _to_json(repair)))
        return _QueueVisibility(visible, params, removed, legacy, len(repair))

    def list_jobs(
        self,
        *,
        status: str | None = None,
        source_item_id: str | None = None,
        limit: int = 100,
        offset: int = 0,
        queue_view: str | None = None,
    ) -> GenerationJobList:
        conditions = []
        params: list[object] = []
        if status:
            conditions.append("status=?")
            params.append(status)
        if source_item_id is not None:
            conditions.append("source_item_id=?")
            params.append(source_item_id)
        removed: dict[str, int] = {}
        with closing(connect(self.library_path)) as conn, conn:
            # Keep counts, groups and provider pauses consistent with this page.
            conn.execute("BEGIN")
            legacy: dict[str, _SetMember] = {}
            cleanup_count = 0
            if queue_view:
                view = self._queue_visibility(conn, view=queue_view)
                legacy, removed, cleanup_count = view.legacy, view.removed, view.pending_cleanup_count
                if view.condition:
                    conditions.append(view.condition)
                    params.extend(view.params)
            where = f"WHERE {' AND '.join(conditions)}" if conditions else ""
            status_rows = conn.execute(
                "SELECT status, COUNT(*) AS count FROM generation_jobs GROUP BY status"
            ).fetchall()
            total = (
                conn.execute(f"SELECT COUNT(*) FROM generation_jobs {where}", params).fetchone()[0]
                if conditions else sum(row["count"] for row in status_rows)
            )
            # Filter and sort IDs before joining destination records or reading
            # large input blobs. The outer sort is limited to the visible rows.
            page = f"""WHERE generation_jobs.rowid IN (
                SELECT rowid FROM generation_jobs {where} ORDER BY created_at DESC, rowid LIMIT ? OFFSET ?
            ) ORDER BY generation_jobs.created_at DESC, generation_jobs.rowid"""
            rows = conn.execute(f"{_SELECT_JOBS_WITH_DESTINATION} {page}", (*params, limit, offset)).fetchall()
            if not queue_view:
                legacy = _project_visible_retries(conn, rows)
            if legacy:
                rows = [legacy[row["id"]].apply_slot(row) if row["id"] in legacy else row for row in rows]
            page_group_ids = list(dict.fromkeys(
                row["generation_group_id"] for row in rows if row["generation_group_id"]
            ))
            visibility = []
            summary_params: list[object] = []
            if status is None:
                source_filter = " AND jobs.source_item_id=?" if source_item_id is not None else ""
                # Find active IDs once, including sets outside this page. A correlated
                # lookup can scan one source's entire history for every historical set.
                visibility.append(
                    "sets.generation_group_id IN ("
                    "SELECT jobs.generation_group_id FROM generation_jobs AS jobs "
                    "WHERE jobs.generation_group_id IS NOT NULL "
                    "AND jobs.status IN ('queued', 'running')"
                    f"{source_filter}"
                    ")"
                )
                if source_item_id is not None:
                    summary_params.append(source_item_id)
            if status is None and legacy:
                page_group_ids.extend({member.generation_group_id for member in legacy.values()
                                       if member.status in {"queued", "running"}
                                       and (source_item_id is None or member.source_item_id == source_item_id)})
            if page_group_ids:
                visibility.append("sets.generation_group_id IN (SELECT value FROM json_each(?))")
                summary_params.append(_to_json(page_group_ids))
            if visibility:
                set_rows = conn.execute(
                    f"""
                    SELECT
                        sets.generation_group_id,
                        sets.provider,
                        sets.created_at,
                        sets.total
                    FROM generation_sets AS sets
                    WHERE {' OR '.join(visibility)}
                    ORDER BY sets.created_at DESC, sets.rowid
                    """,
                    summary_params,
                ).fetchall()
                summary_group_ids = [row["generation_group_id"] for row in set_rows]
                if summary_group_ids:
                    set_job_rows = []
                    for start in range(0, len(summary_group_ids), 500):
                        group_id_chunk = summary_group_ids[start:start + 500]
                        group_job_params: list[object] = list(group_id_chunk)
                        group_job_filter = ""
                        if source_item_id is not None:
                            group_job_filter = " AND source_item_id=?"
                            group_job_params.append(source_item_id)
                        set_job_rows.extend(conn.execute(
                            f"""
                            SELECT {_SET_MEMBER_COLUMNS}
                            FROM generation_jobs
                            WHERE generation_group_id IN ({','.join('?' for _ in group_id_chunk)})
                            {group_job_filter}
                            ORDER BY generation_group_id, generation_group_index ASC, created_at ASC
                            """,
                            group_job_params,
                        ).fetchall())
                else:
                    set_job_rows = []
            else:
                set_rows = []
                set_job_rows = []
            provider_queue_states = self.list_provider_queue_states(_connection=conn)
        jobs = [self._record_from_row(row) for row in rows]
        set_jobs_by_group: dict[str, list[object]] = {}
        for row in set_job_rows:
            set_jobs_by_group.setdefault(row["generation_group_id"], []).append(row)
        for member in legacy.values():
            if member.generation_group_id in set_jobs_by_group and (source_item_id is None or member.source_item_id == source_item_id):
                set_jobs_by_group[member.generation_group_id].append(member)
        generation_sets = [
            self._generation_set_from_rows(
                row,
                set_jobs_by_group.get(row["generation_group_id"], []),
                include_jobs=False,
            )
            for row in set_rows
        ]
        status_counts = {
            "queued": 0,
            "running": 0,
            "succeeded": 0,
            "failed": 0,
            "accepted": 0,
            "discarded": 0,
            "cancelled": 0,
        }
        for row in status_rows:
            if row["status"] in status_counts:
                status_counts[row["status"]] = int(row["count"]) - removed.get(row["status"], 0)
        return GenerationJobList(
            jobs=jobs,
            total=total,
            limit=limit,
            offset=offset,
            status_counts=status_counts,
            pending_cleanup_count=cleanup_count,
            generation_sets=generation_sets,
            provider_queue_states=provider_queue_states,
        )

    def mark_running(self, job_id: str, *, queued_only: bool = False) -> GenerationJobRecord:
        timestamp = now()
        with connect(self.library_path) as conn:
            cursor = conn.execute(
                """
                UPDATE generation_jobs
                SET status='running', error=NULL, started_at=COALESCE(started_at, ?), updated_at=?
                WHERE id=? AND (status='queued' OR (status='failed' AND provider<>? AND NOT ?))
                """,
                (timestamp, timestamp, job_id, OPENAI_IMAGES_PROVIDER, queued_only),
            )
            conn.commit()
        if cursor.rowcount != 1:
            current = self.get_job(job_id)
            raise GenerationJobConflict(f"Generation job must be queued or failed before run; current status is {current.status}")
        return self.get_job(job_id)

    def record_api_attempt(self, job_id: str, ordinal: int) -> None:
        """Persist the send boundary before the non-idempotent network call."""
        with connect(self.library_path) as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute(
                "SELECT metadata FROM generation_jobs WHERE id=? AND provider=? AND status='running'",
                (job_id, OPENAI_IMAGES_PROVIDER),
            ).fetchone()
            metadata = _from_json(row["metadata"], {}) if row else None
            if not isinstance(metadata, dict) or metadata.get("api_requests_started", 0) != ordinal - 1:
                raise GenerationJobConflict("This API request cannot be sent again")
            metadata["api_requests_started"] = ordinal
            conn.execute("UPDATE generation_jobs SET metadata=?, updated_at=? WHERE id=?",
                         (_to_json(metadata), now(), job_id))
            conn.commit()

    def recover_api_jobs(self) -> None:
        """A restart drops all in-memory permissions. Never requeue API work."""
        with connect(self.library_path) as conn:
            rows = conn.execute(
                "SELECT id, metadata FROM generation_jobs WHERE provider=? AND status IN ('queued', 'running')",
                (OPENAI_IMAGES_PROVIDER,),
            ).fetchall()
        for row in rows:
            metadata = _from_json(row["metadata"], {})
            started = isinstance(metadata, dict) and metadata.get("api_requests_started")
            self.mark_failed(
                row["id"],
                "OpenAI API interrupted. Check usage before sending again." if started
                else "OpenAI API interrupted before sending.",
                error_kind="api_unconfirmed" if started else "api_not_sent",
            )

    def mark_failed(
        self, job_id: str, error: str, retry_after_seconds: int | None = None, *, error_kind: str | None = None,
    ) -> GenerationJobRecord:
        timestamp = now()
        redacted_error = sanitize_generation_error(error)
        with connect(self.library_path) as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT status, metadata FROM generation_jobs WHERE id=?", (job_id,)).fetchone()
            if row is None:
                raise KeyError(job_id)
            if row["status"] not in {"queued", "running", "failed"}:
                raise GenerationJobConflict(f"Generation job cannot be marked failed from status {row['status']}")
            metadata = _from_json(row["metadata"], {})
            if not isinstance(metadata, dict):
                metadata = {}
            metadata = sanitize_generation_parameters(metadata, redact_image_data=True)
            metadata["error_kind"] = error_kind or _classify_error(str(error or ""))
            if retry_after_seconds is not None:
                metadata["retry_after_seconds"] = max(0, min(300, int(retry_after_seconds)))
            cursor = conn.execute(
                """
                UPDATE generation_jobs
                SET status='failed', error=?, metadata=?, updated_at=?, completed_at=?
                WHERE id=? AND status IN ('queued', 'running', 'failed')
                """,
                (redacted_error, _to_json(metadata), timestamp, timestamp, job_id),
            )
            conn.commit()
        if cursor.rowcount != 1:
            current = self.get_job(job_id)
            raise GenerationJobConflict(f"Generation job cannot be marked failed from status {current.status}")
        return self.get_job(job_id)

    def mark_running_provider_jobs_failed(self, provider: str, error: str) -> list[GenerationJobRecord]:
        with connect(self.library_path) as conn:
            rows = conn.execute(
                """
                SELECT id FROM generation_jobs
                WHERE provider=? AND status='running'
                ORDER BY created_at ASC
                """,
                (provider,),
            ).fetchall()
        return [self.mark_failed(row["id"], error) for row in rows]

    def mark_stale_running_failed(self, job_id: str) -> GenerationJobRecord:
        job = self.get_job(job_id)
        if job.provider == OPENAI_IMAGES_PROVIDER:
            raise GenerationJobConflict("An API request may still complete. Check usage before sending again.")
        if job.status != "running":
            raise GenerationJobConflict(f"Only running generation jobs can be marked failed; current status is {job.status}")
        started_at = _parse_timestamp(job.started_at or job.updated_at)
        if started_at is None:
            raise GenerationJobConflict("Running generation job has no start timestamp yet")
        age = datetime.now(timezone.utc) - started_at
        if age < STALE_RUNNING_JOB_AFTER:
            remaining = int((STALE_RUNNING_JOB_AFTER - age).total_seconds() // 60) + 1
            raise GenerationJobConflict(f"Generation job is not stale yet; wait about {remaining} more minute(s)")
        timestamp = now()
        redacted_error = sanitize_generation_error(STALE_RUNNING_JOB_ERROR)
        metadata = sanitize_generation_parameters(dict(job.metadata or {}), redact_image_data=True)
        metadata["error_kind"] = _classify_error(redacted_error)
        metadata["stale_running_marked_failed"] = True
        metadata["stale_running_threshold_minutes"] = int(STALE_RUNNING_JOB_AFTER.total_seconds() // 60)
        with connect(self.library_path) as conn:
            cursor = conn.execute(
                """
                UPDATE generation_jobs
                SET status='failed', error=?, metadata=?, updated_at=?, completed_at=?
                WHERE id=? AND status='running'
                """,
                (redacted_error, _to_json(metadata), timestamp, timestamp, job_id),
            )
            conn.commit()
        if cursor.rowcount != 1:
            current = self.get_job(job_id)
            raise GenerationJobConflict(f"Only running generation jobs can be marked failed; current status is {current.status}")
        return self.get_job(job_id)

    def stage_result(self, job_id: str, data: bytes, filename: str, metadata: dict | None = None) -> GenerationJobRecord:
        job = self.get_job(job_id)
        if job.status in {"accepted", "discarded", "cancelled"}:
            raise GenerationJobConflict("Generation job is already finalized")
        width, height = _validate_storeable_image_bytes(data, staging=True)
        suffix = Path(filename).suffix.lower()
        if suffix not in {".png", ".jpg", ".jpeg", ".webp", ".gif"}:
            suffix = ".png"
        sha = hashlib.sha256(data).hexdigest()
        result_rel = Path(GENERATION_RESULT_ROOT) / job_id / f"result-{sha[:12]}{suffix}"
        result_abs = resolve_generation_write_path(
            self.library_path,
            result_rel.as_posix(),
            allowed_root=GENERATION_RESULT_ROOT,
        )
        result_abs.parent.mkdir(parents=True, exist_ok=True)
        _atomic_write_bytes(result_abs, data)
        timestamp = now()
        preserve_result_file = False
        try:
            with connect(self.library_path) as conn:
                conn.execute("BEGIN IMMEDIATE")
                row = conn.execute("SELECT * FROM generation_jobs WHERE id=?", (job_id,)).fetchone()
                if row is None:
                    raise KeyError(job_id)
                preserve_result_file = row["result_path"] == result_rel.as_posix()
                result_metadata = _from_json(row["metadata"], {})
                if not isinstance(result_metadata, dict):
                    result_metadata = {}
                if result_metadata.get(_ACCEPT_CLAIM_METADATA_KEY):
                    raise GenerationJobConflict("Generation job is currently being accepted")
                if row["status"] not in {"queued", "running"}:
                    raise GenerationJobConflict(f"Generation result cannot be staged from status {row['status']}")
                sanitized_metadata = sanitize_generation_parameters(metadata, redact_image_data=True)
                if sanitized_metadata:
                    for key, value in sanitized_metadata.items():
                        if key.startswith("_generation_accept_"):
                            continue
                        if key == "reference_image_copies":
                            continue
                        if key in {"retry_of_generation_job_id", "retried_by_generation_job_id"} and key in result_metadata:
                            continue
                        result_metadata[key] = value
                result_metadata = sanitize_generation_parameters(result_metadata, redact_image_data=True)
                cursor = conn.execute(
                    """
                    UPDATE generation_jobs
                    SET status='succeeded', result_path=?, result_width=?, result_height=?, result_sha256=?,
                        metadata=?, error=NULL, updated_at=?, completed_at=?
                    WHERE id=? AND status IN ('queued', 'running')
                    """,
                    (result_rel.as_posix(), width, height, sha, _to_json(result_metadata), timestamp, timestamp, job_id),
                )
                if cursor.rowcount != 1:
                    raise GenerationJobConflict("Generation job result could not be staged")
                conn.commit()
        except Exception:
            if not preserve_result_file:
                result_abs.unlink(missing_ok=True)
            raise
        return self.get_job(job_id)

    def _resolve_job_result_image_path(self, job: GenerationJobRecord) -> Path:
        if not job.result_path:
            raise GenerationJobConflict("Generation result file is missing")
        result_rel = Path(job.result_path)
        if (
            result_rel.is_absolute()
            or ".." in result_rel.parts
            or len(result_rel.parts) < 3
            or result_rel.parts[0] != GENERATION_RESULT_ROOT
            or result_rel.parts[1] != job.id
        ):
            raise GenerationJobConflict("Generation result file path is invalid")
        result_abs, _ = resolve_generation_input_image_path(
            self.library_path,
            job.result_path,
            allowed_roots={GENERATION_RESULT_ROOT},
        )
        return result_abs

    def _prepare_result_image(self, job: GenerationJobRecord) -> tuple[bytes, str]:
        result_abs = self._resolve_job_result_image_path(job)
        data = result_abs.read_bytes()
        if not re.fullmatch(r"[0-9a-f]{64}", str(job.result_sha256 or "")):
            raise GenerationJobConflict("Generation result integrity record is missing")
        if hashlib.sha256(data).hexdigest() != job.result_sha256:
            raise GenerationJobConflict("Generation result file changed after it was staged")
        _validate_storeable_image_bytes(data)
        return data, Path(job.result_path or "generated.png").name

    def export_cutout(self, job_id: str) -> bytes:
        """Flatten hidden RGB for export, keeping the reversible working PNG intact."""
        from backend.services.image_edit import open_edit_image

        job = self.get_job(job_id)
        edit = job.parameters.get("image_edit")
        if (job.status not in ("succeeded", "accepted") or not isinstance(edit, dict)
                or edit.get("mode") not in ("cutout", "local_cutout", "refine")):
            raise KeyError(job_id)
        data, _ = self._prepare_result_image(job)
        image = open_edit_image(data)
        image.paste((0, 0, 0, 0), mask=image.getchannel("A").point([255] + [0] * 255))
        profile = image.info.get("icc_profile")
        image.info.clear()
        if profile:
            # The pixel values still belong to the original RGB color space.
            # Do not carry through unrelated EXIF, comments or invalid profiles.
            try:
                from PIL import ImageCms
                color = ImageCms.ImageCmsProfile(BytesIO(profile))
                if color.profile.xcolor_space.strip() == "RGB":
                    image.info["icc_profile"] = profile
            except (ImportError, OSError, TypeError, ValueError):
                pass
        out = BytesIO()
        image.save(out, format="PNG")
        return out.getvalue()

    def _prepare_acceptance_image(self, job: GenerationJobRecord, artifacts: dict) -> PreparedImage | None:
        data, name = self._prepare_result_image(job)
        # Recovery validates the staged bytes too, but a journaled image is
        # checked by _recorded_result under the lock and needs no new WebPs.
        if artifacts.get("result_image_id"):
            return None
        return prepare_image(self.library_path, data, name)

    def _store_prepared_image(self, prepared_image: PreparedImage | None):
        if prepared_image is None:
            raise GenerationJobConflict("The saved image could not be recovered")
        return store_prepared_image(self.library_path, prepared_image)

    def _input_image_specs(self, job: GenerationJobRecord) -> list[dict]:
        if _has_private_cutout_inputs(job.parameters):
            return []
        raw_images = job.parameters.get("input_images") if isinstance(job.parameters, dict) else None
        if not isinstance(raw_images, list):
            return []
        return [raw for raw in raw_images[:MAX_GENERATION_INPUT_IMAGES] if isinstance(raw, dict)]

    def _generation_job_provenance(self, source_job_id: object) -> tuple[str | None, str | None]:
        if not isinstance(source_job_id, str) or not source_job_id:
            return None, None
        with connect(self.library_path) as conn:
            row = conn.execute(
                "SELECT provider, model FROM generation_jobs WHERE id=?",
                (source_job_id,),
            ).fetchone()
        if row is None:
            return None, None
        provider = str(row["provider"]).strip() if row["provider"] else None
        model = str(row["model"]).strip() if row["model"] else None
        return provider or None, model or None

    def _prepare_input_reference_images(
        self,
        job: GenerationJobRecord,
        *,
        claim_token: str | None = None,
    ) -> list[PreparedReferenceImage]:
        prepared: list[PreparedReferenceImage] = []
        # Job inputs are ordered and immutable. A copied image may have been
        # deleted by the user after its transaction but before the next input.
        artifacts = self._acceptance_artifacts(job.metadata)
        copied = artifacts.get("reference_copies", {})
        if not isinstance(copied, dict):
            raise GenerationJobConflict("Invalid generation reference receipt")
        seen = set()
        for receipt in copied.values():
            if (not isinstance(receipt, dict) or not isinstance(receipt.get("sha256"), str)
                    or not re.fullmatch("[a-f0-9]{64}", receipt["sha256"])
                    or receipt.get("image_id") not in artifacts.get("image_ids", [])):
                raise GenerationJobConflict("Invalid generation reference receipt")
            seen.add(receipt["sha256"])
        for index, spec in enumerate(self._input_image_specs(job)):
            if str(index) in copied:
                continue
            if claim_token is not None:
                self._require_acceptance_claim(job.id, claim_token)
            name = str(spec.get("name") or f"generation-reference-{index + 1}.png")
            data: bytes | None = None
            source_image_id: str | None = None
            generation_provider: str | None = None
            generation_model: str | None = None
            image_id = spec.get("image_id")
            if spec.get("source") == "library" and isinstance(image_id, str) and image_id:
                result_path = spec.get("result_path")
                if isinstance(result_path, str) and result_path:
                    source_path, _ = resolve_generation_input_image_path(
                        self.library_path,
                        result_path,
                        allowed_roots={GENERATION_REFERENCE_ROOT},
                    )
                    data = source_path.read_bytes()
                    name = Path(result_path).name
                    try:
                        source_image = self.items.get_image(image_id)
                    except KeyError:
                        source_image = None
                else:
                    source_image, source_path, _ = self.resolve_library_reference(image_id)
                    data = source_path.read_bytes()
                    name = Path(source_image.original_path).name
                if source_image is not None:
                    generation_provider = source_image.generation_provider
                    generation_model = source_image.generation_model
                source_image_id = image_id
            result_path = spec.get("result_path")
            if data is None and isinstance(result_path, str) and result_path:
                source_path, _ = resolve_generation_input_image_path(self.library_path, result_path)
                data = source_path.read_bytes()
                name = Path(result_path).name
            data_url = spec.get("data_url")
            if data is None and isinstance(data_url, str) and data_url:
                if not data_url.startswith("data:image/"):
                    raise GenerationJobConflict("Generation edit input image must be a data URL image")
                _, _, encoded = data_url.partition(",")
                if not encoded:
                    raise GenerationJobConflict("Generation edit input image contains invalid image data")
                try:
                    data = base64.b64decode(encoded, validate=True)
                except (binascii.Error, ValueError) as exc:
                    raise GenerationJobConflict("Generation edit input image contains invalid image data") from exc
            if data:
                _validate_storeable_image_bytes(data)
                if generation_provider is None and generation_model is None:
                    generation_provider, generation_model = self._generation_job_provenance(
                        spec.get("source_generation_job_id")
                    )
                if not seen or hashlib.sha256(data).hexdigest() not in seen:
                    prepared.append((index, data, name, source_image_id, generation_provider, generation_model))
        return prepared

    def _remove_unreferenced_image_files(self, paths: set[str]) -> None:
        LibraryCleanupService(self.library_path).remove_unreferenced_media(paths)

    def _find_existing_reference(self, item_id: str, digest: str):
        """Look up a partial save before writing to a possibly different monthly directory."""
        with closing(connect(self.library_path)) as conn:
            row = conn.execute(
                """SELECT id FROM images
                   WHERE item_id=? AND file_sha256=? AND role='reference_image'
                   ORDER BY created_at, id LIMIT 1""",
                (item_id, digest),
            ).fetchone()
        if row is None:
            return None
        image = self.items.get_image(row["id"])
        self._verify_saved_file(image.original_path, digest)
        return image

    def _verify_saved_file(self, original_path: str, digest: str) -> None:
        if _file_sha256(resolve_library_storage_path(self.library_path, original_path)) != digest:
            raise GenerationJobConflict("The saved image file changed. Check the item before continuing.")

    def _acceptance_artifacts(self, metadata: dict) -> dict:
        artifacts = metadata.get(_ACCEPT_ARTIFACTS_METADATA_KEY)
        return dict(artifacts) if isinstance(artifacts, dict) else {}

    @staticmethod
    def _save_target_lost(conn, row, artifacts: dict) -> bool:
        """Only an exact identity can prove the user removed a save destination."""
        item_id = artifacts.get("item_id")
        image_id = artifacts.get("result_image_id")
        if not isinstance(item_id, str) or not item_id.strip() or artifacts.get("mode") not in ("new_item", "existing_item"):
            return False
        if "request_hash" in artifacts:
            digest = artifacts["request_hash"]
            if not isinstance(digest, str) or not re.fullmatch("[a-f0-9]{64}", digest):
                return False
        if "result_image_id" not in artifacts:
            # v0.12.0 journaled a new card before attaching its first image.
            if artifacts["mode"] != "new_item" or artifacts.get("references_complete") is not False:
                return False
            if artifacts.get("image_ids", []) != []:
                return False
            if "request_hash" not in artifacts and set(artifacts) != {"mode", "item_id", "image_ids", "references_complete"}:
                return False
            return not conn.execute("SELECT 1 FROM items WHERE id=?", (item_id,)).fetchone()
        if not isinstance(image_id, str) or not image_id.strip() or not row["result_sha256"]:
            return False
        image = conn.execute(
            "SELECT item_id, role, file_sha256 FROM images WHERE id=?", (image_id,),
        ).fetchone()
        return image is None or (
            image["item_id"] == item_id and image["role"] == "reference_image"
            and image["file_sha256"] == row["result_sha256"]
        )

    def _recorded_result(self, artifacts: dict, item_id: str, job: GenerationJobRecord):
        image_id = artifacts.get("result_image_id")
        if not image_id:
            return None
        try:
            image = self.items.get_image(str(image_id))
        except KeyError:
            image = None
        if (
            image is None or image.item_id != item_id or image.role != "result_image"
            or (job.result_sha256 and image.file_sha256 != job.result_sha256)
        ):
            raise GenerationJobConflict("The target image changed during the save. Check the item before continuing.")
        self._verify_saved_file(image.original_path, job.result_sha256)
        return image

    def _append_claimed_result(
        self, job_id: str, token: str, item_id: str, result: StoredImageInput,
        *, mode: str, references_complete: bool,
    ):
        # Two edits may produce identical files. Only the same job may replay
        # its image row. Commit the new identity and journal together.
        with self._edit_acceptance_artifacts(job_id, token) as (conn, artifacts):
            if not conn.execute("SELECT 1 FROM items WHERE id=?", (item_id,)).fetchone():
                raise KeyError(item_id)
            image = self.items._append_image(conn, item_id, result)
            artifacts.update(
                mode=mode, item_id=item_id, result_image_id=image.id,
                image_ids=[image.id], references_complete=references_complete,
            )
            return image

    @contextmanager
    def _edit_acceptance_artifacts(self, job_id: str, claim_token: str):
        """Update the side effects and their recovery data under the same claim."""
        with connect(self.library_path) as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute(
                """SELECT metadata, updated_at FROM generation_jobs
                   WHERE id=? AND status='succeeded' AND accepted_image_id IS NULL""", (job_id,),
            ).fetchone()
            if row is None:
                raise GenerationJobConflict("Generation job acceptance claim is no longer owned")
            metadata = _from_json(row["metadata"], {})
            if not isinstance(metadata, dict):
                metadata = {}
            current_token, _, _ = _accept_claim_info(metadata, row["updated_at"])
            if current_token != claim_token:
                raise GenerationJobConflict("Generation job acceptance claim is no longer owned")
            artifacts = self._acceptance_artifacts(metadata)
            yield conn, artifacts
            metadata[_ACCEPT_ARTIFACTS_METADATA_KEY] = artifacts
            timestamp = now()
            metadata[_ACCEPT_CLAIM_TIMESTAMP_METADATA_KEY] = timestamp
            cursor = conn.execute(
                "UPDATE generation_jobs SET metadata=?, updated_at=? WHERE id=? AND metadata=?",
                (_to_json(metadata), timestamp, job_id, row["metadata"]),
            )
            if cursor.rowcount != 1:
                raise GenerationJobConflict("Generation job acceptance claim is no longer owned")
            conn.commit()

    def _create_acceptance_item(
        self, job_id: str, claim_token: str, payload: ItemCreate, request_hash: str, include_references: bool,
        *, derive_traditional: bool,
    ) -> ItemDetail:
        with self._edit_acceptance_artifacts(job_id, claim_token) as (conn, artifacts):
            item_id = self.items._insert_item(conn, payload, derive_traditional=derive_traditional)
            artifacts.clear()
            artifacts.update(
                mode="new_item", item_id=item_id, request_hash=request_hash,
                include_references=include_references, references_complete=False,
            )
            return self.items._get_item(conn, item_id)

    def _record_acceptance_artifacts(
        self,
        job_id: str,
        claim_token: str,
        *,
        mode: str,
        item_id: str,
        result_image_id: str | None = None,
        image_ids: list[str] | None = None,
        references_complete: bool | None = None,
    ) -> dict:
        """Persist side-effect identities while the acceptance lease is held."""
        with self._edit_acceptance_artifacts(job_id, claim_token) as (_, artifacts):
            if artifacts.get("item_id") != item_id or artifacts.get("mode") != mode:
                artifacts.clear()
            artifacts["mode"] = mode
            artifacts["item_id"] = item_id
            if result_image_id:
                artifacts["result_image_id"] = result_image_id
            existing_ids = [str(value) for value in artifacts.get("image_ids", []) if value]
            for image_id in image_ids or []:
                if image_id and image_id not in existing_ids:
                    existing_ids.append(image_id)
            artifacts["image_ids"] = existing_ids
            if references_complete is not None:
                artifacts["references_complete"] = bool(references_complete)
        return artifacts

    def _store_input_reference_images(
        self,
        prepared_images: list[PreparedReferenceImage],
        item_id: str,
        *,
        copy_library_images: bool,
        image_ids: list[str],
        claim_job_id: str,
        claim_token: str,
        created_images: list[ImageRecord],
    ) -> None:
        processed: set[str] = set()
        for index, data, name, source_image_id, generation_provider, generation_model in prepared_images:
            self._require_acceptance_claim(claim_job_id, claim_token)
            digest = hashlib.sha256(data).hexdigest()
            if digest in processed:
                continue
            with media_write_lock(self.library_path):
                existing = None
                if source_image_id and not copy_library_images:
                    try:
                        source = self.items.get_image(source_image_id)
                    except KeyError:
                        source = None
                    if source is not None and source.item_id == item_id:
                        if not source.file_sha256:
                            self._verify_saved_file(source.original_path, digest)
                        existing = source
                if existing is None:
                    existing = self._find_existing_reference(item_id, digest)
                stored = None if existing is not None else store_image(self.library_path, data, name)
                try:
                    with self._edit_acceptance_artifacts(claim_job_id, claim_token) as (conn, artifacts):
                        if artifacts.get("item_id") != item_id or not conn.execute(
                            "SELECT 1 FROM images WHERE id=? AND item_id=? AND role='result_image'",
                            (artifacts.get("result_image_id"), item_id),
                        ).fetchone():
                            raise GenerationSaveTargetLost()
                        if existing is not None:
                            if (existing.file_sha256 or digest) != digest or not conn.execute(
                                """SELECT 1 FROM images WHERE id=? AND item_id=? AND role=?
                                   AND original_path=? AND file_sha256 IS ?""",
                                (existing.id, item_id, existing.role, existing.original_path, existing.file_sha256),
                            ).fetchone():
                                raise InterruptedGenerationSave("The reference image changed. Refresh before saving.")
                            image = existing
                        else:
                            image = self.items._append_image(conn, item_id, StoredImageInput(
                                original_path=stored.original_path, thumb_path=stored.thumb_path,
                                preview_path=stored.preview_path, width=stored.width, height=stored.height,
                                file_sha256=stored.file_sha256, generation_provider=generation_provider,
                                generation_model=generation_model, role="reference_image",
                            ))
                        # Reuse completes this input too. A later retry must not
                        # add it back after the user removes it from the item.
                        ids = artifacts.setdefault("image_ids", [])
                        if image.id not in ids:
                            ids.append(image.id)
                        artifacts.setdefault("reference_copies", {})[str(index)] = {
                            "image_id": image.id, "sha256": digest,
                        }
                except Exception:
                    if stored is not None:
                        self._remove_unreferenced_image_files({
                            p for p in (stored.original_path, stored.thumb_path, stored.preview_path) if p
                        })
                    raise
                if stored is not None:
                    created_images.append(image)
                if image.id not in image_ids:
                    image_ids.append(image.id)
                processed.add(digest)

    def _recover_legacy_acceptance(self, conn, row, metadata: dict, mode: str, require_source_item: bool) -> None:
        """Reserve any v0.12.0 side effects under the new claim's SQLite write lock."""
        artifacts = self._acceptance_artifacts(metadata)
        if artifacts.get("result_image_id") or "request_hash" in artifacts:
            return
        item_id = artifacts.get("item_id")
        has_images = False
        if mode == "new_item" and not item_id:
            # v0.12.0 could stop between inserting the card and its journal.
            previous = conn.execute(
                """SELECT DISTINCT i.id, EXISTS(SELECT 1 FROM images WHERE item_id=i.id) AS has_images
                   FROM items i JOIN prompts p ON p.item_id=i.id
                   WHERE CASE WHEN json_valid(p.provenance)
                         THEN json_extract(p.provenance, '$.source_generation_job_id') END = ?
                   LIMIT 2""", (row["id"],),
            ).fetchall()
            if len(previous) > 1:
                raise GenerationJobConflict("More than one item matches this interrupted save.")
            if not previous:
                return
            item_id = previous[0]["id"]
            has_images = bool(previous[0]["has_images"])
            artifacts.update(mode=mode, item_id=item_id, references_complete=has_images, image_ids=[])
        if not item_id and require_source_item:
            item_id = row["source_item_id"]
        if not item_id:
            return
        # Never borrow another job's pending or accepted revision, even for
        # identical bytes. No fresh save searches for an existing result.
        matching = conn.execute(
            """SELECT id FROM images
               WHERE item_id=? AND role='result_image' AND file_sha256=?
               AND NOT EXISTS (
                   SELECT 1 FROM generation_jobs g WHERE g.id!=? AND (
                       g.accepted_image_id=images.id OR (g.status='succeeded' AND
                           CASE WHEN json_valid(g.metadata) THEN
                           json_extract(g.metadata, '$._generation_accept_artifacts.result_image_id') END=images.id)
                   )
               ) LIMIT 2""", (item_id, row["result_sha256"], row["id"]),
        ).fetchall()
        if len(matching) > 1 or (has_images and not matching):
            raise GenerationJobConflict("Cannot identify the target image after an interrupted save.")
        if matching:
            artifacts.update(mode=mode, item_id=item_id, result_image_id=matching[0]["id"])
        if artifacts:
            metadata[_ACCEPT_ARTIFACTS_METADATA_KEY] = artifacts

    def _claim_acceptance(
        self,
        job_id: str,
        *,
        require_source_item: bool,
        acceptance_mode: str | None = None,
    ) -> tuple[GenerationJobRecord, str]:
        claim_token = new_id("accept")
        requested_mode = acceptance_mode or ("existing_item" if require_source_item else "new_item")
        with connect(self.library_path) as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT * FROM generation_jobs WHERE id=?", (job_id,)).fetchone()
            if row is None:
                raise KeyError(job_id)
            if row["status"] == "accepted" and row["accepted_image_id"]:
                # The caller can still replay an exact save. A different action
                # must surface the completed save without claiming the result again.
                raise GenerationSaveChanged()
            if row["status"] != "succeeded" or not row["result_path"]:
                raise GenerationJobConflict("Generation job must be succeeded before accept")
            if row["accepted_image_id"]:
                raise GenerationJobConflict("Generation job is already finalized")
            metadata = _from_json(row["metadata"], {})
            if not isinstance(metadata, dict):
                metadata = {}
            if metadata.get(_ACCEPT_CLAIM_METADATA_KEY) and not _accept_claim_is_stale(metadata, row["updated_at"]):
                raise GenerationSaveInProgress()
            if self._save_target_lost(conn, row, self._acceptance_artifacts(metadata)):
                raise GenerationSaveTargetLost()
            if require_source_item and not row["source_item_id"]:
                raise GenerationJobConflict("Generation job has no source item to attach to")
            existing_mode = _accept_claim_mode(metadata)
            if existing_mode is not None and existing_mode != requested_mode:
                raise InterruptedGenerationSave(
                    "This result has an interrupted save. Resume the same save action before choosing another."
                )
            if _legacy_accept_claim(metadata):
                self._recover_legacy_acceptance(conn, row, metadata, requested_mode, require_source_item)

            metadata.pop(_ACCEPT_CLAIM_METADATA_KEY, None)
            metadata.pop(_ACCEPT_CLAIM_TIMESTAMP_METADATA_KEY, None)
            claim_timestamp = now()
            # Without a journal, an atomic claim has not created any item or result.
            metadata[_ACCEPT_CLAIM_METADATA_KEY] = {"token": claim_token, "mode": requested_mode, "atomic": True}
            metadata[_ACCEPT_CLAIM_TIMESTAMP_METADATA_KEY] = claim_timestamp
            cursor = conn.execute(
                """UPDATE generation_jobs
                   SET metadata=?, updated_at=?
                   WHERE id=? AND status='succeeded' AND accepted_image_id IS NULL AND metadata=?""",
                (_to_json(metadata), claim_timestamp, job_id, row["metadata"]),
            )
            if cursor.rowcount != 1:
                raise GenerationSaveInProgress()
            conn.commit()
        return self.get_job(job_id), claim_token

    def _discard_metadata(self, conn, job: GenerationJobRecord, check: GenerationDiscardCheck | None) -> dict:
        """Validate the live row inside the terminal discard transaction."""
        row = conn.execute("SELECT * FROM generation_jobs WHERE id=?", (job.id,)).fetchone()
        if row is None:
            raise KeyError(job.id)
        metadata = _from_json(row["metadata"], None)
        if (
            row["status"] != "succeeded" or row["accepted_image_id"]
            or row["result_path"] != job.result_path or row["result_sha256"] != job.result_sha256
            or row["source_item_id"] != job.source_item_id or not isinstance(metadata, dict)
            or (metadata.get(_ACCEPT_CLAIM_METADATA_KEY) and not _accept_claim_is_stale(metadata, row["updated_at"]))
        ):
            raise GenerationJobConflict("The generation result changed or is being saved. Refresh before discarding.")
        if check:
            group_id = row["generation_group_id"]
            slot = row["generation_group_index"]
            if group_id is None and check.generation_group_id:
                # The list may have projected a legacy retry. Verify its
                # membership again using the same reciprocal links here.
                members = [_SetMember.from_row(member) for member in conn.execute(
                    f"SELECT {_SET_MEMBER_COLUMNS} FROM generation_jobs WHERE generation_group_id=?",
                    (check.generation_group_id,),
                )]
                projected = _legacy_retry_slots(members, conn).get(job.id)
                if projected:
                    group_id, slot = projected.generation_group_id, projected.generation_group_index
            if (check.result_path != job.result_path or check.result_sha256 != job.result_sha256
                    or group_id != check.generation_group_id or slot != check.generation_group_index
                    or (group_id and self._reference_consumer_ids(conn, job, include_copies=True))):
                error = GenerationJobConflict("The selection changed or the image is in use")
                error.conflict_code = "generation-selection-changed"
                raise error
        if conn.execute(
            "SELECT 1 FROM images WHERE original_path=? OR thumb_path=? OR preview_path=? LIMIT 1",
            (job.result_path,) * 3,
        ).fetchone():
            raise GenerationJobConflict("Generation result is saved to library data and cannot be discarded")

        # A failed replay can release the claim while leaving the journal intact.
        # Never delete library images or infer ownership from another equal file.
        if _ACCEPT_ARTIFACTS_METADATA_KEY in metadata:
            if not self._save_target_lost(conn, row, self._acceptance_artifacts(metadata)):
                raise InterruptedGenerationSave("This result has an interrupted save. Resume it before discarding or retrying.")
        elif _legacy_accept_claim(metadata):
            # Old saves could insert a card or image before recording its identity.
            item = conn.execute(
                """SELECT 1 FROM items i JOIN prompts p ON p.item_id=i.id
                   WHERE CASE WHEN json_valid(p.provenance)
                         THEN json_extract(p.provenance, '$.source_generation_job_id') END = ? LIMIT 1""",
                (job.id,),
            ).fetchone()
            image = conn.execute(
                "SELECT 1 FROM images WHERE item_id=? AND role='result_image' AND file_sha256=? LIMIT 1",
                (row["source_item_id"], row["result_sha256"]),
            ).fetchone()
            if item or image:
                raise InterruptedGenerationSave("This result has an interrupted save. Resume it before discarding or retrying.")

        for key in (_ACCEPT_CLAIM_METADATA_KEY, _ACCEPT_CLAIM_TIMESTAMP_METADATA_KEY, _ACCEPT_ARTIFACTS_METADATA_KEY):
            metadata.pop(key, None)
        cleaned = sanitize_generation_parameters(metadata, redact_image_data=True)
        cleaned["discarded_result_path"] = job.result_path
        cleaned["discarded_result_sha256"] = job.result_sha256
        cleaned["discard_repair_pending"] = True
        return cleaned

    def _rollback_acceptance(
        self, conn, metadata: dict, destination: ItemDetail, created_item: bool, images: list[ImageRecord],
    ) -> set[str]:
        """Undo only unchanged rows this attempt owns. Never infer a deletion from a missing row."""
        artifacts = self._acceptance_artifacts(metadata)
        item_id = artifacts.get("item_id")
        if destination.id != item_id:
            return set()
        try:
            current = self.items._get_item(conn, item_id)
        except KeyError:
            return set()
        records = {image.id: image for image in current.images}
        result_id = artifacts.get("result_image_id")
        if result_id and (result_id not in records or records[result_id].role != "result_image"):
            return set()
        # Another tab can reclassify the previous cover, making our revision
        # the only result left. Retain the receipt for any concurrent image edit.
        if records != {image.id: image for image in (*destination.images, *images)}:
            return set()
        if created_item:
            expected = destination.model_copy(update={
                "images": images, "first_image": images[0] if images else None,
                "updated_at": images[-1].created_at if images else destination.updated_at,
            })
            if item_etag(expected) != item_etag(current):
                return set()
            self.items._delete_item(conn, item_id)
            metadata.pop(_ACCEPT_ARTIFACTS_METADATA_KEY, None)
        else:
            removed = {
                image.id for image in images if conn.execute(
                    """DELETE FROM images WHERE id=? AND item_id=?
                       AND NOT EXISTS (SELECT 1 FROM generation_jobs WHERE accepted_image_id=images.id)""",
                    (image.id, item_id),
                ).rowcount == 1
            }
            if result_id in removed and artifacts.get("mode") != "new_item":
                metadata.pop(_ACCEPT_ARTIFACTS_METADATA_KEY, None)
            elif removed:
                if result_id in removed:
                    artifacts.pop("result_image_id")
                artifacts["image_ids"] = [i for i in artifacts.get("image_ids", []) if i not in removed]
                if "reference_copies" in artifacts:
                    artifacts["reference_copies"] = {
                        i: ref for i, ref in artifacts["reference_copies"].items() if ref["image_id"] not in removed
                    }
                    if not artifacts["reference_copies"]:
                        artifacts.pop("reference_copies")
                artifacts["references_complete"] = False
                metadata[_ACCEPT_ARTIFACTS_METADATA_KEY] = artifacts
        return {p for image in images for p in (image.original_path, image.thumb_path, image.preview_path) if p}

    def _release_acceptance(
        self, job_id: str, claim_token: str, *, destination: ItemDetail | None = None, created_item: bool = False,
        created_images: list[ImageRecord] | None = None,
    ) -> None:
        # A late worker must not undo a user's edit, a discard or a subsequent
        # worker's save. Check ownership and undo the side effects atomically.
        undo = destination is not None and bool(created_item or created_images)
        with media_write_lock(self.library_path) if undo else nullcontext(), connect(self.library_path) as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute(
                """SELECT metadata, updated_at FROM generation_jobs
                   WHERE id=? AND status='succeeded' AND accepted_image_id IS NULL""", (job_id,),
            ).fetchone()
            if row is None:
                return
            metadata = _from_json(row["metadata"], {})
            if not isinstance(metadata, dict) or _accept_claim_info(metadata, row["updated_at"])[0] != claim_token:
                return
            paths = self._rollback_acceptance(conn, metadata, destination, created_item, created_images or []) if undo else set()
            metadata.pop(_ACCEPT_CLAIM_METADATA_KEY, None)
            metadata.pop(_ACCEPT_CLAIM_TIMESTAMP_METADATA_KEY, None)
            conn.execute(
                "UPDATE generation_jobs SET metadata=?, updated_at=? WHERE id=?",
                (_to_json(metadata), now(), job_id),
            )
            conn.commit()
            if paths:
                self._remove_unreferenced_image_files(paths)

    def _refresh_acceptance_claim(self, job_id: str, claim_token: str) -> bool:
        """Heartbeat a live acceptance lease without changing its ownership."""
        with connect(self.library_path) as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute(
                "SELECT status, accepted_image_id, metadata, updated_at FROM generation_jobs WHERE id=?",
                (job_id,),
            ).fetchone()
            if row is None:
                conn.commit()
                return False
            metadata = _from_json(row["metadata"], {})
            if not isinstance(metadata, dict):
                conn.commit()
                return False
            current_token, _, _ = _accept_claim_info(metadata, row["updated_at"])
            if row["status"] != "succeeded" or row["accepted_image_id"] or current_token != claim_token:
                conn.commit()
                return False
            timestamp = now()
            metadata[_ACCEPT_CLAIM_TIMESTAMP_METADATA_KEY] = timestamp
            cursor = conn.execute(
                """UPDATE generation_jobs
                   SET metadata=?, updated_at=?
                   WHERE id=? AND status='succeeded' AND accepted_image_id IS NULL AND metadata=?""",
                (_to_json(metadata), timestamp, job_id, row["metadata"]),
            )
            conn.commit()
            return cursor.rowcount == 1

    def _acceptance_claim_can_cleanup(self, job_id: str, claim_token: str) -> bool:
        """Allow cleanup for our claim or after a terminal losing transition."""
        with connect(self.library_path) as conn:
            row = conn.execute("SELECT status, metadata, updated_at FROM generation_jobs WHERE id=?", (job_id,)).fetchone()
        if row is None:
            return True
        metadata = _from_json(row["metadata"], {})
        if not isinstance(metadata, dict):
            return row["status"] in {"failed", "discarded", "cancelled"}
        current_token, _, _ = _accept_claim_info(metadata, row["updated_at"])
        if current_token == claim_token:
            return True
        return row["status"] in {"failed", "discarded", "cancelled"}

    def _require_acceptance_claim(self, job_id: str, claim_token: str) -> None:
        if not self._refresh_acceptance_claim(job_id, claim_token):
            raise GenerationJobConflict("Generation job acceptance claim is no longer owned")

    def _finalize_acceptance(
        self, job_id: str, image_id: str, claim_token: str, *, require_matching_prompt: bool = False,
        new_item_request_hash: str | None = None,
    ) -> GenerationJobRecord:
        timestamp = now()
        with connect(self.library_path) as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT status, accepted_image_id, metadata, updated_at FROM generation_jobs WHERE id=?", (job_id,)).fetchone()
            if row is None:
                raise KeyError(job_id)
            metadata = _from_json(row["metadata"], {})
            current_token, _, _ = _accept_claim_info(metadata, row["updated_at"])
            if (
                row["status"] != "succeeded"
                or row["accepted_image_id"]
                or not isinstance(metadata, dict)
                or current_token != claim_token
            ):
                raise GenerationJobConflict(f"Generation job cannot be accepted; current status is {row['status']}")
            artifacts = self._acceptance_artifacts(metadata)
            target = conn.execute(
                "SELECT item_id FROM images WHERE id=? AND role='result_image'", (image_id,)
            ).fetchone()
            if not target or target["item_id"] != artifacts.get("item_id"):
                raise GenerationJobConflict("The target image changed during the save. Please retry.")
            if image_id != artifacts.get("result_image_id") or conn.execute(
                "SELECT 1 FROM generation_jobs WHERE accepted_image_id=? LIMIT 1", (image_id,),
            ).fetchone():
                raise GenerationJobConflict("The target image already belongs to another save.")
            if require_matching_prompt:
                # Recheck under the same write reservation as the receipt. Media preparation
                # can take long enough for another tab to change the original prompt.
                source = conn.execute(
                    "SELECT source_item_id, prompt_language, prompt_text, edited_prompt_text FROM generation_jobs WHERE id=?",
                    (job_id,),
                ).fetchone()
                text = (source["edited_prompt_text"] or source["prompt_text"]).strip()
                if not text or source["source_item_id"] != target["item_id"] or not any(
                    row["text"].strip() == text for row in conn.execute(
                        "SELECT text FROM prompts WHERE item_id=? AND language=?",
                        (target["item_id"], source["prompt_language"] or "en"),
                    )
                ):
                    raise GenerationJobConflict("The submitted prompt no longer matches the source item. Save it as a new item.")
            metadata["_generation_accept_mode"] = _accept_claim_mode(metadata)
            if new_item_request_hash is not None:
                metadata["_generation_accept_request_hash"] = new_item_request_hash
            metadata.pop(_ACCEPT_CLAIM_METADATA_KEY, None)
            metadata.pop(_ACCEPT_CLAIM_TIMESTAMP_METADATA_KEY, None)
            metadata.pop(_ACCEPT_ARTIFACTS_METADATA_KEY, None)
            cursor = conn.execute(
                """UPDATE generation_jobs
                   SET status='accepted', accepted_image_id=?, accepted_at=?, updated_at=?, metadata=?
                   WHERE id=? AND status='succeeded' AND accepted_image_id IS NULL""",
                (image_id, timestamp, timestamp, _to_json(metadata), job_id),
            )
            if cursor.rowcount != 1:
                raise GenerationJobConflict("Generation job could not be accepted")
            conn.commit()
        return self.get_job(job_id)

    def accept_result(
        self, job_id: str, target_item_id: str | None = None, *, require_matching_prompt: bool = False,
    ) -> GenerationJobAcceptResult:
        try:
            job, claim_token = self._claim_acceptance(
                job_id,
                require_source_item=target_item_id is None,
                acceptance_mode="existing_item" if target_item_id else None,
            )
        except GenerationJobConflict:
            if target_item_id:
                job = self.get_job(job_id)
                destination = job.accepted_destination
                if (
                    job.status == "accepted" and destination and destination.id == target_item_id
                    and job.metadata.get("_generation_accept_mode") == "existing_item"
                ):
                    return GenerationJobAcceptResult(job=job, item=self.items.get_item(target_item_id))
            raise
        destination_item_id = target_item_id or job.source_item_id
        if not destination_item_id:
            self._release_acceptance(job_id, claim_token)
            raise GenerationJobConflict("A target item is required to accept this result")
        try:
            destination = self.items.get_item(destination_item_id)
            if require_matching_prompt:
                submitted_prompt = (job.edited_prompt_text or job.prompt_text).strip()
                if not submitted_prompt or not any(
                    prompt.language == (job.prompt_language or "en") and prompt.text.strip() == submitted_prompt
                    for prompt in destination.prompts
                ):
                    raise GenerationJobConflict("The submitted prompt no longer matches the source item. Save it as a new item.")
        except Exception:
            self._release_acceptance(job_id, claim_token)
            raise
        acceptance_mode = "existing_item"
        created_images: list[ImageRecord] = []
        finalized = False
        try:
            artifacts = self._acceptance_artifacts(job.metadata)
            artifact_item_id = artifacts.get("item_id") if artifacts.get("mode") == acceptance_mode else None
            if artifact_item_id and artifact_item_id != destination_item_id:
                self._release_acceptance(job_id, claim_token)
                raise InterruptedGenerationSave(
                    "This result has an interrupted save. Resume it with the same target item."
                )
            # Completed copies belong to the user, even if since removed.
            copy_references = target_item_id is None and artifacts.get("references_complete") is not True
            input_reference_images = self._prepare_input_reference_images(job, claim_token=claim_token) if copy_references else []
            self._require_acceptance_claim(job.id, claim_token)
            result_image = self._prepare_acceptance_image(job, artifacts)
            self._require_acceptance_claim(job.id, claim_token)
            with media_write_lock(self.library_path):
                image = self._recorded_result(artifacts, destination_item_id, job)
                result_stored = image or self._store_prepared_image(result_image)
                if not self._refresh_acceptance_claim(job.id, claim_token):
                    if self._acceptance_claim_can_cleanup(job.id, claim_token):
                        self._remove_unreferenced_image_files({
                            path for path in (result_stored.original_path, result_stored.thumb_path, result_stored.preview_path) if path
                        })
                    raise GenerationJobConflict("Generation job acceptance claim is no longer owned")
                result_input = StoredImageInput(
                    original_path=result_stored.original_path,
                    thumb_path=result_stored.thumb_path,
                    preview_path=result_stored.preview_path,
                    width=result_stored.width,
                    height=result_stored.height,
                    file_sha256=result_stored.file_sha256,
                    generation_provider=job.provider,
                    generation_model=job.model,
                    role="result_image",
                )
                if image is None:
                    try:
                        image = self._append_claimed_result(
                            job.id, claim_token, destination_item_id, result_input,
                            mode=acceptance_mode, references_complete=target_item_id is not None,
                        )
                    except Exception:
                        if self._acceptance_claim_can_cleanup(job.id, claim_token):
                            self._remove_unreferenced_image_files({
                                path for path in (result_stored.original_path, result_stored.thumb_path, result_stored.preview_path) if path
                            })
                        raise
                    created_images.append(image)
            image_ids = [image.id]
            self._record_acceptance_artifacts(
                job.id,
                claim_token,
                mode=acceptance_mode,
                item_id=destination_item_id,
                result_image_id=image.id,
                image_ids=image_ids,
                references_complete=not copy_references,
            )
            if copy_references:
                self._store_input_reference_images(
                    input_reference_images,
                    destination_item_id,
                    copy_library_images=False,
                    image_ids=image_ids,
                    claim_job_id=job.id,
                    claim_token=claim_token,
                    created_images=created_images,
                )
            self._record_acceptance_artifacts(
                job.id,
                claim_token,
                mode=acceptance_mode,
                item_id=destination_item_id,
                result_image_id=image.id,
                image_ids=image_ids,
                references_complete=True,
            )
            accepted_job = self._finalize_acceptance(
                job_id, image.id, claim_token, require_matching_prompt=require_matching_prompt,
            )
            finalized = True
            return GenerationJobAcceptResult(job=accepted_job, item=self.items.get_item(destination_item_id))
        except Exception:
            if not finalized:
                self._release_acceptance(job_id, claim_token, destination=destination, created_images=created_images)
            raise

    def accept_result_as_new_item(self, job_id: str, overrides: GenerationJobAcceptAsNewItemRequest | None = None) -> GenerationJobAcceptResult:
        overrides = overrides or GenerationJobAcceptAsNewItemRequest()
        # The request is never stored as metadata. An exact retry can recover a
        # lost acknowledgement without treating later edits as already saved.
        request_hash = hashlib.sha256(json.dumps(
            overrides.model_dump(mode="json"), sort_keys=True, separators=(",", ":"),
        ).encode("utf-8")).hexdigest()
        try:
            job, claim_token = self._claim_acceptance(job_id, require_source_item=False)
        except GenerationJobConflict:
            # A lost HTTP response must not turn a completed save into an unrecoverable retry.
            job = self.get_job(job_id)
            if job.status == "accepted" and job.accepted_image_id and job.metadata.get("_generation_accept_mode") == "new_item":
                try:
                    image = self.items.get_image(job.accepted_image_id)
                    saved_item = self.items.get_item(image.item_id)
                except KeyError:
                    pass
                else:
                    if job.metadata.get("_generation_accept_request_hash") != request_hash:
                        raise GenerationSaveChanged()
                    return GenerationJobAcceptResult(job=job, item=saved_item)
            raise
        try:
            source_item = self.items.get_item(job.source_item_id) if job.source_item_id else None
        except Exception:
            self._release_acceptance(job_id, claim_token)
            raise
        prompt_text = (job.edited_prompt_text or job.prompt_text).strip()
        if not prompt_text:
            self._release_acceptance(job_id, claim_token)
            raise GenerationJobConflict("Generation job has no prompt text for a new item")
        provenance = {
            "kind": "generation_variant" if job.source_item_id else "generation_standalone",
            "source_language": job.prompt_language or "en",
            "source_item_id": job.source_item_id,
            "source_generation_job_id": job.id,
            "provider": job.provider,
            "model": job.model,
            "mode": job.mode,
            "parameters": _generation_provenance_parameters(job.parameters),
        }
        try:
            if overrides.prompts:
                prompts = _saved_variant_prompts(overrides.prompts, provenance)
            else:
                prompts = [PromptIn(
                    language=job.prompt_language or "en",
                    text=prompt_text,
                    is_primary=True,
                    is_original=True,
                    provenance=provenance,
                )]
        except Exception:
            self._release_acceptance(job_id, claim_token)
            raise
        default_title = f"{source_item.title} Variant" if source_item else "Generated image"
        default_notes = f"Variant generated from item {job.source_item_id} via GenerationJob {job.id}." if source_item else f"Generated via GenerationJob {job.id}."
        artifacts = self._acceptance_artifacts(job.metadata)
        new_item = None
        created_item = False
        created_images: list[ImageRecord] = []
        finalized = False
        try:
            saved_hash = request_hash
            include_references = overrides.include_reference_images
            if include_references is None:
                include_references = "image_edit" not in job.parameters
            if artifacts.get("item_id"):
                try:
                    new_item = self.items.get_item(str(artifacts["item_id"]))
                except KeyError as exc:
                    raise GenerationJobConflict("The target item was deleted during the save.") from exc
                # v0.12.0 always copied inputs, and did not record a request hash.
                saved_hash = artifacts.get("request_hash")
                include_references = (
                    artifacts.get("references_complete") is False
                    and artifacts.get("include_references", "request_hash" not in artifacts) is True
                )
            if _has_private_cutout_inputs(job.parameters):
                include_references = False
            input_reference_images = self._prepare_input_reference_images(job, claim_token=claim_token) if include_references else []
            self._require_acceptance_claim(job.id, claim_token)
            result_image = self._prepare_acceptance_image(job, artifacts)
            self._require_acceptance_claim(job.id, claim_token)
            if new_item is None:
                self._require_acceptance_claim(job.id, claim_token)
                # An edited copy carries the source's chosen languages, including any translation the user removed.
                copy_prompts = job.mode == "image_edit" and source_item is not None and bool(overrides.prompts)
                new_item = self._create_acceptance_item(job.id, claim_token, ItemCreate(
                    title=(overrides.title or default_title).strip() or default_title,
                    model=overrides.model or job.model or (source_item.model if source_item else "ChatGPT Image2"),
                    source_name=overrides.source_name if overrides.source_name is not None else "Generation variant",
                    source_url=overrides.source_url if overrides.source_url is not None else (source_item.source_url if source_item else None),
                    author=overrides.author if overrides.author is not None else "User",
                    cluster_id=None if overrides.cluster_name else (source_item.cluster.id if source_item and source_item.cluster else None),
                    cluster_name=overrides.cluster_name,
                    tags=overrides.tags if overrides.tags is not None else ([tag.name for tag in source_item.tags] if source_item else []),
                    prompts=prompts,
                    notes=overrides.notes if overrides.notes is not None else default_notes,
                ), request_hash, include_references, derive_traditional=not copy_prompts)
                created_item = True
            self._require_acceptance_claim(job.id, claim_token)
            with media_write_lock(self.library_path):
                image = self._recorded_result(artifacts, new_item.id, job)
                result_stored = image or self._store_prepared_image(result_image)
                if not self._refresh_acceptance_claim(job.id, claim_token):
                    if self._acceptance_claim_can_cleanup(job.id, claim_token):
                        self._remove_unreferenced_image_files({
                            path for path in (result_stored.original_path, result_stored.thumb_path, result_stored.preview_path) if path
                        })
                    raise GenerationJobConflict("Generation job acceptance claim is no longer owned")
                result_input = StoredImageInput(
                    original_path=result_stored.original_path,
                    thumb_path=result_stored.thumb_path,
                    preview_path=result_stored.preview_path,
                    width=result_stored.width,
                    height=result_stored.height,
                    file_sha256=result_stored.file_sha256,
                    generation_provider=job.provider,
                    generation_model=job.model,
                    role="result_image",
                )
                if image is None:
                    try:
                        image = self._append_claimed_result(
                            job.id, claim_token, new_item.id, result_input,
                            mode="new_item", references_complete=not input_reference_images,
                        )
                    except Exception:
                        if self._acceptance_claim_can_cleanup(job.id, claim_token):
                            self._remove_unreferenced_image_files({
                                path for path in (result_stored.original_path, result_stored.thumb_path, result_stored.preview_path) if path
                            })
                        raise
                    created_images.append(image)
            image_ids = [image.id]
            self._record_acceptance_artifacts(
                job.id,
                claim_token,
                mode="new_item",
                item_id=new_item.id,
                result_image_id=image.id,
                image_ids=image_ids,
                references_complete=not input_reference_images,
            )
            self._store_input_reference_images(
                input_reference_images,
                new_item.id,
                copy_library_images=True,
                image_ids=image_ids,
                claim_job_id=job.id,
                claim_token=claim_token,
                created_images=created_images,
            )
            self._record_acceptance_artifacts(
                job.id,
                claim_token,
                mode="new_item",
                item_id=new_item.id,
                result_image_id=image.id,
                image_ids=image_ids,
                references_complete=True,
            )
            accepted_job = self._finalize_acceptance(
                job_id, image.id, claim_token, new_item_request_hash=saved_hash,
            )
            finalized = True
            if saved_hash != request_hash and (saved_hash or overrides.model_dump(exclude_none=True)):
                raise GenerationSaveChanged()
            return GenerationJobAcceptResult(job=accepted_job, item=self.items.get_item(new_item.id))
        except Exception:
            if not finalized:
                self._release_acceptance(
                    job_id, claim_token, destination=new_item, created_item=created_item, created_images=created_images,
                )
            raise

    def _result_path_is_discardable(self, job: GenerationJobRecord) -> bool:
        if (
            job.status != "succeeded"
            or not job.result_path
            or job.accepted_image_id
            or (
                job.metadata.get(_ACCEPT_CLAIM_METADATA_KEY)
                and not _accept_claim_is_stale(job.metadata, job.updated_at)
            )
        ):
            return False
        result_rel = Path(job.result_path)
        if not (
            not result_rel.is_absolute()
            and ".." not in result_rel.parts
            and len(result_rel.parts) >= 3
            and result_rel.parts[0] == GENERATION_RESULT_ROOT
            and result_rel.parts[1] == job.id
        ):
            return False
        try:
            self._resolve_job_result_image_path(job)
        except GenerationJobConflict:
            return False
        return True

    @staticmethod
    def _reference_consumer_ids(conn, job: GenerationJobRecord, *, include_copies=False) -> list[str]:
        if not job.result_path:
            return []
        # A generated path contains its owner ID. Only decode candidate rows,
        # including escaped JSON imported from older libraries. Never hydrate
        # every job and its input blobs for each image in a batch.
        rows = conn.execute(
            """SELECT id, parameters FROM generation_jobs
               WHERE id<>? AND (instr(parameters, ?) OR instr(parameters, ?))
               ORDER BY created_at ASC""",
            (job.id, job.id, "\\u"),
        )
        fields = ("result_path", "source_result_path") if include_copies else ("result_path",)
        matches = []
        for row in rows:
            parameters = _from_json(row["parameters"], {})
            images = parameters.get("input_images") if isinstance(parameters, dict) else None
            if isinstance(images, list) and any(
                isinstance(spec, dict) and any(spec.get(field) == job.result_path for field in fields)
                for spec in images
            ):
                matches.append(row["id"])
        return matches

    def _repair_generation_job_references_to_result(self, job: GenerationJobRecord) -> int:
        if not job.result_path:
            return 0
        with _DISCARD_REPAIR_LOCK:
            repaired_count = 0
            with closing(connect(self.library_path)) as conn:
                downstream_ids = self._reference_consumer_ids(conn, job)
            for downstream_id in downstream_ids:
                with connect(self.library_path) as conn:
                    conn.execute("BEGIN IMMEDIATE")
                    row = conn.execute("SELECT * FROM generation_jobs WHERE id=?", (downstream_id,)).fetchone()
                    if row is None:
                        conn.commit()
                        continue
                    downstream = self._record_from_row(row)
                    parameters = dict(downstream.parameters or {})
                    raw_images = parameters.get("input_images")
                    if not isinstance(raw_images, list):
                        conn.commit()
                        continue
                    changed = False
                    copy_metadata = []
                    new_images = []
                    for raw in raw_images:
                        if not isinstance(raw, dict):
                            new_images.append(raw)
                            continue
                        spec = dict(raw)
                        if spec.get("result_path") == job.result_path:
                            clone = self._clone_generation_result_input(
                                job_id=downstream.id,
                                result_path=job.result_path,
                                name=str(spec.get("name") or ""),
                            )
                            if clone is not None:
                                copied_path, meta = clone
                                spec["result_path"] = copied_path
                                if spec.get("preview_path") == job.result_path:
                                    spec["preview_path"] = copied_path
                                spec["source_result_path"] = job.result_path
                                spec["source_generation_job_id"] = job.id
                                spec["cloned_from_generation_result"] = True
                                copy_metadata.append(meta)
                                changed = True
                        new_images.append(spec)
                    if not changed:
                        conn.commit()
                        continue
                    parameters["input_images"] = new_images
                    metadata = dict(downstream.metadata or {})
                    existing_copies = metadata.get("reference_image_copies")
                    if not isinstance(existing_copies, list):
                        existing_copies = []
                    existing_copies.extend(copy_metadata)
                    metadata["reference_image_copies"] = existing_copies
                    metadata["reference_image_repair"] = {
                        "repaired_from_discard_job_id": job.id,
                        "source_result_path": job.result_path,
                        "repaired_at": now(),
                    }
                    conn.execute(
                        "UPDATE generation_jobs SET parameters=?, metadata=?, updated_at=? WHERE id=?",
                        (_to_json(parameters), _to_json(metadata), now(), downstream.id),
                    )
                    conn.commit()
                repaired_count += 1
            return repaired_count

    def _remove_discarded_result_file(self, result_abs: Path) -> None:
        try:
            result_abs.unlink()
        except FileNotFoundError:
            pass
        except OSError as exc:
            raise GenerationJobConflict("Generation result could not be removed. Retry the discard.") from exc
        with suppress(OSError):
            result_abs.parent.rmdir()

    def _mark_discard_repair_complete(self, job_id: str, result_path: str) -> None:
        with connect(self.library_path) as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT status, metadata FROM generation_jobs WHERE id=?", (job_id,)).fetchone()
            if row is None or row["status"] != "discarded":
                conn.commit()
                return
            metadata = _from_json(row["metadata"], {})
            if not isinstance(metadata, dict):
                conn.commit()
                return
            if not metadata.get("discard_repair_pending") or metadata.get("discarded_result_path") != result_path:
                conn.commit()
                return
            metadata.pop("discard_repair_pending", None)
            conn.execute(
                "UPDATE generation_jobs SET metadata=?, updated_at=? WHERE id=?",
                (_to_json(metadata), now(), job_id),
            )
            conn.commit()

    @contextmanager
    def _claim_discard(self, job_id: str):
        # The running app has an exclusive library lease. Within it, distinguish
        # a live cleanup from a persisted repair left behind by an interruption.
        key = (self.library_path.resolve(), job_id)
        with _ACTIVE_DISCARDS_LOCK:
            if key in _ACTIVE_DISCARDS:
                raise GenerationJobConflict("This result is already being discarded")
            _ACTIVE_DISCARDS.add(key)
        try:
            yield
        finally:
            with _ACTIVE_DISCARDS_LOCK:
                _ACTIVE_DISCARDS.remove(key)

    def _resume_pending_discard_repair(self, job_id: str) -> GenerationJobRecord | None:
        with connect(self.library_path) as conn:
            row = conn.execute("SELECT * FROM generation_jobs WHERE id=?", (job_id,)).fetchone()
        if row is None or row["status"] != "discarded":
            return None
        metadata = _from_json(row["metadata"], {})
        if not isinstance(metadata, dict) or not metadata.get("discard_repair_pending"):
            return None
        result_path = metadata.get("discarded_result_path")
        if not isinstance(result_path, str) or not result_path:
            return None
        job = self._record_from_row(row).model_copy(update={"result_path": result_path})
        self._repair_generation_job_references_to_result(job)
        try:
            result_abs = self._resolve_job_result_image_path(job)
        except GenerationJobConflict as exc:
            if "missing" not in str(exc).lower():
                raise
            self._mark_discard_repair_complete(job_id, result_path)
            return self.get_job(job_id)
        self._remove_discarded_result_file(result_abs)
        self._mark_discard_repair_complete(job_id, result_path)
        return self.get_job(job_id)

    def resume_pending_discard_repairs(self) -> list[GenerationJobRecord]:
        with connect(self.library_path) as conn:
            rows = conn.execute(
                "SELECT id, metadata FROM generation_jobs WHERE status='discarded' ORDER BY created_at ASC"
            ).fetchall()
        resumed: list[GenerationJobRecord] = []
        for row in rows:
            metadata = _from_json(row["metadata"], {})
            if not isinstance(metadata, dict) or not metadata.get("discard_repair_pending"):
                continue
            try:
                with self._claim_discard(row["id"]):
                    repaired = self._resume_pending_discard_repair(row["id"])
            except (GenerationJobConflict, OSError):
                logger.warning("Could not resume discard repair for %s", row["id"], exc_info=True)
                continue
            if repaired is not None:
                resumed.append(repaired)
        return resumed

    def discard_job(self, job_id: str, *, check: GenerationDiscardCheck | None = None) -> GenerationJobRecord:
        with self._claim_discard(job_id):
            return self._discard_job(job_id, check)

    def _discard_job(self, job_id: str, check: GenerationDiscardCheck | None) -> GenerationJobRecord:
        pending = self._resume_pending_discard_repair(job_id)
        if pending is not None:
            return pending
        job = self.get_job(job_id)
        if job.status == "accepted" or job.accepted_image_id:
            raise GenerationJobConflict("Accepted generation jobs cannot be discarded")
        if not self._result_path_is_discardable(job):
            raise GenerationJobConflict("Only transient generation results in a safe path can be discarded")
        # The terminal transition owns the discard before any downstream repair
        # can mutate another job. A competing status update therefore wins or
        # loses before repair, never after a side effect has been applied.
        result_abs = self._resolve_job_result_image_path(job)
        timestamp = now()
        with connect(self.library_path) as conn:
            conn.execute("BEGIN IMMEDIATE")
            metadata = self._discard_metadata(conn, job, check)
            cursor = conn.execute(
                """
                UPDATE generation_jobs
                SET status='discarded', result_path=NULL, result_width=NULL, result_height=NULL, result_sha256=NULL,
                    metadata=?, discarded_at=?, updated_at=?
                WHERE id=? AND status='succeeded' AND accepted_image_id IS NULL
                """,
                (_to_json(metadata), timestamp, timestamp, job_id),
            )
            conn.commit()
        if cursor.rowcount != 1:
            current = self.get_job(job_id)
            raise GenerationJobConflict(f"Only transient succeeded generation results can be discarded; current status is {current.status}")
        self._repair_generation_job_references_to_result(job)
        self._remove_discarded_result_file(result_abs)
        self._mark_discard_repair_complete(job_id, job.result_path or "")
        return self.get_job(job_id)

    def _retry_inputs(self, job: GenerationJobRecord, retry_id: str) -> tuple[dict, list[dict]]:
        parameters = sanitize_generation_parameters(job.parameters)
        if is_canvas_edit(parameters):
            for spec in parameters["input_images"]:
                spec["source_sha256"] = canvas_source_sha256(job, spec, self.library_path)
        return self._prepare_reference_input_clones(retry_id, parameters)

    def retry_failed_job(self, job_id: str) -> GenerationJobRecord:
        retry_id = new_id("gen")
        timestamp = now()
        inserted = False
        try:
            with connect(self.library_path) as conn:
                row = conn.execute("SELECT * FROM generation_jobs WHERE id=?", (job_id,)).fetchone()
            if row is None:
                raise KeyError(job_id)
            job = self._record_from_row(row)
            if job.provider == OPENAI_IMAGES_PROVIDER:
                raise GenerationJobConflict("API jobs require a new explicit confirmation")
            if is_direct_cutout(job.parameters):
                raise GenerationJobConflict("Start a new Direct cutout from the editor")
            if job.status != "failed":
                raise GenerationJobConflict(f"Only failed generation jobs can be retried; current status is {job.status}")
            prepared_parameters, reference_image_copies = self._retry_inputs(job, retry_id)
            retry_metadata = {
                "retry_of_generation_job_id": job.id,
                "retry_reason": "failed_retry",
            }
            if reference_image_copies:
                retry_metadata["reference_image_copies"] = reference_image_copies
            with connect(self.library_path) as conn:
                conn.execute("BEGIN IMMEDIATE")
                current = conn.execute("SELECT * FROM generation_jobs WHERE id=?", (job_id,)).fetchone()
                if current is None:
                    raise KeyError(job_id)
                if current["status"] != "failed":
                    raise GenerationJobConflict(f"Only failed generation jobs can be retried; current status is {current['status']}")
                original_metadata = _from_json(current["metadata"], {})
                if not isinstance(original_metadata, dict):
                    original_metadata = {}
                original_metadata = sanitize_generation_parameters(original_metadata, redact_image_data=True)
                if original_metadata.get("retried_by_generation_job_id"):
                    raise GenerationJobConflict("Failed generation job has already been retried")
                original_metadata["retried_by_generation_job_id"] = retry_id
                cursor = conn.execute(
                    """
                    UPDATE generation_jobs
                    SET metadata=?, updated_at=?
                    WHERE id=? AND status='failed' AND metadata=?
                    """,
                    (_to_json(original_metadata), timestamp, job.id, current["metadata"]),
                )
                if cursor.rowcount != 1:
                    raise GenerationJobConflict("Failed generation job has already been retried")
                conn.execute(
                    """
                    INSERT INTO generation_jobs(
                        id, source_item_id, mode, provider, model, status, prompt_language,
                        prompt_text, edited_prompt_text, reference_image_ids, parameters,
                        metadata, generation_group_id, generation_group_index, generation_group_size,
                        created_at, updated_at
                    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                    """,
                    (
                        retry_id,
                        job.source_item_id,
                        job.mode,
                        job.provider,
                        job.model,
                        "queued",
                        job.prompt_language,
                        job.prompt_text,
                        job.edited_prompt_text,
                        _to_json(job.reference_image_ids),
                        _to_json(prepared_parameters),
                        _to_json(retry_metadata),
                        job.generation_group_id,
                        job.generation_group_index,
                        job.generation_group_size,
                        timestamp,
                        timestamp,
                    ),
                )
                conn.commit()
            inserted = True
            return self.get_job(retry_id)
        except Exception:
            if not inserted:
                self._cleanup_generation_reference_clones(retry_id)
            raise

    def discard_and_retry_job(self, job_id: str, *, check: GenerationDiscardCheck | None = None) -> GenerationJobRetryResult:
        with self._claim_discard(job_id):
            return self._discard_and_retry_job(job_id, check)

    def _discard_and_retry_job(self, job_id: str, check: GenerationDiscardCheck | None) -> GenerationJobRetryResult:
        original = self.get_job(job_id)
        if original.provider == OPENAI_IMAGES_PROVIDER:
            raise GenerationJobConflict("API jobs require a new explicit confirmation")
        if is_direct_cutout(original.parameters):
            raise GenerationJobConflict("Start a new Direct cutout from the editor")
        if _has_private_cutout_inputs(original.parameters):
            raise GenerationJobConflict("Reopen the cutout editor to create another local version")
        pending = self._resume_pending_discard_repair(job_id)
        if pending is not None:
            retry_id = pending.metadata.get("retried_by_generation_job_id")
            if isinstance(retry_id, str) and retry_id:
                return GenerationJobRetryResult(discarded_job=pending, retry_job=self.get_job(retry_id))
        job = original
        if job.status == "accepted" or job.accepted_image_id:
            raise GenerationJobConflict("Saved generation jobs cannot be retried. Create a variant instead.")
        if job.status != "succeeded" or not job.result_path:
            raise GenerationJobConflict("Only unsaved ready generation results can be retried")
        if not self._result_path_is_discardable(job):
            raise GenerationJobConflict("Only transient generation results in a safe path can be retried")
        # As with discard_job, claim the terminal state before repairing any
        # downstream generation references.
        result_abs = self._resolve_job_result_image_path(job)
        retry_id = new_id("gen")
        timestamp = now()
        retry_metadata = {
            "retry_of_generation_job_id": job.id,
            "retry_reason": "discard_and_retry",
        }
        # Do not sacrifice a working result for a retry with a missing or
        # stale source. Each new canvas job must own its own verified copy.
        try:
            if is_canvas_edit(job.parameters):
                parameters, copies = self._retry_inputs(job, retry_id)
                retry_metadata["reference_image_copies"] = copies
            else:
                parameters = sanitize_generation_parameters(job.parameters)
            self._commit_discard_retry(job, retry_id, parameters, retry_metadata, timestamp, check)
        except Exception:
            if is_canvas_edit(job.parameters):
                self._cleanup_generation_reference_clones(retry_id)
            raise
        self._repair_generation_job_references_to_result(job)
        self._remove_discarded_result_file(result_abs)
        self._mark_discard_repair_complete(job_id, job.result_path or "")
        return GenerationJobRetryResult(discarded_job=self.get_job(job.id), retry_job=self.get_job(retry_id))

    def _commit_discard_retry(self, job, retry_id, parameters, retry_metadata, timestamp, check):
        with connect(self.library_path) as conn:
            conn.execute("BEGIN IMMEDIATE")
            discarded_metadata = self._discard_metadata(conn, job, check)
            discarded_metadata["retried_by_generation_job_id"] = retry_id
            cursor = conn.execute(
                """
                UPDATE generation_jobs
                SET status='discarded', result_path=NULL, result_width=NULL, result_height=NULL, result_sha256=NULL,
                    metadata=?, discarded_at=?, updated_at=?
                WHERE id=? AND status='succeeded' AND accepted_image_id IS NULL
                """,
                (_to_json(discarded_metadata), timestamp, timestamp, job.id),
            )
            if cursor.rowcount != 1:
                conn.rollback()
                current = self.get_job(job.id)
                raise GenerationJobConflict(f"Only unsaved ready generation results can be retried; current status is {current.status}")
            conn.execute(
                """
                INSERT INTO generation_jobs(
                    id, source_item_id, mode, provider, model, status, prompt_language,
                    prompt_text, edited_prompt_text, reference_image_ids, parameters,
                    metadata, generation_group_id, generation_group_index, generation_group_size,
                    created_at, updated_at
                ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                """,
                (
                    retry_id,
                    job.source_item_id,
                    job.mode,
                    job.provider,
                    job.model,
                    "queued",
                    job.prompt_language,
                    job.prompt_text,
                    job.edited_prompt_text,
                    _to_json(job.reference_image_ids),
                    _to_json(parameters),
                    _to_json(retry_metadata),
                    job.generation_group_id,
                    job.generation_group_index,
                    job.generation_group_size,
                    timestamp,
                    timestamp,
                ),
            )
            conn.commit()

    def cancel_job(self, job_id: str) -> GenerationJobRecord:
        job = self.get_job(job_id)
        if job.provider == OPENAI_IMAGES_PROVIDER and job.status == "running":
            raise GenerationJobConflict("An API request in progress cannot be cancelled or refunded here")
        if job.status not in {"queued", "running"}:
            raise GenerationJobConflict(f"Only queued or running generation jobs can be cancelled; current status is {job.status}")
        timestamp = now()
        with connect(self.library_path) as conn:
            cursor = conn.execute(
                """
                UPDATE generation_jobs
                SET status='cancelled', cancelled_at=?, completed_at=?, updated_at=?
                WHERE id=? AND (status='queued' OR (status='running' AND provider<>?))
                """,
                (timestamp, timestamp, timestamp, job_id, OPENAI_IMAGES_PROVIDER),
            )
            conn.commit()
        if cursor.rowcount != 1:
            current = self.get_job(job_id)
            raise GenerationJobConflict(f"Only queued or running generation jobs can be cancelled; current status is {current.status}")
        return self.get_job(job_id)

    def create_job_set(self, payload: GenerationJobCreate, count: int, *, request_id: str | None = None) -> GenerationJobSetRecord:
        if request_id:
            return self.create_once(payload, request_id, count)[0]
        return self._create_job_set(self._prepare_draft_sources(payload), count)

    def _create_job_set(self, payload: GenerationJobCreate, count: int, *, _connection=None) -> GenerationJobSetRecord:
        if "image_edit" in (payload.parameters or {}):
            raise GenerationJobConflict("Image editor supports one job at a time")
        if count not in {1, 3, 5, 10}:
            raise GenerationJobConflict("Generation set count must be one of 1, 3, 5, or 10")
        if payload.provider == "manual_upload" and count != 1:
            raise GenerationJobConflict("Manual result upload supports one image at a time")
        if payload.source_item_id:
            self.items.get_item(payload.source_item_id)
        parameters = sanitize_generation_parameters(payload.parameters)
        input_images = parameters.get("input_images")
        input_limit = GENERATION_INPUT_LIMITS.get(payload.provider, MAX_GENERATION_INPUT_IMAGES)
        if isinstance(input_images, list) and len(input_images) > input_limit:
            raise GenerationJobConflict(f"Generation edit supports up to {input_limit} input images")
        generation_group_id = new_id("gen-group")
        prepared_rows = []
        job_ids: list[str] = []
        preexisting_reference_paths: dict[str, set[Path]] = {}
        timestamp = now()
        try:
            for index in range(1, count + 1):
                job_id = new_id("gen")
                job_ids.append(job_id)
                reference_root = self.library_path / GENERATION_REFERENCE_ROOT / job_id
                if reference_root.is_dir() and not reference_root.is_symlink():
                    preexisting_reference_paths[job_id] = {
                        path for path in reference_root.rglob("*")
                    }
                else:
                    preexisting_reference_paths[job_id] = set()
                prepared_parameters, library_reference_ids = self._prepare_library_reference_inputs(job_id, parameters)
                prepared_parameters, reference_image_copies = self._prepare_reference_input_clones(job_id, prepared_parameters, paid=payload.provider == OPENAI_IMAGES_PROVIDER)
                prepared_parameters = sanitize_generation_parameters(prepared_parameters)
                metadata = {"reference_image_copies": reference_image_copies} if reference_image_copies else {}
                prepared_rows.append((
                    job_id,
                    payload.source_item_id,
                    payload.mode,
                    payload.provider,
                    payload.model,
                    "queued",
                    payload.prompt_language,
                    payload.prompt_text,
                    payload.edited_prompt_text,
                    _to_json(library_reference_ids or payload.reference_image_ids),
                    _to_json(prepared_parameters),
                    _to_json(metadata),
                    generation_group_id,
                    index,
                    count,
                    timestamp,
                    timestamp,
                ))
            with nullcontext(_connection) if _connection is not None else connect(self.library_path) as conn:
                conn.execute(
                    "INSERT INTO generation_sets(generation_group_id, provider, total, created_at, updated_at) VALUES(?,?,?,?,?)",
                    (generation_group_id, payload.provider, count, timestamp, timestamp),
                )
                conn.executemany(
                    """
                    INSERT INTO generation_jobs(
                        id, source_item_id, mode, provider, model, status, prompt_language,
                        prompt_text, edited_prompt_text, reference_image_ids, parameters,
                        metadata, generation_group_id, generation_group_index, generation_group_size,
                        created_at, updated_at
                    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                    """,
                    prepared_rows,
                )
                if _connection is None:
                    conn.commit()
        except Exception:
            for job_id in job_ids:
                self._cleanup_generation_reference_clones(job_id, preserve_paths=preexisting_reference_paths.get(job_id, set()))
            raise
        return self.get_generation_set(generation_group_id, _connection=_connection)

    def _cleanup_generation_reference_clones(self, job_id: str, *, preserve_paths: set[Path] | None = None) -> None:
        preserved = preserve_paths or set()
        root = self.library_path / GENERATION_REFERENCE_ROOT / job_id
        if not root.is_dir() or root.is_symlink() or root.parent.is_symlink() or root.resolve() != self.library_path.resolve() / GENERATION_REFERENCE_ROOT / job_id:
            return
        for path in sorted(root.rglob("*"), key=lambda value: len(value.parts), reverse=True):
            if path in preserved or path.is_symlink() or not path.is_file():
                continue
            with suppress(OSError):
                path.unlink()
        for path in sorted(root.rglob("*"), key=lambda value: len(value.parts), reverse=True):
            if path in preserved or path.is_symlink() or not path.is_dir():
                continue
            with suppress(OSError):
                path.rmdir()
        with suppress(OSError):
            root.rmdir()

    def cancel_active_jobs(self) -> int:
        """Cancel queued work and non-API runs. An in-flight paid request must finish before updating."""
        timestamp = now()
        with connect(self.library_path) as conn:
            conn.execute("BEGIN IMMEDIATE")
            if conn.execute("SELECT 1 FROM generation_jobs WHERE status='running' AND provider=? LIMIT 1",
                            (OPENAI_IMAGES_PROVIDER,)).fetchone():
                return 0
            cursor = conn.execute(
                """
                UPDATE generation_jobs
                SET status='cancelled', cancelled_at=?, completed_at=?, updated_at=?
                WHERE (status='queued' OR (status='running' AND provider<>?))
                """,
                (timestamp, timestamp, timestamp, OPENAI_IMAGES_PROVIDER),
            )
            conn.commit()
        return int(cursor.rowcount)

    def get_provider_queue_state(self, provider: str) -> GenerationProviderQueueState:
        with connect(self.library_path) as conn:
            row = conn.execute("SELECT * FROM provider_queue_states WHERE provider=?", (provider,)).fetchone()
        return self._provider_queue_state_from_row(provider, row)

    def list_provider_queue_states(
        self, providers: list[str] | None = None, *, _connection=None,
    ) -> list[GenerationProviderQueueState]:
        requested = list(dict.fromkeys(str(provider) for provider in (providers or []) if provider))
        with nullcontext(_connection) if _connection is not None else closing(connect(self.library_path)) as conn:
            rows = conn.execute("SELECT * FROM provider_queue_states ORDER BY provider ASC").fetchall()
        by_provider = {row["provider"]: row for row in rows}
        names = requested or list(by_provider)
        return [self._provider_queue_state_from_row(provider, by_provider.get(provider)) for provider in names]

    def record_provider_rate_limit(self, provider: str, retry_after_seconds: int | None = None) -> GenerationProviderQueueState:
        timestamp = now()
        current_time = datetime.now(timezone.utc)
        with connect(self.library_path) as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT * FROM provider_queue_states WHERE provider=?", (provider,)).fetchone()
            existing_until = _parse_timestamp(row["paused_until"]) if row else None
            if existing_until and existing_until > current_time:
                if retry_after_seconds is not None:
                    delay = max(0, min(300, int(retry_after_seconds)))
                    extended_until = current_time + timedelta(seconds=delay)
                    if extended_until > existing_until:
                        conn.execute(
                            """
                            UPDATE provider_queue_states
                            SET paused_until=?, retry_after_seconds=?, backoff_seconds=?, updated_at=?
                            WHERE provider=?
                            """,
                            (extended_until.isoformat(), delay, delay, timestamp, provider),
                        )
                conn.commit()
                return self.get_provider_queue_state(provider)
            incident_count = (int(row["incident_count"]) if row else 0) + 1
            fallback = (60, 120, 240, 300)[min(incident_count - 1, 3)]
            delay = max(0, min(300, int(retry_after_seconds))) if retry_after_seconds is not None else fallback
            paused_until = (current_time + timedelta(seconds=delay)).isoformat()
            conn.execute(
                """
                INSERT INTO provider_queue_states(
                    provider, paused_until, retry_after_seconds, backoff_seconds,
                    incident_count, wave_active, updated_at
                ) VALUES(?,?,?,?,?,?,?)
                ON CONFLICT(provider) DO UPDATE SET
                    paused_until=excluded.paused_until,
                    retry_after_seconds=excluded.retry_after_seconds,
                    backoff_seconds=excluded.backoff_seconds,
                    incident_count=excluded.incident_count,
                    wave_active=0,
                    updated_at=excluded.updated_at
                """,
                (provider, paused_until, delay, delay, incident_count, 0, timestamp),
            )
            conn.commit()
        return self.get_provider_queue_state(provider)

    def mark_provider_wave_started(self, provider: str) -> None:
        timestamp = now()
        with connect(self.library_path) as conn:
            conn.execute(
                "UPDATE provider_queue_states SET wave_active=1, updated_at=? WHERE provider=? AND backoff_seconds > 0",
                (timestamp, provider),
            )
            conn.commit()

    def clear_provider_backoff_if_drained(self, provider: str, *, active_count: int) -> None:
        if active_count:
            return
        timestamp = now()
        with connect(self.library_path) as conn:
            row = conn.execute("SELECT * FROM provider_queue_states WHERE provider=?", (provider,)).fetchone()
            if row is None or not row["wave_active"]:
                return
            queued = conn.execute(
                "SELECT COUNT(*) FROM generation_jobs WHERE provider=? AND status='queued'",
                (provider,),
            ).fetchone()[0]
            if queued:
                return
            conn.execute(
                """
                UPDATE provider_queue_states
                SET paused_until=NULL, retry_after_seconds=0, backoff_seconds=0,
                    incident_count=0, wave_active=0, updated_at=?
                WHERE provider=?
                """,
                (timestamp, provider),
            )
            conn.commit()

    def _provider_queue_state_from_row(self, provider: str, row) -> GenerationProviderQueueState:
        if row is None:
            return GenerationProviderQueueState(provider=provider)
        paused_until = row["paused_until"]
        expiry = _parse_timestamp(paused_until)
        remaining = max(0, math.ceil((expiry - datetime.now(timezone.utc)).total_seconds())) if expiry else 0
        return GenerationProviderQueueState(
            provider=provider,
            paused=bool(expiry and expiry > datetime.now(timezone.utc)),
            paused_until=paused_until,
            retry_after_seconds=remaining,
            backoff_seconds=int(row["backoff_seconds"] or 0),
        )

    def next_queued_provider_jobs(
        self, provider: str, *, limit: int, local_only: bool = False, subject_available: bool = True,
    ) -> list[GenerationJobRecord]:
        # Filter before LIMIT. A long remote backlog must not hide local edits.
        # Plain cutout can fall back to a provider, so it stays paused.
        local_filter = """
            AND CASE WHEN json_valid(parameters)
                     THEN json_extract(parameters, '$.image_edit.mode') END IN (?, ?, ?)
        """ if local_only else ""
        # Stream in indexed order. Once the CPU slot is occupied, skip further
        # subject predictions without blocking a resize later in the same queue.
        jobs = []
        with connect(self.library_path) as conn:
            rows = conn.execute(
                f"""
                SELECT * FROM generation_jobs
                WHERE provider=? AND status='queued'
                {local_filter}
                ORDER BY created_at ASC
                """,
                (provider, *LOCAL_EDIT_MODES) if local_only else (provider,),
            )
            for row in rows:
                job = self._record_from_row(row)
                edit = job.parameters.get("image_edit")
                if local_only and (not isinstance(edit, dict) or edit.get("mode") not in LOCAL_EDIT_MODES):
                    continue
                if is_subject_cutout(job):
                    if not subject_available:
                        continue
                    subject_available = False
                jobs.append(job)
                if len(jobs) >= limit:
                    break
        return jobs

    def _resolve_legacy_retry(self, job: GenerationJobRecord) -> None:
        # Older native retries shared the first job's copy. Resolve this on
        # read only, without changing the stored job or trusting a client ID.
        job.metadata.pop("legacy_edit_source_id", None)
        parent = job.metadata.get("retry_of_generation_job_id")
        if not parent or job.provider != "openai_codex_oauth_native" or not is_canvas_edit(job.parameters):
            return
        inputs = job.parameters.get("input_images")
        if not isinstance(inputs, list) or len(inputs) != 1 or not isinstance(inputs[0], dict):
            return
        spec = inputs[0]
        path = Path(str(spec.get("result_path") or ""))
        if (spec.get("source_sha256") or len(path.parts) != 3
                or path.parts[0] != GENERATION_REFERENCE_ROOT or path.parts[1] == job.id):
            return
        child = job.id
        seen = {child}
        with closing(connect(self.library_path)) as conn:
            while isinstance(parent, str) and parent and parent not in seen:
                ancestor = conn.execute(
                    "SELECT parameters, metadata FROM generation_jobs WHERE id=? AND provider=? AND mode=?",
                    (parent, job.provider, job.mode),
                ).fetchone()
                if not ancestor:
                    return
                meta = _from_json(ancestor["metadata"], {})
                params = _from_json(ancestor["parameters"], {})
                if (not isinstance(meta, dict) or meta.get("retried_by_generation_job_id") != child
                        or not isinstance(params, dict) or not is_canvas_edit(params)
                        or params.get("input_images") != inputs):
                    return
                if parent == path.parts[1]:
                    job.metadata["legacy_edit_source_id"] = parent
                    if meta.get("reference_image_copies"):
                        job.metadata["reference_image_copies"] = meta["reference_image_copies"]
                    return
                seen.add(parent)
                child, parent = parent, meta.get("retry_of_generation_job_id")

    def _record_from_row(self, row) -> GenerationJobRecord:
        data = dict(row)
        data["reference_image_ids"] = [str(value) for value in _from_json(data.get("reference_image_ids"), [])]
        params = _from_json(data.get("parameters"), {})
        meta = _from_json(data.get("metadata"), {})
        data["parameters"] = params if isinstance(params, dict) else {}
        data["metadata"] = meta if isinstance(meta, dict) else {}
        if data.get("accepted_item_id"):
            data["accepted_destination"] = {
                "id": data["accepted_item_id"],
                "title": data["accepted_item_title"],
                "created_as_new": data["metadata"].get("_generation_accept_mode") == "new_item",
            }
        job = GenerationJobRecord(**data)
        self._resolve_legacy_retry(job)
        return job
