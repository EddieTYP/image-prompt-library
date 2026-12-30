import json
import os
import ssl
import subprocess
import sys
from contextlib import closing
from http.client import IncompleteRead
from pathlib import Path
from types import SimpleNamespace
from urllib.error import HTTPError

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from backend import db
from backend.main import create_app
from backend.routers import app_updates
from backend.services import app_upgrade
from backend.services.generation_jobs import GenerationJobRepository
from backend.schemas import GenerationJobCreate


@pytest.fixture(autouse=True)
def reset_update_check_cache(monkeypatch):
    monkeypatch.setattr("backend.routers.app_updates._UPDATE_CHECK_CACHE", None)
    app_updates._manifest_capabilities.cache_clear()


def write_release_assets(root: Path, version: str = "v9.9.9"):
    root.mkdir(parents=True, exist_ok=True)
    artifact = root / f"image-prompt-library-{version}.tar.gz"
    checksum = root / f"image-prompt-library-{version}.tar.gz.sha256"
    manifest = root / f"image-prompt-library-{version}.manifest.json"
    artifact.write_bytes(b"fake release artifact")
    digest = "6266cf02ee273cac9e41c184e209377d603ef8d7242298cfa37a314f695a3e5c"
    checksum.write_text(digest + f"  {artifact.name}\n", encoding="utf-8")
    manifest.write_text(json.dumps({
        "name": "image-prompt-library", "version": version, "artifact": artifact.name, "sha256": digest,
        "capabilities": ["windows-powershell-v1", "posix-shell-v1", "managed-update-v1"],
    }), encoding="utf-8")
    return root


def enable_packaged_mode(tmp_path: Path, monkeypatch):
    prefix = tmp_path / "prefix"
    app_root = prefix / "app/versions/v1.0.0"
    app_root.mkdir(parents=True)
    (app_root / "VERSION").write_text(app_root.name, encoding="utf-8")
    if os.name == "nt":
        (prefix / "app/current-version").write_text(app_root.name, encoding="utf-8")
    else:
        (prefix / "app/current").symlink_to(app_root, target_is_directory=True)
    monkeypatch.setattr(app_updates, "app_root", lambda: app_root)
    return prefix


ORIGIN = "http://127.0.0.1:8000"


def local_client(app, *, managed=True, peer="127.0.0.1", url=ORIGIN):
    if managed:
        app.state.handoffs = []
        app.state.update_prefix = app_upgrade.installed_prefix(app_updates.app_root())
        app.state.update_shutdown = lambda *args: app.state.handoffs.append(args)
    return TestClient(app, base_url=url, client=(peer, 47801), headers={"Origin": url})


@pytest.fixture
def packaged(tmp_path, monkeypatch):
    enable_packaged_mode(tmp_path, monkeypatch)
    release = write_release_assets(tmp_path / "release", "v2.0.0")
    monkeypatch.setenv("IMAGE_PROMPT_LIBRARY_RELEASE_BASE_URL", release.as_uri())
    return create_app(library_path=tmp_path / "library")


@pytest.mark.parametrize("platform", ["win32", "darwin", "linux"])
def test_installed_launchers_offer_the_same_managed_update(packaged, monkeypatch, platform):
    from types import SimpleNamespace
    monkeypatch.setattr(app_updates, "sys", SimpleNamespace(platform=platform))
    client = local_client(packaged)
    status = client.get("/api/update-status").json()
    assert status["update_capability"] == "in_app" and status["can_restart"]
    assert not status["requires_manual_restart"]
    response = client.post("/api/app-update/jobs", json={"request_id": "a" * 32})
    assert response.status_code == 202 and response.json()["job_id"] == "a" * 32
    assert client.get("/api/app-update/progress").json()["job"]["id"] == "a" * 32


@pytest.mark.parametrize("peer,host,headers", [
    ("192.168.0.33", ORIGIN, {}),
    ("127.0.0.1", "http://192.168.0.11:8000", {}),
    ("127.0.0.1", ORIGIN, {"X-Forwarded-For": "127.0.0.1"}),
    ("127.0.0.1", ORIGIN, {"Forwarded": "host=localhost"}),
    ("127.0.0.1", ORIGIN, {"X-Forwarded-Proto": "https"}),
])
def test_remote_browser_can_browse_but_cannot_update(packaged, peer, host, headers):
    client = local_client(packaged, peer=peer, url=host)
    assert client.get("/api/config", headers=headers).status_code == 200
    status = client.get("/api/update-status", headers=headers).json()
    assert status["update_capability"] == "local_only" and not status["update_command"]
    assert client.post("/api/app-update/jobs", json={}, headers=headers).status_code == 403
    assert client.get("/api/app-update/progress", headers=headers).status_code == 403
    assert not packaged.state.handoffs


@pytest.mark.parametrize("headers", [
    {}, {"Origin": "http://localhost:8000"}, {"Origin": ORIGIN, "Sec-Fetch-Site": "cross-site"},
    {"Origin": ORIGIN, "Host": "127.0.0.1:8001"},
])
def test_browser_write_needs_direct_same_origin(packaged, headers):
    client = local_client(packaged)
    del client.headers["origin"]
    assert client.post("/api/app-update/jobs", json={}, headers=headers).status_code == 403
    assert not packaged.state.handoffs


def test_overlapping_installs_for_two_libraries_cannot_steal_receipt(packaged, tmp_path):
    first = local_client(packaged)
    second = local_client(create_app(library_path=tmp_path / "second"))
    assert first.post("/api/app-update/jobs", json={"request_id": "a" * 32}).status_code == 202
    assert second.post("/api/app-update/jobs", json={"request_id": "b" * 32}).status_code == 409
    assert first.get("/api/app-update/progress").json()["job"]["id"] == "a" * 32
    assert not second.app.state.handoffs
    assert second.app.state.update_gate.admit()
    second.app.state.update_gate.finish()


