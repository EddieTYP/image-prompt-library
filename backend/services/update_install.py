"""Offline part of a Settings update. Only entered after the serving app exits."""
from __future__ import annotations

import http.client
import json
import os
import re
import subprocess
import sys
import time
from contextlib import closing
from pathlib import Path

from backend.services.app_upgrade import (
    discard_stage, installed_prefix, owns_update, read_receipt, record_recovery, release_stage, release_update,
    previous_version, verified_snapshot, write_receipt,
)
from backend.services.library_archives import (
    LibraryOperationLock, library_update_lock, restore_library, standalone_import_lock,
)

WINDOWS = os.name == "nt"
TRIAL = "IMAGE_PROMPT_LIBRARY_UPDATE_TRIAL"


def _control(root: Path, arguments: list[str], env: dict[str, str]) -> None:
    # The installed controllers own the prefix lock, checksum/manifest
    # validation, runtime creation, pointer publication and failure unwind.
    if not WINDOWS:
        cmd = [sys.executable, "-m", "backend.update_runner", "control", *arguments]
        # Keep the pipe open for the lifetime of the transaction. An abrupt
        # exit is distinguishable from a requested stop after a safe switch.
        with subprocess.Popen(cmd, cwd=root, env=env, start_new_session=True, stdin=subprocess.PIPE,
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as controller:
            if controller.wait():
                raise subprocess.CalledProcessError(controller.returncode, cmd)
        return
    shell = Path(os.environ["SystemRoot"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"
    cmd = [str(shell), "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
           "-File", str(root / "scripts/appctl.ps1")]
    subprocess.run(cmd + arguments, cwd=root, env=env, check=True, stdin=subprocess.DEVNULL,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def _probe(version: str, job: str, child) -> None:
    host = os.environ["BACKEND_HOST"]
    host = {"0.0.0.0": "127.0.0.1", "::": "::1"}.get(host, host)
    port = int(os.environ["BACKEND_PORT"])
    deadline = time.monotonic() + (5 if WINDOWS else 35)
    while time.monotonic() < deadline:
        if child is not None and child.process.poll() is not None:
            raise RuntimeError("Installed service exited during startup")
        try:
            with closing(http.client.HTTPConnection(host, port, timeout=2)) as conn:
                conn.request("GET", "/api/health")
                response = conn.getresponse()
                if (response.status == 200 and response.getheader("X-IPL-Update") == job
                        and json.loads(response.read(4096)) == {"ok": True, "version": version}):
                    return
        except (OSError, http.client.HTTPException, ValueError):
            pass
        time.sleep(0.2)
    raise TimeoutError("Updated service did not identify itself")


def _start(root: Path, env: dict[str, str], launch, trial: str):
    env = env.copy()
    env[TRIAL] = trial
    env["IMAGE_PROMPT_LIBRARY_UPDATE_LIBRARY"] = env["IMAGE_PROMPT_LIBRARY_PATH"]
    if WINDOWS:
        _control(root, ["start", "--host", env["BACKEND_HOST"], "--port", env["BACKEND_PORT"], "--no-browser"], env)
        return None
    return launch(root, env)


def _active_work(library: Path) -> bool:
    import sqlite3
    with closing(sqlite3.connect((library / "db.sqlite").as_uri() + "?mode=ro", uri=True)) as db:
        return db.execute("SELECT 1 FROM generation_jobs WHERE status IN ('running','queued') LIMIT 1").fetchone() is not None


def apply(root: Path, job: str, target: str, digest: str, launch):
    prefix = installed_prefix(root)
    library = Path(os.environ["IMAGE_PROMPT_LIBRARY_PATH"]).expanduser().absolute()
    if (not prefix or not re.fullmatch(r"v[0-9]+\.[0-9]+\.[0-9]+", target)
            or not re.fullmatch(r"[0-9a-f]{64}", digest) or not owns_update(prefix, job, library)
            or read_receipt(prefix) != {"id": job, "target_version": target, "phase": "accepted"}):
        raise RuntimeError("The active installation changed during update")

    def record(phase: str) -> None:
        write_receipt(prefix, job, target, phase)

    env = os.environ.copy()
    for key in (TRIAL, "IMAGE_PROMPT_LIBRARY_VERSION", "PYTHON"):
        env.pop(key, None)
    env["IMAGE_PROMPT_LIBRARY_PREFIX"] = str(prefix)
    env["IMAGE_PROMPT_LIBRARY_PATH"] = str(library)
    env["IMAGE_PROMPT_LIBRARY_UPDATE_OWNER"] = job

    def check_selection(expected: Path, previous: str) -> None:
        if not owns_update(prefix, job, library) or installed_prefix(expected) != prefix or previous_version(prefix) != previous:
            raise RuntimeError("The installation changed during update")

    def start_verified(expected: Path, previous: str, outcome: str):
        check_selection(expected, previous)
        if not (expected / "backend/update_runner.py").is_file():
            raise RuntimeError("Release does not support managed restart")
        # A failed Windows start already stops its own child by process handle.
        # Only attempt an additional stop for a start that actually succeeded.
        child = _start(expected, env, launch, job)
        try:
            _probe(expected.name, job, child)
            check_selection(expected, previous)
            record(outcome)
            release_update(prefix, job, library)
            return child
        except BaseException:
            if child is not None:
                child.stop()
            elif WINDOWS:
                _control(expected, ["stop"], {**env, "IMAGE_PROMPT_LIBRARY_STOP_TRIAL": job})
            raise

    candidate = root.parent / target
    previous = previous_version(prefix)
    failure = "backup_failed"
    lease = library_update_lock(library)
    try:
        lease.acquire()
        record("backup")
        with LibraryOperationLock(library) as operation, standalone_import_lock(library) as imports:
            if _active_work(library):
                failure = "busy"
                raise RuntimeError("New work was submitted before shutdown")
            archive = verified_snapshot(library, prefix, operation, imports)
            record_recovery(prefix, job, root, previous, archive)
            failure = "failed"
            record("install")
            check_selection(root, previous)
            _control(root, ["update", "--version", target], {
                **env, "PYTHON": sys.executable, "IMAGE_PROMPT_LIBRARY_UPDATE_FROM": root.name,
                "IMAGE_PROMPT_LIBRARY_RELEASE_BASE_URL": release_stage(prefix, job).as_uri(),
                "IMAGE_PROMPT_LIBRARY_UPDATE_SHA256": digest,
            })
            check_selection(candidate, root.name)
            record("restart")
            # The server needs the app lease. Keep excluding standalone
            # importers and other lifecycle operations until health is proven.
            operation.release()
            try:
                return start_verified(candidate, root.name, "complete")
            except Exception:
                operation.acquire()
                check_selection(candidate, root.name)
                record("recovering")
                # Source runtime restores the original schema and preserves the
                # failed library separately. Restore both version pointers.
                restore_library(archive, library, confirm=True, _held=(lease, operation, imports))
                _control(root, ["rollback"], {
                    **env, "IMAGE_PROMPT_LIBRARY_ROLLBACK_FROM": target,
                    "IMAGE_PROMPT_LIBRARY_ROLLBACK_TO": root.name,
                    "IMAGE_PROMPT_LIBRARY_ROLLBACK_PREVIOUS": previous,
                })
                check_selection(root, previous)
                failure = "recovered"
                raise
    except Exception:
        try:
            # A restart must never bypass another worker during recovery.
            lease.acquire()
            check_selection(root, previous)
            record("restarting")
            return start_verified(root, previous, failure)
        except Exception:
            # Leave the exclusive marker in place. An unverified library
            # must not be recreated, migrated or served automatically.
            record("recovery_required")
            raise
    finally:
        lease.release()
        discard_stage(prefix, job, target)
