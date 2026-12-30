from __future__ import annotations

import hashlib
import json
import os
import re
import ssl
import subprocess
import sys
import threading
import time
import uuid
from contextlib import closing, nullcontext
from datetime import datetime, timezone
from functools import lru_cache
from http.client import HTTPException as HTTPTransportError
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import unquote, urlparse
from urllib.request import Request as UrlRequest
from urllib.request import url2pathname, urlopen

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, Field

from backend.config import resolve_app_version
from backend.db import connect
from backend.services.app_upgrade import (
    claim_update, discard_stage, installed_prefix, prefix_transaction, previous_version, read_receipt, release_stage,
    release_update, write_receipt,
)
from backend.services.generation_jobs import OPENAI_IMAGES_PROVIDER, GenerationJobRepository
from backend.services.update_gate import local_update_browser

router = APIRouter(tags=["app-updates"])

SEMVER_NUMBER = r"(?:0|[1-9]\d*)"
SEMVER_PRERELEASE_ID = rf"(?:{SEMVER_NUMBER}|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)"
RELEASE_RE = re.compile(
    rf"^v({SEMVER_NUMBER})\.({SEMVER_NUMBER})\.({SEMVER_NUMBER})"
    rf"(?:-({SEMVER_PRERELEASE_ID}(?:\.{SEMVER_PRERELEASE_ID})*))?"
    r"$"
)
SHA256_RE = re.compile(r"^[0-9a-fA-F]{64}$")
DEFAULT_RELEASE_BASE_URL = "https://github.com/EddieTYP/image-prompt-library/releases/download"
LATEST_RELEASE_URL = "https://github.com/EddieTYP/image-prompt-library/releases/latest"
UPDATE_LOCK = threading.Lock()
UPDATE_PREPARATION = threading.Lock()
UPDATE_CHECK_CACHE_LOCK = threading.Lock()
UPDATE_CHECK_SUCCESS_TTL_SECONDS = 24 * 60 * 60
UPDATE_CHECK_FAILURE_TTL_SECONDS = 15 * 60
_UPDATE_CHECK_CACHE: tuple[tuple[str, str], float, str | None, bool] | None = None


class ReleaseCheckError(RuntimeError):
    """The release source could not be checked or its metadata was incomplete."""


class ManifestNotFound(ReleaseCheckError):
    """A missing asset and a failed download need different fallback checks."""


class ActiveGenerationJobs(BaseModel):
    running: int = 0
    queued: int = 0
    paid_running: int = 0

    @property
    def total(self) -> int:
        return self.running + self.queued


class UpdateStatus(BaseModel):
    current_version: str
    latest_version: str | None = None
    update_available: bool = False
    release_url: str | None = None
    update_command: str | None = None
    checked_at: str
    error: str | None = None
    update_capability: str = "unknown"
    update_reason: str | None = None
    service_mode: str = "unknown"
    active_generation_jobs: ActiveGenerationJobs = Field(default_factory=ActiveGenerationJobs)
    can_restart: bool = False
    requires_manual_restart: bool = True


class AppUpdateRequest(BaseModel):
    request_id: str | None = Field(default=None, pattern=r"^[0-9a-f]{32}$")
    target_version: str | None = None
    cancel_active_generation_jobs: bool = False


class AppUpdateResult(BaseModel):
    job_id: str
    status: str
    target_version: str
    cancelled_generation_jobs: int = 0
    restart_mode: str = "manual"
    requires_manual_restart: bool = True
    message: str


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def release_base_url() -> str:
    return os.environ.get("IMAGE_PROMPT_LIBRARY_RELEASE_BASE_URL", DEFAULT_RELEASE_BASE_URL).rstrip("/")


def app_root() -> Path:
    return Path(__file__).resolve().parents[2]


def appctl_path() -> Path:
    return app_root() / "scripts" / "appctl.sh"


def release_asset_urls(version: str) -> dict[str, str]:
    base = release_base_url()
    if base.startswith("file://"):
        return {
            "artifact": f"{base}/image-prompt-library-{version}.tar.gz",
            "checksum": f"{base}/image-prompt-library-{version}.tar.gz.sha256",
            "manifest": f"{base}/image-prompt-library-{version}.manifest.json",
        }
    return {
        "artifact": f"{base}/{version}/image-prompt-library-{version}.tar.gz",
        "checksum": f"{base}/{version}/image-prompt-library-{version}.tar.gz.sha256",
        "manifest": f"{base}/{version}/image-prompt-library-{version}.manifest.json",
    }