@pytest.mark.parametrize("target", ["v2.0.1", "v2.0.0-alpha", "v1.0.0", "v0.9.0"])
def test_settings_never_installs_an_unoffered_version(packaged, target):
    response = local_client(packaged).post("/api/app-update/jobs", json={"target_version": target})
    assert response.status_code == 409 and response.json()["detail"]["error"] == "release_changed"
    assert not packaged.state.handoffs


def test_release_without_managed_restart_rejected_before_shutdown(packaged, tmp_path):
    path = tmp_path / "release/image-prompt-library-v2.0.0.manifest.json"
    data = json.loads(path.read_text())
    data["capabilities"].remove("managed-update-v1")
    path.write_text(json.dumps(data))
    client = local_client(packaged)
    status = client.get("/api/update-status").json()
    assert status["update_capability"] == "command_only" and not status["can_restart"]
    response = client.post("/api/app-update/jobs", json={})
    assert response.status_code == 409 and response.json()["detail"]["error"] == "incompatible_release"
    assert not packaged.state.handoffs


def test_busy_paid_request_protects_entire_queue(packaged):
    repo = GenerationJobRepository(packaged.state.library_path)
    queued, running = [repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text=text))
                       for text in ("queued", "running")]
    repo.mark_running(running.id)
    with closing(db.connect(packaged.state.library_path)) as conn, conn:
        conn.execute("UPDATE generation_jobs SET provider='openai_images_api' WHERE id=?", (running.id,))
    client = local_client(packaged)
    assert client.get("/api/update-status").json()["active_generation_jobs"]["paid_running"] == 1
    response = client.post("/api/app-update/jobs", json={"cancel_active_generation_jobs": True})
    assert response.status_code == 409
    assert repo.get_job(queued.id).status == "queued" and repo.get_job(running.id).status == "running"
    assert not packaged.state.handoffs
    assert not (packaged.state.update_prefix / "app/update.active").exists()


def test_writer_during_release_check_does_not_block_or_slip_through(packaged, monkeypatch):
    original = app_updates.verify_complete_release

    def verifying(version, **kwargs):
        if kwargs.get("stage"):
            assert not app_updates.UPDATE_LOCK.locked()
            assert packaged.state.update_gate.admit()
        return original(version, **kwargs)

    monkeypatch.setattr(app_updates, "verify_complete_release", verifying)
    response = local_client(packaged).post("/api/app-update/jobs", json={})
    assert response.status_code == 409 and response.json()["detail"]["error"] == "write_in_progress"
    assert not packaged.state.handoffs
    packaged.state.update_gate.finish()


def test_installer_already_holds_the_prefix_before_settings_claims(packaged):
    client = local_client(packaged)
    prefix = packaged.state.update_prefix
    with app_upgrade.prefix_transaction(prefix):
        response = client.post("/api/app-update/jobs", json={"request_id": "e" * 32})
        assert response.status_code == 409 and response.json()["detail"]["error"] == "update_in_progress"
    assert not packaged.state.handoffs and not (prefix / "app/update.active").exists()
    assert client.get("/api/health").status_code == 200
    assert client.post("/api/app-update/jobs", json={}).status_code == 202


def test_preflight_is_visible_to_a_reloaded_tab_before_release_check(packaged, monkeypatch):
    client = local_client(packaged)
    check = app_updates.cached_latest_complete_release

    def slow(**kwargs):
        progress = client.get("/api/app-update/progress").json()
        assert progress["job"] == {"id": "d" * 32, "target_version": "v2.0.0", "phase": "checking"}
        return check(**kwargs)

    monkeypatch.setattr(app_updates, "cached_latest_complete_release", slow)
    response = client.post("/api/app-update/jobs", json={"request_id": "d" * 32, "target_version": "v2.0.0"})
    assert response.status_code == 202, response.text
    assert client.get("/api/app-update/progress").json()["job"]["phase"] == "accepted"


def test_invalid_rollback_pointer_keeps_the_existing_server_running(packaged):
    client = local_client(packaged)
    app = packaged.state.update_prefix / "app"
    if os.name == "nt":
        (app / "previous-version").write_text("v1.0.2", encoding="ascii")
    else:
        (app / "previous").symlink_to(app / "versions/v1.0.2", target_is_directory=True)
    response = client.post("/api/app-update/jobs", json={"request_id": "e" * 32})
    assert response.status_code == 503
    assert not packaged.state.handoffs and not (app / "update.active").exists()
    assert client.get("/api/health").status_code == 200


def test_worker_spawn_failure_leaves_server_available(packaged):
    client = local_client(packaged)
    def cannot_start(*args):
        raise OSError("no worker")
    packaged.state.update_shutdown = cannot_start
    with pytest.raises(OSError, match="no worker"):
        client.post("/api/app-update/jobs", json={})
    assert client.get("/api/app-update/progress").json()["job"]["phase"] == "failed"
    assert not (packaged.state.update_prefix / "app/update.active").exists()
    assert packaged.state.update_gate.admit()
    packaged.state.update_gate.finish()


def test_update_status_detects_complete_local_release_assets(tmp_path, monkeypatch):
    release_dir = write_release_assets(tmp_path / "release", "v9.9.9")
    monkeypatch.setenv("IMAGE_PROMPT_LIBRARY_RELEASE_BASE_URL", release_dir.as_uri())
    monkeypatch.setenv("IMAGE_PROMPT_LIBRARY_VERSION", "v9.9.8")
    enable_packaged_mode(tmp_path, monkeypatch)
    app = create_app(library_path=tmp_path / "library")
    client = local_client(app)

    payload = client.get("/api/update-status").json()

    assert payload["current_version"] == "v1.0.0" == client.get("/api/app-update/progress").json()["version"]
    assert payload["latest_version"] == "v9.9.9"
    assert payload["update_available"] is True
    assert payload["update_command"] == "image-prompt-library update --version v9.9.9"
    assert payload["active_generation_jobs"]["running"] == 0
    assert payload["active_generation_jobs"]["queued"] == 0
    assert payload["service_mode"] in {"launchd", "foreground", "unknown", "not_applicable"}


