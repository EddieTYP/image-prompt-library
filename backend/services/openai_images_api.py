"""Explicitly approved calls to the OpenAI Platform Images API.

No OAuth tokens, ambient API keys, URL overrides, image URLs or automatic retries.
A tab can use a temporary key or one saved revision. It cannot rearm a job.
"""
from __future__ import annotations

from dataclasses import dataclass
import hashlib
from pathlib import Path
import re
import secrets
from threading import Lock
import time

import httpx
from pydantic import SecretStr

from backend.schemas import GenerationJobCreate
from backend.services.generation_jobs import (
    OPENAI_IMAGES_PROVIDER, GenerationJobConflict, GenerationJobRepository,
)
from backend.services.image_edit import validate_edit
from backend.services.direct_cutout import DirectCutoutError
from backend.services.image_key_store import key_operation
from backend.services.openai_image_render import MAX_INPUT_IMAGES, image_report, render_image


MODELS = ("gpt-image-2.6-sunburst", "gpt-image-2.6-flare")
QUALITIES = ("auto", "low", "medium", "high", "xhigh", "max")
SIZES = {
    "1:1": "1024x1024", "3:4": "960x1280", "4:3": "1280x960", "9:16": "864x1536", "16:9": "1536x864",
    "3:2": "1536x1024", "2:3": "1024x1536",
}
SESSION_SECONDS = 3600
PARAMETERS = {
    "quality", "requested_aspect_ratio", "aspect_ratio_prompt_injection", "input_images", "image_edit",
    "prompt_template", "prompt_template_values", "prompt_template_resolved_text",
}


class ImageAPIError(RuntimeError):
    """Only preselected messages may be persisted or returned to the UI."""

    def __init__(self, kind: str, safe_message: str):
        self.kind = kind
        super().__init__(safe_message)


@dataclass(frozen=True)
class _Connection:
    expires: float
    temporary: SecretStr | None = None
    saved_id: str | None = None


class StaleImageKey(RuntimeError):
    pass


class ImageAPISessions:
    """A saved session refers to one exact OS credential. It never caches its key."""

    def __init__(self, vault=None):
        self._lock = Lock()
        self._vault = vault
        self._entries: dict[str, _Connection] = {}
        self._revision = secrets.token_hex(16)
        self._observed = None

    def permits_storage(self, client, server):
        return self._vault is not None and self._vault.permits(client, server)

    @staticmethod
    def _identity(record):
        if not record:
            return None
        prefix, key = record
        if key is None:
            return "invalid:" + prefix
        # A manual password change can retain the app-generated prefix.
        # The fingerprint stays in process memory and is never sent to a client.
        return prefix + ":" + hashlib.sha256(key.get_secret_value().encode("ascii")).hexdigest()

    def _saved(self):
        record = self._vault.read()
        ident = self._identity(record)
        if ident != self._observed:
            self._observed = ident
            # Distinguish two empty states across a save+forget, and across restarts.
            self._revision = secrets.token_hex(16)
            self._entries = {t: e for t, e in self._entries.items()
                             if not e.saved_id or e.saved_id == ident}
        return record

    def saved_status(self):
        with self._lock:
            saved = self._saved()
            return {"persistence": self._vault.kind, "saved": bool(saved), "revision": self._revision,
                    "corrupt": bool(saved and saved[1] is None)}

    def _capacity(self):
        now = time.monotonic()
        self._entries = {t: e for t, e in self._entries.items() if e.expires > now}
        if len(self._entries) >= 32:
            raise ValueError("Too many active connections")

    def _connect(self, temporary=None, saved_id=None):
        token = secrets.token_urlsafe(32)
        self._entries[token] = _Connection(time.monotonic() + SESSION_SECONDS, temporary, saved_id)
        return token

    @staticmethod
    def _validate(value):
        if not re.fullmatch(r"sk-[a-zA-Z0-9_-]{16,512}", value):
            raise ValueError("Invalid OpenAI project key format")
        return SecretStr(value)

    def connect(self, value: str) -> str:
        temporary = self._validate(value)
        with self._lock:
            self._capacity()
            return self._connect(temporary=temporary)

    def manage(self, operation, revision, value=None):
        with self._lock, key_operation(self._vault):
            saved = self._saved()
            if revision != self._revision:
                raise StaleImageKey()
            if operation == "forget":
                if not saved:
                    raise StaleImageKey()
                self._vault.remove()
                # A temporary tab might also have been given this exact key.
                self._entries = {t: e for t, e in self._entries.items()
                                 if not e.saved_id and e.temporary != saved[1]}
                if self._saved():
                    raise OSError("Could not verify removal")
                return None
            self._capacity()
            if operation == "save" and not saved:
                record = (secrets.token_hex(16), self._validate(value))
                self._vault.save(*record)
                if self._saved() != record:
                    raise OSError("Could not verify saved key")
                return self._connect(saved_id=self._observed)
            if operation == "restore" and saved and saved[1] is not None:
                return self._connect(saved_id=self._observed)
            raise StaleImageKey()

    def disconnect(self, token: str) -> None:
        with self._lock:
            self._entries.pop(token, None)

    def clear(self) -> None:
        with self._lock:
            self._entries.clear()

    def _key(self, token: str) -> SecretStr:
        entry = self._entries.get(token)
        if entry and entry.expires > time.monotonic():
            if entry.temporary is not None:
                return entry.temporary
            try:
                record = self._saved()
            except OSError:
                record = None
            # An OS unlock prompt can outlast the original tab capability.
            if (record and record[1] is not None and entry.saved_id == self._observed
                    and entry.expires > time.monotonic()):
                return record[1]
        self._entries.pop(token, None)
        raise ImageAPIError("api_expired", "Reconnect to OpenAI API before sending.")

    def require(self, token: str, *, peer=None) -> None:
        with self._lock:
            entry = self._entries.get(token)
            if peer and entry and entry.saved_id and not self.permits_storage(*peer):
                raise PermissionError("Open the app in the host account.")
            self._key(token)

    def reserve(self, token: str, repo: GenerationJobRepository, job_id: str, ordinal: int) -> SecretStr:
        # Serialize removal with every upstream call, including an edit's second call.
        with self._lock:
            entry = self._entries.get(token)
            with key_operation(self._vault if entry and entry.saved_id else None):
                key = self._key(token)
                repo.record_api_attempt(job_id, ordinal)
                return key