def _open_release_url(request: str | UrlRequest, *, timeout: int):
    # Use Windows chain building for official downloads only. Keep existing
    # urllib behavior for private mirrors and explicit CA configurations.
    if (sys.platform == "win32" and release_base_url() == DEFAULT_RELEASE_BASE_URL
            and not os.environ.get("SSL_CERT_FILE") and not os.environ.get("SSL_CERT_DIR")):
        import truststore

        context = truststore.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        return urlopen(request, timeout=timeout, context=context)  # noqa: S310
    return urlopen(request, timeout=timeout)  # noqa: S310


def open_url_text(url: str, timeout: int = 5) -> str:
    with _open_release_url(url, timeout=timeout) as response:
        return response.read().decode("utf-8")


def resolve_url(url: str, timeout: int = 5) -> str:
    request = UrlRequest(url, headers={"User-Agent": "image-prompt-library"})
    with _open_release_url(request, timeout=timeout) as response:
        return response.geturl()


def validate_version(version: str) -> str:
    version = version.strip()
    if not RELEASE_RE.match(version):
        raise HTTPException(status_code=400, detail="Invalid update version")
    return version


def version_sort_key(version: str) -> tuple[int, int, int, int, tuple[tuple[int, int | str], ...]]:
    match = RELEASE_RE.match(version)
    if not match:
        return (0, 0, 0, 0, ((1, version),))
    prerelease = match.group(4)
    if not prerelease:
        return (int(match.group(1)), int(match.group(2)), int(match.group(3)), 1, ())
    segments: list[tuple[int, int | str]] = []
    for segment in prerelease.split("."):
        segments.append((0, int(segment)) if segment.isdigit() else (1, segment))
    return (int(match.group(1)), int(match.group(2)), int(match.group(3)), 0, tuple(segments))


def is_stable_version(version: str) -> bool:
    return "-" not in version.split("+", 1)[0]


def local_release_root() -> Path | None:
    base = release_base_url()
    parsed = urlparse(base)
    if parsed.scheme != "file":
        return None
    path = parsed.path
    if parsed.netloc and parsed.netloc.lower() not in {"", "localhost"}:
        path = f"//{parsed.netloc}{path}"
    return Path(url2pathname(path))


def local_release_versions() -> list[str]:
    root = local_release_root()
    if root is None:
        return []
    if not root.is_dir():
        raise ReleaseCheckError("Local release directory is unavailable")
    versions: list[str] = []
    failures: list[str] = []
    for manifest in root.glob("image-prompt-library-*.manifest.json"):
        version = manifest.name.removeprefix("image-prompt-library-").removesuffix(".manifest.json")
        if not RELEASE_RE.match(version) or not is_stable_version(version):
            continue
        try:
            verify_complete_release(version)
        except Exception as exc:
            failures.append(str(exc))
            continue
        versions.append(version)
    if failures and not versions:
        raise ReleaseCheckError("Local release assets failed verification")
    return sorted(versions, key=version_sort_key, reverse=True)