def test_update_requires_explicit_cancel_when_generation_jobs_are_active(tmp_path, monkeypatch):
    release_dir = write_release_assets(tmp_path / "release", "v9.9.9")
    monkeypatch.setenv("IMAGE_PROMPT_LIBRARY_RELEASE_BASE_URL", release_dir.as_uri())
    monkeypatch.setenv("IMAGE_PROMPT_LIBRARY_VERSION", "v9.9.8")
    enable_packaged_mode(tmp_path, monkeypatch)
    monkeypatch.setattr("backend.routers.app_updates.sys.platform", "darwin")
    library = tmp_path / "library"
    repo = GenerationJobRepository(library)
    repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="queued prompt"))
    running = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="running prompt"))
    repo.mark_running(running.id)
    app = create_app(library_path=library)
    client = local_client(app)

    response = client.post("/api/app-update/jobs", json={"target_version": "v9.9.9", "cancel_active_generation_jobs": False})

    assert response.status_code == 409
    detail = response.json()["detail"]
    assert detail["error"] == "active_generation_jobs"
    assert detail["running_count"] == 1
    assert detail["queued_count"] == 1


def test_cancel_and_update_hands_off_verified_release_once(tmp_path, monkeypatch):
    release_dir = write_release_assets(tmp_path / "release", "v9.9.9")
    monkeypatch.setenv("IMAGE_PROMPT_LIBRARY_RELEASE_BASE_URL", release_dir.as_uri())
    monkeypatch.setenv("IMAGE_PROMPT_LIBRARY_VERSION", "v9.9.8")
    enable_packaged_mode(tmp_path, monkeypatch)
    monkeypatch.setattr("backend.routers.app_updates.sys.platform", "darwin")
    library = tmp_path / "library"
    repo = GenerationJobRepository(library)
    queued = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="queued prompt"))
    running = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="running prompt"))
    repo.mark_running(running.id)
    app = create_app(library_path=library)
    client = local_client(app)

    response = client.post("/api/app-update/jobs", json={"target_version": "v9.9.9", "cancel_active_generation_jobs": True})

    assert response.status_code == 202
    payload = response.json()
    assert payload["status"] == "accepted"
    assert payload["requires_manual_restart"] is False
    assert payload["target_version"] == "v9.9.9"
    assert payload["cancelled_generation_jobs"] == 2
    assert app.state.handoffs == [(payload["job_id"], "v9.9.9", "6266cf02ee273cac9e41c184e209377d603ef8d7242298cfa37a314f695a3e5c")]
    assert client.post("/api/app-update/jobs", json={}).status_code == 409
    assert len(app.state.handoffs) == 1
    result = client.get("/api/app-update/progress")
    assert result.headers["cache-control"] == "no-store"
    assert result.json() == {"version": "v1.0.0", "job": {"id": payload["job_id"], "target_version": "v9.9.9", "phase": "accepted"}}
    assert client.post("/api/items", json={}).status_code == 409
    assert repo.get_job(queued.id).status == "cancelled"
    assert repo.get_job(running.id).status == "cancelled"


def test_detect_service_mode_checks_edward_custom_launchd_label(monkeypatch):
    checked = []

    def fake_run(command, **kwargs):
        checked.append(command)
        if command[-1] == "com.edward.image-prompt-library":
            return subprocess.CompletedProcess(command, 0, stdout="\tstate = running\n", stderr="")
        return subprocess.CompletedProcess(command, 113, stdout="", stderr="not found")

    monkeypatch.delenv("IMAGE_PROMPT_LIBRARY_SERVICE_LABEL", raising=False)
    monkeypatch.setattr("backend.routers.app_updates.sys.platform", "darwin")
    monkeypatch.setattr("backend.routers.app_updates.subprocess.run", fake_run)

    from backend.routers.app_updates import detect_service_mode

    assert detect_service_mode() == "launchd"
    assert any(command[-1] == "com.edward.image-prompt-library" for command in checked)


def test_local_release_root_is_authoritative_and_auto_discovery_is_stable(tmp_path, monkeypatch):
    release_dir = write_release_assets(tmp_path / "release", "v2.0.0")
    write_release_assets(release_dir, "v9.9.9-beta")
    monkeypatch.setenv("IMAGE_PROMPT_LIBRARY_RELEASE_BASE_URL", release_dir.as_uri())
    monkeypatch.setattr("backend.routers.app_updates.github_release_versions", lambda: (_ for _ in ()).throw(AssertionError("github fallback")))

    from backend.routers.app_updates import latest_complete_release, version_sort_key

    assert latest_complete_release() == "v2.0.0"
    assert sorted(["v1.0.0-beta.2", "v1.0.0", "v1.0.0-beta.10"], key=version_sort_key, reverse=True) == ["v1.0.0", "v1.0.0-beta.10", "v1.0.0-beta.2"]

    beta_only = write_release_assets(tmp_path / "beta-only", "v3.0.0-beta")
    monkeypatch.setenv("IMAGE_PROMPT_LIBRARY_RELEASE_BASE_URL", beta_only.as_uri())
    assert latest_complete_release() is None


