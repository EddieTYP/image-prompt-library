"""Local update state shared by the serving process and the installed launcher.

A receipt describes progress only. It is never a command, a file name to
restore, or authority to install a release.
"""
from __future__ import annotations

import json
import os
import re
import sqlite3
import tempfile
from contextlib import closing, contextmanager, suppress
from pathlib import Path

from backend import db
from backend.services.library_archives import (
    LibraryArchiveError, LibraryOperationLock, backup_library, check_library_reservation, library_marker,
    library_update_lock, standalone_import_lock, verify_backup,
)

PHASES = {"accepted", "backup", "install", "restart", "complete", "recovering", "restarting", "recovered", "failed",
          "backup_failed", "interrupted", "busy", "recovery_required"}
RELEASE = re.compile(r"v[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?")


def selected_root(prefix: Path, *, previous: bool = False) -> Path:
    app = prefix / "app"
    name = "previous" if previous else "current"
    if os.name == "nt":
        pointer = app / (name + "-version")
        if pointer.resolve() != pointer:
            raise ValueError("Invalid installed version pointer")
        version = pointer.read_text("utf-8-sig").strip()
        root = app / "versions" / version
    else:
        pointer = app / name
        if not pointer.is_symlink():
            raise ValueError("Missing installed version pointer")
        root = pointer.resolve(strict=True)
        version = root.name
    if (not RELEASE.fullmatch(version) or root.parent != app / "versions"
            or root.resolve(strict=True) != root or (root / "VERSION").read_text("utf8").strip() != version):
        raise ValueError("Invalid installed version")
    return root


def previous_version(prefix: Path) -> str:
    path = prefix / "app" / ("previous-version" if os.name == "nt" else "previous")
    return selected_root(prefix, previous=True).name if os.path.lexists(path) else ""


def installed_prefix(root: Path) -> Path | None:
    if root.parent.name != "versions" or root.parent.parent.name != "app":
        return None
    prefix = root.parent.parent.parent
    try:
        return prefix if selected_root(prefix) == root else None
    except (OSError, ValueError, RuntimeError):
        return None


def release_stage(prefix: Path, job: str) -> Path:
    if not re.fullmatch("[0-9a-f]{32}", job):
        raise ValueError("Invalid update ID")
    return prefix / "app" / (".update-" + job)


def discard_stage(prefix: Path, job: str, target: str) -> None:
    """Only retire the three staged assets. A busy file must never trigger rollback."""
    with suppress(OSError):
        stage = release_stage(prefix, job)
        if not RELEASE.fullmatch(target) or stage.resolve() != stage or not stage.is_dir():
            return
        name = "image-prompt-library-" + target
        (stage / (name + ".manifest.json")).unlink(missing_ok=True)
        (stage / (name + ".tar.gz.sha256")).unlink(missing_ok=True)
        (stage / (name + ".tar.gz")).unlink(missing_ok=True)
        stage.rmdir()


def _sync_directory(path: Path) -> None:
    if os.name == "posix":
        directory = os.open(path, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)


@contextmanager
def prefix_transaction(prefix: Path):
    """Take the installer's own lock briefly, without queueing behind a CLI install."""
    if os.name != "nt":
        lock = prefix / ".transaction.lock"
        lock.mkdir(mode=0o700)
        try:
            (lock / "owner").write_text(str(os.getpid()) + "\n", encoding="ascii")
            yield
        finally:
            (lock / "owner").unlink(missing_ok=True)
            lock.rmdir()
        return

    import ctypes
    import hashlib
    from ctypes import wintypes

    # appctl supplies its exact .NET invariant casing and physical path identity.
    # A direct Python launch (without appctl) cannot advertise managed updates.
    name = os.environ.get("IMAGE_PROMPT_LIBRARY_TRANSACTION_NAME")
    if not name:
        name = "ImagePromptLibrary.Transaction." + hashlib.sha256(str(prefix.resolve()).upper().encode()).hexdigest()
    if not re.fullmatch(r"ImagePromptLibrary\.Transaction\.[0-9a-f]{64}", name):
        raise ValueError("Invalid installer lock")
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateMutexW.argtypes = [wintypes.LPVOID, wintypes.BOOL, wintypes.LPCWSTR]
    kernel.CreateMutexW.restype = wintypes.HANDLE
    kernel.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    kernel.ReleaseMutex.argtypes = kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    handle = kernel.CreateMutexW(None, False, name)
    if not handle:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        result = kernel.WaitForSingleObject(handle, 0)
        if result == 258:  # WAIT_TIMEOUT
            raise FileExistsError("Installation is busy")
        if result not in (0, 128):  # WAIT_OBJECT_0 or WAIT_ABANDONED
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            yield
        finally:
            kernel.ReleaseMutex(handle)
    finally:
        kernel.CloseHandle(handle)


def _claim_marker(path: Path, job: str) -> None:
    marker = path.open("x", encoding="ascii")
    try:
        with marker:
            marker.write(job)
            marker.flush()
            os.fsync(marker.fileno())
        _sync_directory(path.parent)
    except OSError:
        path.unlink(missing_ok=True)
        raise


def _remove_marker(path: Path) -> None:
    path.unlink()
    _sync_directory(path.parent)


def _matches(path: Path, job: str) -> bool:
    return bool(job and path.resolve() == path and path.is_file() and path.stat().st_size == 32
                and path.read_text("ascii") == job)


def claim_update(prefix: Path, job: str, library: Path) -> None:
    """The library reservation survives a crash between the two restore renames."""
    if not re.fullmatch("[0-9a-f]{32}", job):
        raise ValueError("Invalid update ID")
    path = prefix / "app" / "update.active"
    with library_update_lock(library):
        _claim_marker(path, job)
        try:
            _claim_marker(library_marker(library), job)
        except BaseException:
            _remove_marker(path)
            raise