def github_release_versions(limit: int = 10, *, missing_manifest: str | None = None) -> list[str]:
    api_url = "https://api.github.com/repos/EddieTYP/image-prompt-library/releases?per_page=100"
    try:
        data = json.loads(open_url_text(api_url, timeout=5))
    except Exception as exc:
        raise ReleaseCheckError("Release check failed") from exc
    if not isinstance(data, list):
        raise ReleaseCheckError("Release check returned invalid data")
    candidates: dict[str, dict] = {}
    for release in data:
        if not isinstance(release, dict) or release.get("draft") or release.get("prerelease"):
            continue
        tag = str(release.get("tag_name") or "").strip()
        if not tag or not RELEASE_RE.match(tag) or not is_stable_version(tag):
            continue
        candidates[tag] = release

    def asset_names(tag: str) -> set[str]:
        assets = candidates[tag].get("assets")
        if not isinstance(assets, list) or not all(
                isinstance(asset, dict) and isinstance(asset.get("name"), str) for asset in assets):
            raise ReleaseCheckError("Release check returned invalid asset data")
        return {asset["name"] for asset in assets}

    mirror = release_base_url() != DEFAULT_RELEASE_BASE_URL
    if missing_manifest and not mirror and (missing_manifest not in candidates or
            f"image-prompt-library-{missing_manifest}.manifest.json" in asset_names(missing_manifest)):
        raise ReleaseCheckError("Release manifest availability could not be verified")

    versions: list[str] = []
    # GitHub lists published versions, not the contents of a private mirror.
    # A mirror may lag behind. Only an explicit 404 permits trying an older tag.
    mirror_missing = mirror and bool(missing_manifest)
    for tag in sorted(candidates, key=version_sort_key, reverse=True):
        if tag == missing_manifest:
            continue
        required = {
            f"image-prompt-library-{tag}.tar.gz",
            f"image-prompt-library-{tag}.tar.gz.sha256",
            f"image-prompt-library-{tag}.manifest.json",
        }
        if not required.issubset(asset_names(tag)):
            continue
        try:
            compatible = release_manifest_is_compatible(tag)
        except ManifestNotFound:
            if not mirror:
                raise
            mirror_missing = True
            continue
        if compatible:
            versions.append(tag)
            if len(versions) >= limit:
                break
    if mirror_missing and not versions:
        raise ReleaseCheckError("No compatible release could be verified on the mirror")
    return versions


@lru_cache(maxsize=16)
def _manifest_capabilities(url: str, version: str) -> frozenset[str]:
    try:
        manifest = json.loads(open_url_text(url, timeout=5))
    except HTTPError as exc:
        if exc.code == 404:
            raise ManifestNotFound("Release manifest not found") from exc
        raise ReleaseCheckError("Release manifest could not be downloaded") from exc
    except (OSError, ValueError, HTTPTransportError, RecursionError) as exc:
        raise ReleaseCheckError("Release manifest could not be read") from exc
    if (not isinstance(manifest, dict) or manifest.get("name") != "image-prompt-library"
            or manifest.get("version") != version
            or manifest.get("artifact") != f"image-prompt-library-{version}.tar.gz"):
        raise ReleaseCheckError("Release manifest identity mismatch")
    # v0.7 and earlier schema-1 releases predate the capability list.
    if manifest.get("schema_version") == 1 and "capabilities" not in manifest:
        return frozenset()
    if (not isinstance(manifest.get("capabilities"), list)
            or not all(isinstance(cap, str) for cap in manifest["capabilities"])):
        raise ReleaseCheckError("Release manifest is invalid")
    return frozenset(manifest["capabilities"])


def release_manifest_is_compatible(version: str, *, managed: bool = False) -> bool:
    capabilities = _manifest_capabilities(release_asset_urls(version)["manifest"], version)
    platform = "windows-powershell-v1" if sys.platform == "win32" else "posix-shell-v1"
    return platform in capabilities and (not managed or "managed-update-v1" in capabilities)


def github_latest_release_version() -> str:
    try:
        final_url = resolve_url(LATEST_RELEASE_URL, timeout=5)
    except Exception as exc:
        raise ReleaseCheckError("Latest release check failed") from exc
    parsed = urlparse(final_url)
    path = unquote(parsed.path).rstrip("/")
    prefix = "/EddieTYP/image-prompt-library/releases/tag/"
    trusted_pointer = (
        parsed.scheme == "https"
        and parsed.netloc.lower() == "github.com"
        and path.startswith(prefix)
    )
    version = path[len(prefix):] if trusted_pointer else ""
    if not RELEASE_RE.match(version) or not is_stable_version(version):
        raise ReleaseCheckError("Latest release pointer is invalid")
    return version


def latest_complete_release() -> str | None:
    _manifest_capabilities.cache_clear()
    if local_release_root() is not None:
        local_versions = local_release_versions()
        return local_versions[0] if local_versions else None
    missing_manifest = None
    try:
        latest = github_latest_release_version()
    except ReleaseCheckError:
        pass
    else:
        try:
            if release_manifest_is_compatible(latest):
                return latest
        except ManifestNotFound:
            # Check the official inventory or try the mirror's older versions.
            missing_manifest = latest
    versions = github_release_versions(limit=1, missing_manifest=missing_manifest)
    return versions[0] if versions else None