def test_latest_web_redirect_avoids_rate_limited_api(monkeypatch):
    monkeypatch.delenv("IMAGE_PROMPT_LIBRARY_RELEASE_BASE_URL", raising=False)
    monkeypatch.setattr("backend.routers.app_updates.sys.platform", "darwin")
    monkeypatch.setattr(
        "backend.routers.app_updates.resolve_url",
        lambda *_args, **_kwargs: "https://github.com/EddieTYP/image-prompt-library/releases/tag/v2.0.0",
    )
    monkeypatch.setattr(
        "backend.routers.app_updates.open_url_text",
        lambda *_args, **_kwargs: json.dumps({
            "name": "image-prompt-library",
            "version": "v2.0.0",
            "artifact": "image-prompt-library-v2.0.0.tar.gz",
            "capabilities": ["posix-shell-v1"],
        }),
    )
    monkeypatch.setattr(
        "backend.routers.app_updates.github_release_versions",
        lambda: (_ for _ in ()).throw(AssertionError("rate-limited API fallback")),
    )

    from backend.routers.app_updates import latest_complete_release

    assert latest_complete_release() == "v2.0.0"


@pytest.mark.parametrize("platform,override", [
    ("win32", None),
    ("win32", "SSL_CERT_FILE"),
    ("win32", "SSL_CERT_DIR"),
    ("win32", "IMAGE_PROMPT_LIBRARY_RELEASE_BASE_URL"),
    ("darwin", None),
    ("linux", None),
])
def test_only_official_windows_downloads_use_native_trust(monkeypatch, platform, override):
    for key in ("SSL_CERT_FILE", "SSL_CERT_DIR", "IMAGE_PROMPT_LIBRARY_RELEASE_BASE_URL"):
        monkeypatch.delenv(key, raising=False)
    if override:
        monkeypatch.setenv(override, "https://mirror.example.invalid" if override.startswith("IMAGE") else "test-ca")
    monkeypatch.setattr(sys, "platform", platform)
    monkeypatch.setitem(sys.modules, "truststore", SimpleNamespace(SSLContext=ssl.SSLContext))
    calls = []

    def reject(request, **options):
        calls.append(options)
        raise ssl.SSLCertVerificationError()

    monkeypatch.setattr(app_updates, "urlopen", reject)
    with pytest.raises(ssl.SSLCertVerificationError):
        app_updates._open_release_url(app_updates.LATEST_RELEASE_URL, timeout=5)
    assert len(calls) == 1  # Never retry a failed verification with weaker settings.
    options = calls[0]
    assert options["timeout"] == 5
    if platform == "win32" and not override:
        assert options["context"].check_hostname
        assert options["context"].verify_mode == ssl.CERT_REQUIRED
    else:
        assert "context" not in options


def test_manual_refresh_retries_the_same_manifest_after_timeout(monkeypatch):
    monkeypatch.delenv("IMAGE_PROMPT_LIBRARY_RELEASE_BASE_URL", raising=False)
    monkeypatch.setattr(app_updates, "resolve_url", lambda *_args, **_kw:
                        "https://github.com/EddieTYP/image-prompt-library/releases/tag/v2.0.0")
    monkeypatch.setattr(app_updates, "github_release_versions", lambda: [])
    calls = []

    def manifest(url, **kwargs):
        calls.append(url)
        if len(calls) == 1:
            raise TimeoutError()
        return json.dumps({
            "name": "image-prompt-library", "version": "v2.0.0",
            "artifact": "image-prompt-library-v2.0.0.tar.gz",
            "capabilities": ["windows-powershell-v1", "posix-shell-v1", "managed-update-v1"],
        })

    monkeypatch.setattr(app_updates, "open_url_text", manifest)
    with pytest.raises(app_updates.ReleaseCheckError):
        app_updates.cached_latest_complete_release()
    assert app_updates.cached_latest_complete_release(force_refresh=True) == "v2.0.0"
    assert app_updates.release_manifest_is_compatible("v2.0.0", managed=True)
    assert len(calls) == 2 and calls[0] == calls[1]


@pytest.mark.parametrize("failure", ["tls", "timeout", "truncated", "malformed", "wrong-version"])
def test_unknown_manifest_shows_a_retryable_error(tmp_path, monkeypatch, failure):
    from ssl import SSLCertVerificationError
    from urllib.error import URLError

    enable_packaged_mode(tmp_path, monkeypatch)
    monkeypatch.delenv("IMAGE_PROMPT_LIBRARY_RELEASE_BASE_URL", raising=False)
    monkeypatch.setattr(app_updates, "resolve_url", lambda *_a, **_k:
                        "https://github.com/EddieTYP/image-prompt-library/releases/tag/v2.0.0")
    monkeypatch.setattr(app_updates, "github_release_versions", lambda **kwargs: pytest.fail("unverified fallback"))
    valid = {
        "name": "image-prompt-library", "version": "v2.0.0",
        "artifact": "image-prompt-library-v2.0.0.tar.gz",
        "capabilities": ["windows-powershell-v1", "posix-shell-v1", "managed-update-v1"],
    }
    calls = []

    def fetch(url, **kwargs):
        calls.append(url)
        if len(calls) > 1:
            return json.dumps(valid)
        if failure == "tls":
            raise URLError(SSLCertVerificationError("unknown issuer"))
        if failure == "timeout":
            raise TimeoutError()
        if failure == "truncated":
            raise IncompleteRead(b"{")
        if failure == "malformed":
            return "{"
        return json.dumps({**valid, "version": "v1.0.0"})

    monkeypatch.setattr(app_updates, "open_url_text", fetch)
    with local_client(create_app(library_path=tmp_path / "library")) as client:
        for _ in range(2):
            status = client.get("/api/update-status")
            assert status.status_code == 200
            body = status.json()
            assert body["error"] == "Could not check for updates"
            assert not body["update_available"] and body["latest_version"] is None
        assert len(calls) == 1
        retry = client.get("/api/update-status?refresh=true").json()
        assert retry["error"] is None and retry["update_available"]
        assert retry["latest_version"] == "v2.0.0" and retry["update_capability"] == "in_app"
        assert len(calls) == 2 and calls[0] == calls[1]