def owns_update(prefix: Path, job: str, library: Path) -> bool:
    return _matches(prefix / "app" / "update.active", job) and _matches(library_marker(library), job)


def release_update(prefix: Path, job: str, library: Path) -> None:
    if not owns_update(prefix, job, library):
        raise RuntimeError("The active update changed")
    _remove_marker(library_marker(library))
    _remove_marker(prefix / "app" / "update.active")


def write_receipt(prefix: Path, job: str, target: str, phase: str) -> None:
    if not re.fullmatch("[0-9a-f]{32}", job) or not RELEASE.fullmatch(target) or phase not in PHASES:
        raise ValueError("Invalid update receipt")
    _write_record(prefix / "app" / "update.json", {"id": job, "target_version": target, "phase": phase})


def record_recovery(prefix: Path, job: str, root: Path, previous: str, archive: Path) -> None:
    # Host-only evidence for manual recovery after an interruption. Never
    # execute paths from the journal or include them in an HTTP response.
    _write_record(prefix / "app" / "update-recovery.json", {
        "id": job, "source": root.name, "previous": previous, "backup": str(archive),
    })


def _write_record(path: Path, payload: dict[str, str]) -> None:
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf8", dir=path.parent, delete=False) as out:
        json.dump(payload, out)
        out.flush()
        os.fsync(out.fileno())
    try:
        os.replace(out.name, path)
        _sync_directory(path.parent)
    finally:
        Path(out.name).unlink(missing_ok=True)


def read_receipt(prefix: Path) -> dict[str, str] | None:
    path = prefix / "app" / "update.json"
    try:
        if path.resolve() != path or path.stat().st_size > 512:
            return None
        item = json.loads(path.read_text("utf8"))
        if (set(item) == {"id", "target_version", "phase"} and item["phase"] in PHASES
                and re.fullmatch("[0-9a-f]{32}", item["id"]) and RELEASE.fullmatch(item["target_version"])):
            return item
    except (ValueError, OSError, TypeError, KeyError, RuntimeError):
        pass
    return None


def verified_snapshot(library: Path, prefix: Path, *locks: LibraryOperationLock) -> Path:
    directory = None if os.environ.get("BACKUP_DIR") else prefix.with_name(prefix.name + ".backups")
    archive = backup_library(library, backup_dir=directory, install_prefix=prefix, _held=locks)
    verify_backup(archive, library)
    return archive


def _migration_pending(library: Path) -> bool:
    path = library / "db.sqlite"
    if not path.is_file() or not path.stat().st_size:
        return False
    with closing(sqlite3.connect(path.absolute().as_uri() + "?mode=ro", uri=True)) as conn:
        if not conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' LIMIT 1").fetchone():
            return False
        ledger = [row[0] for row in conn.execute("SELECT version FROM schema_migrations ORDER BY rowid")]
    if ledger != db.MIGRATIONS[:len(ledger)]:
        raise LibraryArchiveError("The installed app cannot open this library version. Check the pre-update backup.")
    return ledger != db.MIGRATIONS


def check_import_schema(library: Path | str) -> None:
    """Standalone imports can run alongside the app, but must never upgrade it."""
    check_library_reservation(Path(library))
    prefix = installed_prefix(Path(__file__).resolve().parents[2])
    if prefix and (os.path.lexists(prefix / "app" / "update.active") or _migration_pending(Path(library))):
        raise LibraryArchiveError("Start the updated app and let it finish upgrading the library before importing.")


def check_startup(root: Path, trial: str | None, library: Path | None = None) -> Path | None:
    """Check before resolve_library_path can create an empty replacement after a crash."""
    prefix = installed_prefix(root)
    if trial:
        receipt = read_receipt(prefix) if prefix else None
        if (not prefix or not library or not owns_update(prefix, trial, library) or not receipt or receipt["id"] != trial
                or not (receipt["phase"] == "restarting" and receipt["target_version"] != root.name
                        or receipt["phase"] == "restart" and receipt["target_version"] == root.name)):
            raise RuntimeError("Update handoff does not match the selected app")
    elif (root.parent.name == "versions" and root.parent.parent.name == "app"
          and os.path.lexists(root.parent.parent / "update.active")):
        # Setup imports the candidate against a disposable library before
        # publishing either pointer. A normal launch never inherits ownership.
        owner = os.environ.get("IMAGE_PROMPT_LIBRARY_UPDATE_OWNER", "")
        probe = os.environ.pop("IMAGE_PROMPT_LIBRARY_OFFLINE_PROBE", "")
        if probe and library == Path(probe) and _matches(root.parent.parent / "update.active", owner):
            return prefix
        raise RuntimeError("Update in progress or interrupted. Check app/update.json and app/update-recovery.json before starting.")
    return prefix


@contextmanager
def _migration_progress(prefix: Path, start_id: str | None):
    """Only a verified, pending migration can extend its launcher's readiness timeout."""
    if not start_id or not re.fullmatch("[0-9a-f]{32}", start_id):
        yield
        return
    marker = prefix / "app" / (".migrating-" + start_id)
    marker.touch(mode=0o600, exist_ok=False)
    try:
        yield
    finally:
        marker.unlink(missing_ok=True)


def initialize_library(library: Path, root: Path) -> None:
    """An old installer may switch the pointer before the new app ever runs."""
    start_id = os.environ.pop("IMAGE_PROMPT_LIBRARY_START_ID", None)
    with LibraryOperationLock(library) as lease:
        prefix = installed_prefix(root)
        if prefix and _migration_pending(library):
            with standalone_import_lock(library) as imports, _migration_progress(prefix, start_id):
                verified_snapshot(library, prefix, lease, imports)
                db.init_db(library)
            return
        db.init_db(library)