def cached_latest_complete_release(*, force_refresh: bool = False) -> str | None:
    global _UPDATE_CHECK_CACHE
    key = (release_base_url(), sys.platform)
    with UPDATE_CHECK_CACHE_LOCK:
        now = time.monotonic()
        if _UPDATE_CHECK_CACHE:
            cached_key, expires_at, cached_latest, cached_failure = _UPDATE_CHECK_CACHE
        else:
            cached_key, expires_at, cached_latest, cached_failure = None, 0.0, None, False
        if not force_refresh and cached_key == key and expires_at > now:
            if cached_failure:
                raise ReleaseCheckError("Release check failed")
            return cached_latest
        try:
            latest = latest_complete_release()
        except (ReleaseCheckError, HTTPException, URLError, OSError, ValueError, json.JSONDecodeError):
            _UPDATE_CHECK_CACHE = (key, now + UPDATE_CHECK_FAILURE_TTL_SECONDS, None, True)
            raise
        _UPDATE_CHECK_CACHE = (key, now + UPDATE_CHECK_SUCCESS_TTL_SECONDS, latest, False)
        return latest


def verify_complete_release(version: str, *, stage: Path | None = None) -> dict[str, str]:
    version = validate_version(version)
    urls = release_asset_urls(version)
    manifest_raw = open_url_text(urls["manifest"])
    checksum_raw = open_url_text(urls["checksum"])
    try:
        manifest = json.loads(manifest_raw)
    except json.JSONDecodeError as exc:
        raise HTTPException(status_code=409, detail="Release manifest is not valid JSON") from exc
    if not isinstance(manifest, dict):
        raise HTTPException(status_code=409, detail="Release manifest is not an object")
    expected_artifact = f"image-prompt-library-{version}.tar.gz"
    if (
        manifest.get("name") != "image-prompt-library"
        or manifest.get("version") != version
        or manifest.get("artifact") != expected_artifact
    ):
        raise HTTPException(status_code=409, detail="Release manifest identity mismatch")
    if stage is not None:
        platform = "windows-powershell-v1" if sys.platform == "win32" else "posix-shell-v1"
        capabilities = manifest.get("capabilities")
        if (not isinstance(capabilities, list)
                or platform not in capabilities or "managed-update-v1" not in capabilities):
            raise HTTPException(409, detail={"error": "incompatible_release"})
    expected_sha = str(manifest.get("sha256") or "").strip()
    checksum_lines = [line.strip() for line in checksum_raw.splitlines() if line.strip()]
    checksum_match = re.match(r"^([0-9a-fA-F]{64})(?:\s+.*)?$", checksum_lines[0]) if len(checksum_lines) == 1 else None
    if not SHA256_RE.match(expected_sha):
        raise HTTPException(status_code=409, detail="Release manifest SHA256 is invalid")
    if checksum_match is None:
        raise HTTPException(status_code=409, detail="Release checksum sidecar is invalid")
    checksum_sha = checksum_match.group(1)
    if expected_sha.lower() != checksum_sha.lower():
        raise HTTPException(status_code=409, detail="Release checksum sidecar mismatch")
    digest = hashlib.sha256()
    destination = (stage / expected_artifact).open("xb") if stage else nullcontext(None)
    with destination as output, _open_release_url(urls["artifact"], timeout=30) as response:
        while chunk := response.read(1024 * 1024):
            digest.update(chunk)
            if output:
                output.write(chunk)
    actual_sha = digest.hexdigest()
    if expected_sha.lower() != actual_sha.lower():
        raise HTTPException(status_code=409, detail="Release manifest checksum mismatch")
    if stage:
        (stage / f"image-prompt-library-{version}.manifest.json").write_bytes(manifest_raw.encode("utf8"))
        (stage / (expected_artifact + ".sha256")).write_bytes(checksum_raw.encode("utf8"))
    return {"artifact_url": urls["artifact"], "sha256": actual_sha}


def active_generation_jobs(library_path: Path) -> ActiveGenerationJobs:
    with closing(connect(library_path)) as conn:
        queued, running, paid = conn.execute(
            """SELECT COUNT(CASE WHEN status='queued' THEN 1 END),
                      COUNT(CASE WHEN status='running' THEN 1 END),
                      COUNT(CASE WHEN status='running' AND provider=? THEN 1 END)
               FROM generation_jobs WHERE status IN ('queued','running')""", (OPENAI_IMAGES_PROVIDER,),
        ).fetchone()
    return ActiveGenerationJobs(queued=queued, running=running, paid_running=paid)