def test_cached_release_with_unavailable_managed_manifest_returns_an_error(tmp_path, monkeypatch):
    enable_packaged_mode(tmp_path, monkeypatch)
    monkeypatch.setattr(app_updates, "cached_latest_complete_release", lambda **kwargs: "v2.0.0")
    monkeypatch.setattr(app_updates, "release_manifest_is_compatible",
                        lambda *args, **kwargs: (_ for _ in ()).throw(app_updates.ReleaseCheckError()))
    with local_client(create_app(library_path=tmp_path / "library")) as client:
        answer = client.get("/api/update-status")
        assert answer.status_code == 200
        assert answer.json()["error"] == "Could not check for updates"


@pytest.mark.parametrize("failed_tag", ["v2.0.0", "v1.0.0"])
def test_api_fallback_does_not_confuse_failed_manifest_with_incompatibility(monkeypatch, failed_tag):
    monkeypatch.delenv("IMAGE_PROMPT_LIBRARY_RELEASE_BASE_URL", raising=False)
    monkeypatch.setattr(app_updates, "resolve_url", lambda *_a, **_k: "")
    checked = []
    releases = [
        {
            "tag_name": tag,
            "assets": [{"name": f"image-prompt-library-{tag}.{ext}"}
                       for ext in ("tar.gz", "tar.gz.sha256", "manifest.json")],
        }
        for tag in ("v1.0.0", "v2.0.0")
    ]

    def fetch(url, **kwargs):
        if "api.github.com" in url:
            return json.dumps(releases)
        tag = url.split("/")[-2]
        checked.append(tag)
        if tag == failed_tag:
            raise TimeoutError()
        return json.dumps({
            "name": "image-prompt-library", "version": tag,
            "artifact": f"image-prompt-library-{tag}.tar.gz",
            "capabilities": ["posix-shell-v1", "windows-powershell-v1"],
        })

    monkeypatch.setattr(app_updates, "open_url_text", fetch)
    if failed_tag == "v2.0.0":
        with pytest.raises(app_updates.ReleaseCheckError):
            app_updates.latest_complete_release()
    else:
        assert app_updates.latest_complete_release() == "v2.0.0"
    assert checked == ["v2.0.0"]


@pytest.mark.parametrize("at", ["discovery", "checksum", "archive"])
def test_manifest_failure_before_install_preserves_generation_jobs(tmp_path, monkeypatch, at):
    monkeypatch.delenv("IMAGE_PROMPT_LIBRARY_RELEASE_BASE_URL", raising=False)
    enable_packaged_mode(tmp_path, monkeypatch)
    monkeypatch.setattr(app_updates, "resolve_url", lambda *_a, **_k:
                        "https://github.com/EddieTYP/image-prompt-library/releases/tag/v2.0.0")

    def unavailable(url, **kwargs):
        if at == "discovery":
            raise TimeoutError()
        if url.endswith(".sha256"):
            if at == "checksum":
                raise IncompleteRead(b"0")
            return "0" * 64
        return json.dumps({
            "name": "image-prompt-library", "version": "v2.0.0",
            "artifact": "image-prompt-library-v2.0.0.tar.gz", "sha256": "0" * 64,
            "capabilities": ["posix-shell-v1", "windows-powershell-v1", "managed-update-v1"],
        })

    def interrupted(*args, **kwargs):
        assert at == "archive"
        raise IncompleteRead(b"")

    monkeypatch.setattr(app_updates, "open_url_text", unavailable)
    monkeypatch.setattr(app_updates, "urlopen", interrupted)
    app = create_app(library_path=tmp_path / "library")
    with local_client(app) as client:
        repo = GenerationJobRepository(app.state.library_path)
        queued = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="queued"))
        running = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="running"))
        repo.mark_running(running.id)
        result = client.post("/api/app-update/jobs", json={
            "target_version": "v2.0.0", "cancel_active_generation_jobs": True,
        })
        assert result.status_code == 409
        assert result.json()["detail"]["error"] == "release_check_failed"
        assert repo.get_job(queued.id).status == "queued"
        assert repo.get_job(running.id).status == "running"
        assert not app.state.handoffs
        assert client.get("/api/app-update/progress").json()["job"] is None


def _github_assets(tag):
    return [{"name": f"image-prompt-library-{tag}.{ext}"}
            for ext in ("tar.gz", "tar.gz.sha256", "manifest.json")]


@pytest.mark.parametrize("inventory", ["absent", "unknown", "listed", "malformed"])
def test_latest_404_requires_confirmation_from_release_inventory(monkeypatch, inventory):
    latest = "v2.0.0"
    older = "v1.0.0"
    monkeypatch.delenv("IMAGE_PROMPT_LIBRARY_RELEASE_BASE_URL", raising=False)
    monkeypatch.setattr(app_updates, "resolve_url", lambda *a, **kw:
                        "https://github.com/EddieTYP/image-prompt-library/releases/tag/" + latest)
    releases = [{"tag_name": older, "assets": _github_assets(older)}]
    if inventory != "unknown":
        assets = {"absent": [], "listed": _github_assets(latest), "malformed": [None]}
        releases.append({"tag_name": latest, "assets": assets[inventory]})

    def fetch(url, **kwargs):
        if "api.github.com" in url:
            return json.dumps(releases)
        if latest in url:
            raise HTTPError(url, 404, "missing", {}, None)
        return json.dumps({"name": "image-prompt-library", "version": older,
                           "artifact": f"image-prompt-library-{older}.tar.gz",
                           "capabilities": ["posix-shell-v1", "windows-powershell-v1"]})

    monkeypatch.setattr(app_updates, "open_url_text", fetch)
    if inventory == "absent":
        assert app_updates.latest_complete_release() == older
    else:
        with pytest.raises(app_updates.ReleaseCheckError):
            app_updates.latest_complete_release()