def validate_api_request(payload: GenerationJobCreate) -> int:
    """Compute the exact upper bound on billable calls before creating any job."""
    params = payload.parameters
    if payload.provider != OPENAI_IMAGES_PROVIDER or payload.model not in MODELS:
        raise GenerationJobConflict("Select a supported OpenAI API image model")
    if not (payload.edited_prompt_text or payload.prompt_text).strip() or set(params) - PARAMETERS:
        raise GenerationJobConflict("Invalid OpenAI API image parameters")
    ratio = params.get("requested_aspect_ratio", "auto")
    if (params.get("quality") not in QUALITIES or ratio not in ("auto", *SIZES)
            or params.get("aspect_ratio_prompt_injection", False) is not False):
        raise GenerationJobConflict("Unsupported OpenAI API quality or size")
    images = params.get("input_images", [])
    if not isinstance(images, list) or len(images) > MAX_INPUT_IMAGES:
        raise GenerationJobConflict("Invalid number of reference images")
    if payload.mode not in (("image_edit", "text_reference_to_image") if images else ("text_to_image",)):
        raise GenerationJobConflict("Check the selected image operation and its references")
    for image in images:
        if not isinstance(image, dict) or set(image) - {
            "source", "name", "role", "image_id", "data_url", "source_item_id", "result_path", "draft_result_path",
        }:
            raise GenerationJobConflict("Invalid API image input")
        fields = [field for field in ("data_url", "image_id", "result_path") if image.get(field)]
        if len(fields) != 1 or not isinstance(image[fields[0]], str):
            raise GenerationJobConflict("Choose a single local source per reference")
        if fields[0] == "image_id" and image.get("source") != "library":
            raise GenerationJobConflict("Choose a library reference")
        if fields[0] == "data_url" and not image["data_url"].startswith("data:image/"):
            raise GenerationJobConflict("Remote images are not accepted")
    try:
        validate_edit(params, OPENAI_IMAGES_PROVIDER)
    except (ValueError, TypeError) as exc:
        raise GenerationJobConflict("Invalid API editor input") from exc
    edit = params.get("image_edit", {})
    if edit.get("mode") == "resize":
        raise GenerationJobConflict("Resizing is a local operation")
    if edit.get("mode") == "notes" and any(note["kind"] == "pin" for note in edit["notes"]):
        return 2
    return 1