def cancel_active_generation_jobs(library_path: Path) -> int:
    repo = GenerationJobRepository(library_path)
    return repo.cancel_active_jobs()


def launchd_candidate_labels() -> list[str]:
    labels = [
        os.environ.get("IMAGE_PROMPT_LIBRARY_SERVICE_LABEL", ""),
        "com.eddietyp.image-prompt-library",
        "com.edward.image-prompt-library",
    ]
    seen: set[str] = set()
    return [label for label in labels if label and not (label in seen or seen.add(label))]


def detected_launchd_service_label() -> str | None:
    if sys.platform != "darwin" or not appctl_path().exists():
        return None
    for label in launchd_candidate_labels():
        result = subprocess.run(["bash", str(appctl_path()), "service", "status", "--label", label], capture_output=True, text=True, timeout=5)
        if result.returncode == 0 and "state =" in result.stdout:
            return label
    return None


def detect_service_mode() -> str:
    if sys.platform != "darwin":
        return "not_applicable"
    if not appctl_path().exists():
        return "unknown"
    return "launchd" if detected_launchd_service_label() else "foreground"


def detect_update_capability(request: Request) -> tuple[str, str | None]:
    """Return the truthful update path for this app checkout."""
    root = app_root()
    if (root / ".git").exists() or not (root / "VERSION").is_file():
        return "source", "source_checkout_managed_outside_app"
    if not local_update_browser(request):
        return "local_only", "open_on_host"
    if not getattr(request.app.state, "update_shutdown", None) or installed_prefix(root) is None:
        return "command_only", "managed_start_required"
    return "in_app", None


@router.get("/app-update/progress")
def update_progress(request: Request, response: Response):
    """Local, non-cached readback. Never check GitHub during restart polling."""
    if not local_update_browser(request):
        raise HTTPException(403, detail={"error": "local_update_only"})
    response.headers["Cache-Control"] = "no-store"
    prefix = getattr(request.app.state, "update_prefix", None)
    preparing = getattr(request.app.state, "update_preparing", None)
    job = preparing or (read_receipt(prefix) if prefix else None)
    return {"version": resolve_app_version(app_root()), "job": job}


@router.get("/update-status", response_model=UpdateStatus)
def get_update_status(request: Request, response: Response, refresh: bool = False):
    response.headers["Cache-Control"] = "no-store"
    current = resolve_app_version(app_root())
    active = active_generation_jobs(request.app.state.library_path)
    update_capability, update_reason = detect_update_capability(request)
    service_mode = detect_service_mode()
    if update_capability == "source":
        return UpdateStatus(
            current_version=current,
            checked_at=utc_now(),
            update_capability=update_capability,
            update_reason=update_reason,
            service_mode=service_mode,
            active_generation_jobs=active,
            can_restart=update_capability == "in_app",
            requires_manual_restart=update_capability != "in_app",
        )
    try:
        latest = cached_latest_complete_release(force_refresh=refresh)
        update_available = bool(latest and version_sort_key(latest) > version_sort_key(current))
        if (update_available and update_capability == "in_app"
                and not release_manifest_is_compatible(latest, managed=True)):
            update_capability, update_reason = "command_only", "managed_release_required"
    except (ReleaseCheckError, HTTPException, URLError, OSError, ValueError, json.JSONDecodeError) as exc:
        return UpdateStatus(
            current_version=current,
            checked_at=utc_now(),
            error="Could not check for updates",
            update_capability=update_capability,
            update_reason=update_reason,
            service_mode=service_mode,
            active_generation_jobs=active,
            can_restart=update_capability == "in_app",
            requires_manual_restart=update_capability != "in_app",
        )
    return UpdateStatus(
        current_version=current,
        latest_version=latest,
        update_available=update_available,
        release_url=f"https://github.com/EddieTYP/image-prompt-library/releases/tag/{latest}" if latest else None,
        update_command=f"image-prompt-library update --version {latest}" if latest and update_capability != "local_only" else None,
        checked_at=utc_now(),
        update_capability=update_capability,
        update_reason=update_reason,
        service_mode=service_mode,
        active_generation_jobs=active,
        can_restart=update_capability == "in_app",
        requires_manual_restart=update_capability != "in_app",
    )