@pytest.mark.parametrize("response", [200, 404, 503, "invalid", "timeout"])
def test_partial_mirror_checks_its_own_manifests(monkeypatch, response):
    mirror = "https://mirror.example.invalid/releases"
    monkeypatch.setenv("IMAGE_PROMPT_LIBRARY_RELEASE_BASE_URL", mirror)
    tags = ["v3.0.0", "v2.0.0", "v1.0.0"]
    monkeypatch.setattr(app_updates, "github_latest_release_version", lambda: tags[0])
    seen = []

    def fetch(url, **kwargs):
        if "api.github.com" in url:
            return json.dumps([{"tag_name": tag, "assets": _github_assets(tag)} for tag in tags])
        assert url.startswith(mirror + "/")
        version = url.split("/")[-2]
        seen.append(version)
        if version == tags[0] or (version == tags[1] and response in (200, 404)):
            raise HTTPError(url, 404, "not mirrored", {}, None)
        if response == "timeout":
            raise TimeoutError()
        if response == "invalid":
            return "{}"
        if response != 200:
            raise HTTPError(url, response, "unavailable", {}, None)
        return json.dumps({"name": "image-prompt-library", "version": version,
                           "artifact": f"image-prompt-library-{version}.tar.gz",
                           "capabilities": ["posix-shell-v1", "windows-powershell-v1"]})

    monkeypatch.setattr(app_updates, "open_url_text", fetch)
    if response == 200:
        assert app_updates.latest_complete_release() == tags[-1]
    else:
        with pytest.raises(app_updates.ReleaseCheckError):
            app_updates.latest_complete_release()
    assert seen == (tags if response in (200, 404) else tags[:2])


def test_old_inventory_does_not_break_newer_verified_update(monkeypatch):
    monkeypatch.delenv("IMAGE_PROMPT_LIBRARY_RELEASE_BASE_URL", raising=False)
    releases = [{"tag_name": "v1.0.0", "assets": None},
                {"tag_name": "v2.0.0", "assets": _github_assets("v2.0.0")}]
    manifest = {"name": "image-prompt-library", "version": "v2.0.0",
                "artifact": "image-prompt-library-v2.0.0.tar.gz",
                "capabilities": ["posix-shell-v1", "windows-powershell-v1"]}
    monkeypatch.setattr(app_updates, "open_url_text",
                        lambda url, **kw: json.dumps(releases if "api.github.com" in url else manifest))
    assert app_updates.github_release_versions(limit=1) == ["v2.0.0"]
    assert not app_updates.release_manifest_is_compatible("v2.0.0", managed=True)


def test_pre_capability_release_is_incompatible_but_malformed_metadata_is_an_error(monkeypatch):
    tag = "v0.7.10"
    manifest = {"schema_version": 1, "name": "image-prompt-library", "version": tag,
                "artifact": f"image-prompt-library-{tag}.tar.gz"}
    monkeypatch.delenv("IMAGE_PROMPT_LIBRARY_RELEASE_BASE_URL", raising=False)
    monkeypatch.setattr(app_updates, "open_url_text", lambda url, **kw: json.dumps(
        [{"tag_name": tag, "assets": _github_assets(tag)}] if "api.github.com" in url else manifest))
    assert app_updates.github_release_versions() == []
    for bad in ({"schema_version": 2}, {"capabilities": None}, {"capabilities": [1]}):
        app_updates._manifest_capabilities.cache_clear()
        manifest.update(bad)
        with pytest.raises(app_updates.ReleaseCheckError):
            app_updates.github_release_versions()


def test_incompatible_latest_falls_back_to_older_compatible_release(monkeypatch):
    monkeypatch.delenv("IMAGE_PROMPT_LIBRARY_RELEASE_BASE_URL", raising=False)
    monkeypatch.setattr("backend.routers.app_updates.sys.platform", "darwin")
    monkeypatch.setattr(
        "backend.routers.app_updates.resolve_url",
        lambda *_args, **_kwargs: "https://github.com/EddieTYP/image-prompt-library/releases/tag/v3.0.0",
    )
    releases = []
    for version in ("v3.0.0", "v2.0.0"):
        releases.append({
            "tag_name": version,
            "draft": False,
            "prerelease": False,
            "assets": [{"name": name} for name in (
                f"image-prompt-library-{version}.tar.gz",
                f"image-prompt-library-{version}.tar.gz.sha256",
                f"image-prompt-library-{version}.manifest.json",
            )],
        })

    def fake_open(url, **_kwargs):
        if "api.github.com" in url:
            return json.dumps(releases)
        version = "v3.0.0" if "/v3.0.0/" in url else "v2.0.0"
        capability = "windows-powershell-v1" if version == "v3.0.0" else "posix-shell-v1"
        return json.dumps({
            "name": "image-prompt-library",
            "version": version,
            "artifact": f"image-prompt-library-{version}.tar.gz",
            "capabilities": [capability],
        })

    monkeypatch.setattr("backend.routers.app_updates.open_url_text", fake_open)

    from backend.routers.app_updates import latest_complete_release

    assert latest_complete_release() == "v2.0.0"