def _failure(response: httpx.Response) -> ImageAPIError:
    # Never relay an upstream message, headers or response body. Even a 401 may echo a key.
    code = None
    try:
        data = response.json()
        if isinstance(data, dict) and isinstance(data.get("error"), dict):
            code = data["error"].get("code")
    except ValueError:
        pass
    if code in ("insufficient_quota", "credit_balance_exhausted", "billing_hard_limit_reached", "billing_not_active") or response.status_code == 402:
        return ImageAPIError("api_quota", "Check the API project's credits and billing limit.")
    if response.status_code == 401:
        return ImageAPIError("api_auth", "Check the OpenAI project key.")
    if response.status_code == 403 or code == "model_not_found":
        return ImageAPIError("api_access", "Check the project's model access and permissions.")
    if code in ("content_policy_violation", "moderation_blocked", "safety_violation"):
        return ImageAPIError("policy_violation", "The image request was declined by the provider.")
    if response.status_code == 429:
        return ImageAPIError("rate_limited", "OpenAI API rate limit reached.")
    if response.status_code in (400, 404, 413, 422):
        return ImageAPIError("api_request", "Check the model, image settings and input files.")
    return _unknown()


def _unknown() -> ImageAPIError:
    return ImageAPIError("api_unconfirmed", "The API outcome is uncertain. Check usage before sending again.")


def run_confirmed_image(library: Path, job_id: str, sessions: ImageAPISessions, token: str, limit: int):
    """Run one newly inserted job. The queue supplies a transient, bounded grant."""
    repo = GenerationJobRepository(library)
    job = repo.get_job(job_id)
    if job.provider != OPENAI_IMAGES_PROVIDER or job.status != "queued":
        raise GenerationJobConflict("Only a newly confirmed API image can run")
    job = repo.mark_running(job_id)
    calls = 0

    def collect(prompt, *, size, quality, image_model, input_images, transparent=False):
        nonlocal calls
        if calls >= limit:
            raise GenerationJobConflict("Request exceeds the confirmed limit")
        body = {
            "model": image_model, "prompt": prompt, "quality": quality, "size": size or "auto",
            "n": 1, "output_format": "png",
        }
        url = "https://api.openai.com/v1/images/generations"
        if transparent:
            body["background"] = "transparent"
        if input_images:
            url = "https://api.openai.com/v1/images/edits"
            body["images"] = [{"image_url": image["image_url"]} for image in input_images]
            body["store"] = False
        with httpx.Client(timeout=httpx.Timeout(30, read=300), follow_redirects=False, trust_env=False) as client:
            key = sessions.reserve(token, repo, job.id, calls + 1)
            calls += 1
            response = client.post(url, headers={"Authorization": "Bearer " + key.get_secret_value()}, json=body)
        if response.status_code != 200:
            raise _failure(response)
        envelope = response.json()
        data = envelope.get("data") if isinstance(envelope, dict) else None
        if not isinstance(data, list) or len(data) != 1 or not isinstance(data[0], dict):
            raise _unknown()
        result = data[0].get("b64_json")
        if not isinstance(result, str) or not result:
            raise _unknown()
        return result, image_report(data[0], envelope)

    try:
        image_bytes, metadata = render_image(
            job, library, auth_mode="openai_platform", image_model=job.model,
            quality=job.parameters["quality"], sizes=SIZES, collect_image=collect,
        )
        return repo.stage_result(job.id, image_bytes, "openai-api.png", metadata)
    except DirectCutoutError as exc:
        failure = ImageAPIError("api_cutout", f"{exc}. The request may have used credits.")
    except ImageAPIError as exc:
        if exc.kind == "api_auth":
            sessions.disconnect(token)
        failure = _unknown() if calls > 1 or (calls and exc.kind == "api_expired") else exc
    except Exception:
        # Includes timeouts, response decoding, compositing and disk errors after delivery.
        failure = _unknown() if calls else ImageAPIError("api_not_sent", "The API image was not sent. Check local inputs.")
    return repo.mark_failed(job.id, str(failure), error_kind=failure.kind)