@router.post("/app-update/jobs", response_model=AppUpdateResult, status_code=202)
def start_app_update(payload: AppUpdateRequest, request: Request):
    update_capability, update_reason = detect_update_capability(request)
    if update_capability != "in_app":
        raise HTTPException(
            status_code=409,
            detail={
                "error": "update_unavailable",
                "update_capability": update_capability,
                "reason": update_reason,
            },
        )
    state = request.app.state
    if not UPDATE_PREPARATION.acquire(blocking=False):
        raise HTTPException(409, detail={"error": "update_in_progress"})
    job = payload.request_id or uuid.uuid4().hex
    staged = False
    try:
        if getattr(state, "update_installed", False):
            raise HTTPException(409, detail={"error": "update_in_progress"})
        current = resolve_app_version(app_root())
        if payload.target_version:
            validate_version(payload.target_version)
            # Survives a tab reload or dropped response during a slow download.
            # Only an accepted job needs to survive this serving process.
            state.update_preparing = {"id": job, "target_version": payload.target_version, "phase": "checking"}
        try:
            latest = cached_latest_complete_release(force_refresh=True)
            target = validate_version(payload.target_version or latest or "")
            if (target != latest or not is_stable_version(target)
                    or version_sort_key(target) <= version_sort_key(current)):
                raise HTTPException(409, detail={"error": "release_changed"})
            if not payload.cancel_active_generation_jobs:
                _require_idle(state.library_path)
            # Download once, while the app is available. The installer checks
            # these bytes again against the digest passed over the handoff.
            stage = release_stage(state.update_prefix, job)
            stage.mkdir(mode=0o700)
            staged = True
            verified = verify_complete_release(target, stage=stage)
        except (ReleaseCheckError, HTTPTransportError, OSError, ValueError, RecursionError) as exc:
            raise HTTPException(409, detail={"error": "release_check_failed"}) from exc

        # No network access under the paid-submission lock. Writers admitted
        # during download must finish before the last queue check.
        if not state.update_gate.freeze():
            raise HTTPException(409, detail={"error": "write_in_progress"})
        try:
            with UPDATE_LOCK:
                return _accept_update(state, payload, job, target, verified["sha256"])
        finally:
            if not getattr(state, "update_installed", False):
                state.update_gate.resume()
    finally:
        state.update_preparing = None
        UPDATE_PREPARATION.release()
        if staged and not getattr(state, "update_installed", False):
            discard_stage(state.update_prefix, job, target)


def _require_idle(library: Path) -> None:
    active = active_generation_jobs(library)
    if active.total:
        raise HTTPException(409, detail={"error": "active_generation_jobs",
                                         "running_count": active.running, "queued_count": active.queued})


def _accept_update(state, payload: AppUpdateRequest, job: str, target: str, digest: str) -> AppUpdateResult:
    prefix = state.update_prefix
    try:
        with prefix_transaction(prefix):
            if installed_prefix(app_root()) != prefix:
                raise HTTPException(409, detail={"error": "release_changed"})
            previous_version(prefix)
            claim_update(prefix, job, state.library_path)
    except FileExistsError as exc:
        raise HTTPException(409, detail={"error": "update_in_progress"}) from exc
    except (OSError, ValueError, RuntimeError) as exc:
        raise HTTPException(503, detail={"error": "update_unavailable"}) from exc
    try:
        cancelled = cancel_active_generation_jobs(state.library_path) if payload.cancel_active_generation_jobs else 0
        _require_idle(state.library_path)
        write_receipt(prefix, job, target, "accepted")
        try:
            state.update_shutdown(job, target, digest)
        except Exception:
            write_receipt(prefix, job, target, "failed")
            raise
        state.update_installed = True
    except Exception:
        release_update(prefix, job, state.library_path)
        raise
    return AppUpdateResult(
        job_id=job, status="accepted", target_version=target, cancelled_generation_jobs=cancelled,
        restart_mode="managed", requires_manual_restart=False,
        message="Update accepted. Waiting for the installed service to restart.",
    )