def test_update_check_cache_reuses_success_and_failure(monkeypatch):
    calls = []
    clock = [100.0]
    monkeypatch.setattr("backend.routers.app_updates.release_base_url", lambda: "https://releases.example.test")
    monkeypatch.setattr("backend.routers.app_updates.time.monotonic", lambda: clock[0])
    monkeypatch.setattr("backend.routers.app_updates.latest_complete_release", lambda: calls.append("success") or "v2.0.0")

    from backend.routers import app_updates

    assert app_updates.UPDATE_CHECK_SUCCESS_TTL_SECONDS == 24 * 60 * 60
    assert app_updates.UPDATE_CHECK_FAILURE_TTL_SECONDS == 15 * 60
    assert app_updates.cached_latest_complete_release() == "v2.0.0"
    assert app_updates.cached_latest_complete_release() == "v2.0.0"
    assert calls == ["success"]
    clock[0] += app_updates.UPDATE_CHECK_SUCCESS_TTL_SECONDS
    assert app_updates.cached_latest_complete_release() == "v2.0.0"
    assert calls == ["success", "success"]

    app_updates._UPDATE_CHECK_CACHE = None
    monkeypatch.setattr(
        "backend.routers.app_updates.latest_complete_release",
        lambda: calls.append("failure") or (_ for _ in ()).throw(app_updates.ReleaseCheckError("rate limited")),
    )
    with pytest.raises(app_updates.ReleaseCheckError):
        app_updates.cached_latest_complete_release()
    with pytest.raises(app_updates.ReleaseCheckError):
        app_updates.cached_latest_complete_release()
    assert calls == ["success", "success", "failure"]
    clock[0] += app_updates.UPDATE_CHECK_FAILURE_TTL_SECONDS
    with pytest.raises(app_updates.ReleaseCheckError):
        app_updates.cached_latest_complete_release()
    assert calls == ["success", "success", "failure", "failure"]


def test_manual_update_check_bypasses_cached_result(monkeypatch):
    calls = []
    monkeypatch.setattr("backend.routers.app_updates.release_base_url", lambda: "https://releases.example.test")
    monkeypatch.setattr(
        "backend.routers.app_updates.latest_complete_release",
        lambda: calls.append("check") or "v2.0.0",
    )

    from backend.routers import app_updates

    assert app_updates.cached_latest_complete_release() == "v2.0.0"
    assert app_updates.cached_latest_complete_release() == "v2.0.0"
    assert app_updates.cached_latest_complete_release(force_refresh=True) == "v2.0.0"
    assert calls == ["check", "check"]


def test_update_status_refresh_query_bypasses_cache(tmp_path, monkeypatch):
    enable_packaged_mode(tmp_path, monkeypatch)
    refresh_values = []
    monkeypatch.setattr(
        "backend.routers.app_updates.cached_latest_complete_release",
        lambda *, force_refresh=False: refresh_values.append(force_refresh) or None,
    )
    client = TestClient(create_app(library_path=tmp_path / "library"))

    assert client.get("/api/update-status").status_code == 200
    assert client.get("/api/update-status?refresh=true").status_code == 200
    assert refresh_values == [False, True]


@pytest.mark.parametrize(
    "version",
    ["1.2.3", "v1.02.3", "v1.2.3-01", "v1.2.3-a..b", "v1.2.3+foo", "v1.2.3+foo..bar"],
)
def test_update_version_rejects_non_semver_forms(version):
    from backend.routers.app_updates import validate_version

    with pytest.raises(HTTPException) as error:
        validate_version(version)
    assert error.value.status_code == 400


def test_github_discovery_filters_before_limit_and_skips_prerelease(monkeypatch):
    from backend.routers.app_updates import github_release_versions

    releases = [{"tag_name": f"v1.0.{index}-beta", "prerelease": True, "assets": []} for index in range(12)]
    releases.append({
        "tag_name": "v2.0.0",
        "draft": False,
        "prerelease": False,
        "assets": [{"name": name} for name in (
            "image-prompt-library-v2.0.0.tar.gz",
            "image-prompt-library-v2.0.0.tar.gz.sha256",
            "image-prompt-library-v2.0.0.manifest.json",
        )],
    })
    monkeypatch.setattr("backend.routers.app_updates.sys.platform", "darwin")

    def fake_open(url, **_kwargs):
        if "api.github.com" in url:
            return json.dumps(releases)
        return json.dumps({
            "name": "image-prompt-library",
            "version": "v2.0.0",
            "artifact": "image-prompt-library-v2.0.0.tar.gz",
            "capabilities": ["posix-shell-v1"],
        })

    monkeypatch.setattr("backend.routers.app_updates.open_url_text", fake_open)

    assert github_release_versions(limit=1) == ["v2.0.0"]


def test_malformed_github_release_data_is_a_surfaced_check_error(tmp_path, monkeypatch):
    monkeypatch.setattr("backend.routers.app_updates.open_url_text", lambda *_args, **_kwargs: json.dumps([{"tag_name": "v2.0.0", "assets": None}]))
    monkeypatch.setattr(
        "backend.routers.app_updates.resolve_url",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(OSError("unavailable")),
    )
    monkeypatch.setattr("backend.routers.app_updates.sys.platform", "darwin")
    enable_packaged_mode(tmp_path, monkeypatch)

    payload = TestClient(create_app(library_path=tmp_path / "library")).get("/api/update-status").json()

    assert payload["error"] == "Could not check for updates"
    assert payload["update_available"] is False
    assert payload["latest_version"] is None


def test_source_checkout_skips_release_lookup_and_rejects_update_before_mutation(tmp_path, monkeypatch):
    source_root = tmp_path / "source"
    source_root.mkdir()
    monkeypatch.setattr("backend.routers.app_updates.app_root", lambda: source_root)
    monkeypatch.setattr("backend.routers.app_updates.open_url_text", lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("network")))
    library = tmp_path / "library"
    repo = GenerationJobRepository(library)
    job = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="queued"))
    app = create_app(library_path=library)
    client = local_client(app)

    status = client.get("/api/update-status").json()
    response = client.post("/api/app-update/jobs", json={"target_version": "v2.0.0", "cancel_active_generation_jobs": True})

    assert status["update_capability"] == "source"
    assert status["error"] is None
    assert status["latest_version"] is None
    assert response.status_code == 409
    assert response.json()["detail"]["error"] == "update_unavailable"
    assert repo.get_job(job.id).status == "queued"


def test_windows_without_managed_launcher_is_command_only(tmp_path, monkeypatch):
    release_dir = write_release_assets(tmp_path / "release", "v2.0.0")
    monkeypatch.setenv("IMAGE_PROMPT_LIBRARY_RELEASE_BASE_URL", release_dir.as_uri())
    monkeypatch.setattr("backend.routers.app_updates.sys.platform", "win32")
    enable_packaged_mode(tmp_path, monkeypatch)
    library = tmp_path / "library"
    repo = GenerationJobRepository(library)
    job = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="queued"))
    client = local_client(create_app(library_path=library), managed=False)

    status = client.get("/api/update-status").json()
    response = client.post("/api/app-update/jobs", json={"target_version": "v2.0.0", "cancel_active_generation_jobs": True})

    assert status["update_capability"] == "command_only"
    assert status["update_command"] == "image-prompt-library update --version v2.0.0"
    assert response.status_code == 409
    assert repo.get_job(job.id).status == "queued"


@pytest.mark.parametrize("corruption", ["identity", "sidecar", "artifact"])
def test_release_identity_and_three_way_sha_rejection_happens_before_cancellation(tmp_path, monkeypatch, corruption):
    release_dir = write_release_assets(tmp_path / "release", "v2.0.0")
    manifest = release_dir / "image-prompt-library-v2.0.0.manifest.json"
    if corruption == "identity":
        payload = json.loads(manifest.read_text(encoding="utf-8"))
        payload["name"] = "wrong"
        manifest.write_text(json.dumps(payload), encoding="utf-8")
    elif corruption == "sidecar":
        (release_dir / "image-prompt-library-v2.0.0.tar.gz.sha256").write_text("0" * 64 + "  image-prompt-library-v2.0.0.tar.gz\n", encoding="utf-8")
    else:
        (release_dir / "image-prompt-library-v2.0.0.tar.gz").write_bytes(b"tampered artifact")
    monkeypatch.setenv("IMAGE_PROMPT_LIBRARY_RELEASE_BASE_URL", release_dir.as_uri())
    enable_packaged_mode(tmp_path, monkeypatch)
    library = tmp_path / "library"
    repo = GenerationJobRepository(library)
    job = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="queued"))
    client = local_client(create_app(library_path=library))

    response = client.post("/api/app-update/jobs", json={"target_version": "v2.0.0", "cancel_active_generation_jobs": True})

    assert response.status_code == 409
    assert repo.get_job(job.id).status == "queued"


def test_final_active_job_recheck_blocks_installer_race(tmp_path, monkeypatch):
    release_dir = write_release_assets(tmp_path / "release", "v2.0.0")
    monkeypatch.setenv("IMAGE_PROMPT_LIBRARY_RELEASE_BASE_URL", release_dir.as_uri())
    monkeypatch.setattr("backend.routers.app_updates.sys.platform", "darwin")
    enable_packaged_mode(tmp_path, monkeypatch)
    library = tmp_path / "library"
    app = create_app(library_path=library)
    states = [
        {"running": 0, "queued": 0},
        {"running": 0, "queued": 1},
    ]
    from backend.routers.app_updates import ActiveGenerationJobs

    monkeypatch.setattr("backend.routers.app_updates.active_generation_jobs", lambda _path: ActiveGenerationJobs(**states.pop(0)))

    response = local_client(app).post("/api/app-update/jobs", json={"target_version": "v2.0.0", "cancel_active_generation_jobs": False})

    assert response.status_code == 409
    assert response.json()["detail"]["error"] == "active_generation_jobs"


def test_frontend_static_update_wizard_contract():
    root = Path(__file__).resolve().parents[1]
    client = (root / "frontend" / "src" / "api" / "client.ts").read_text(encoding="utf-8")
    config = (root / "frontend" / "src" / "components" / "ConfigPanel.tsx").read_text(encoding="utf-8")
    topbar = (root / "frontend" / "src" / "components" / "TopBar.tsx").read_text(encoding="utf-8")
    app = (root / "frontend" / "src" / "App.tsx").read_text(encoding="utf-8")
    i18n = (root / "frontend" / "src" / "utils" / "i18n.ts").read_text(encoding="utf-8")

    assert "updateStatus:" in client
    assert "updateStatus: (refresh = false)" in client
    assert "/api/update-status?refresh=true" in client
    assert "startAppUpdate:" in client
    section = (root / "frontend/src/components/AppUpdateSection.tsx").read_text(encoding="utf-8")
    assert "<AppUpdateSection" in config
    assert "t('appUpdate')" in section and "t('cancelJobsAndUpdate')" in section
    assert "t('updateWait')" in section and "t('updateLater')" in section
    assert "t('updateStatusFailed')" in section and "t('checkForUpdates')" in section
    assert "refresh(true)" in section and "t('updateSourceManaged')" in section
    assert "'updateCommandHelp'" in section and "t('updateOnHost')" in section
    assert "'managed_release_required' ? 'updateCommandOnly'" in section
    assert section.index("rememberUpdate(job)") < section.index("await api.startAppUpdate(")
    assert "api.updateProgress" in section and "api.updateHealth" in section
    assert "hasUnsavedChanges()" in section and "hasUnsavedChanges()" in app
    assert "t('updateAvailable')" in app
    assert "handleUpdateInstalled" in app
    assert "updateBadgeLabel" in topbar
    assert "appUpdate: 'App update'" in i18n
    assert "checkForUpdates: 'Check for updates'" in i18n
    assert "cancelJobsAndUpdate: 'Cancel jobs and update'" in i18n
    assert "updateAvailable: 'Update available'" in i18n
