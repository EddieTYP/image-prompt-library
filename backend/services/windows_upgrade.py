"""First Windows restart under the installer's existing prefix transaction."""
from __future__ import annotations

import os
import sqlite3
import subprocess
import sys
import uuid
from contextlib import closing
from pathlib import Path

from backend import db
from backend.services.app_upgrade import (
    claim_update, installed_prefix, owns_update, read_receipt, record_recovery,
    release_update, selected_root, verified_snapshot, write_receipt,
)
from backend.services.library_archives import LibraryOperationLock, library_update_lock, standalone_import_lock
from backend.services.update_install import TRIAL, _active_work, _control, _probe

# Only this exit code permits the installer to switch back and restart the
# previous version. A crash, an unrecognized result or a lost lock must not.
SOURCE_READY = 17
TRIAL_EXITED = 18
RECEIPTS = "013_item_write_receipts.sql"


def _schema(conn: sqlite3.Connection) -> set[tuple]:
    return set(conn.execute("SELECT type, name, tbl_name, sql FROM sqlite_master"))


def _ledger(conn: sqlite3.Connection) -> list[str]:
    return [row[0] for row in conn.execute("SELECT version FROM schema_migrations ORDER BY rowid")]


def check_source_schema(source: Path, library: Path) -> list[str]:
    expected = sorted(p.name for p in (source / "backend/migrations").glob("*.sql"))
    if not expected or expected != db.MIGRATIONS[:len(expected)]:
        raise RuntimeError("Cannot verify the previous app's database version")
    with closing(sqlite3.connect((library / "db.sqlite").as_uri() + "?mode=ro", uri=True)) as conn:
        ledger = _ledger(conn)
    if ledger != expected:
        raise RuntimeError("The library does not match the previous app's database version")
    return ledger


def _recover_schema(path: Path, original: os.stat_result, ledger: list[str], schema: set[tuple]) -> None:
    """Reverse only our empty, additive migration. Never overwrite a legacy import."""
    with closing(sqlite3.connect(path.as_uri() + "?mode=rw", uri=True)) as conn, conn:
        conn.execute("PRAGMA foreign_keys = ON")
        conn.execute("BEGIN IMMEDIATE")
        if path.resolve() != path or not os.path.samestat(path.stat(), original):
            raise RuntimeError("The active database changed during the update")
        current = _ledger(conn)
        if current != ledger:
            if current != db.MIGRATIONS or current != [*ledger, RECEIPTS]:
                raise RuntimeError("Cannot reverse an unknown migration")
            with closing(sqlite3.connect(":memory:")) as expected:
                expected.executescript((Path(db.__file__).parent / "migrations" / RECEIPTS).read_text("utf8"))
                if _schema(conn) != schema | _schema(expected):
                    raise RuntimeError("The database structure changed during the trial")
            if conn.execute("SELECT 1 FROM item_write_receipts LIMIT 1").fetchone():
                raise RuntimeError("The upgraded library has new write receipts")
            conn.execute("DROP TABLE item_write_receipts")
            conn.execute("DELETE FROM schema_migrations WHERE version=?", (RECEIPTS,))
        if (_ledger(conn) != ledger or _schema(conn) != schema
                or conn.execute("PRAGMA integrity_check").fetchall() != [("ok",)]
                or conn.execute("PRAGMA foreign_key_check").fetchone()):
            raise RuntimeError("The source database could not be verified")


def restart(root: Path, library: Path) -> int:
    """Start a gated trial. Never instruct the installer to roll back just the code."""
    prefix = installed_prefix(root)
    if not prefix or os.path.lexists(prefix / "run/server.json"):
        raise RuntimeError("The installation is not stopped at the selected version")
    source = selected_root(prefix, previous=True)
    job = uuid.uuid4().hex

    def require_owner(phase: str) -> None:
        if (installed_prefix(root) != prefix or selected_root(prefix, previous=True) != source
                or not owns_update(prefix, job, library)
                or read_receipt(prefix) != {"id": job, "phase": phase, "target_version": root.name}):
            raise RuntimeError("Windows update ownership or selection changed")

    def record(phase: str) -> None:
        write_receipt(prefix, job, root.name, phase)

    env = os.environ.copy()
    env.pop("IMAGE_PROMPT_LIBRARY_VERSION", None)
    previous = env.pop("IMAGE_PROMPT_LIBRARY_INSTALL_PREVIOUS", "")
    env.update({
        "IMAGE_PROMPT_LIBRARY_PREFIX": str(prefix), "IMAGE_PROMPT_LIBRARY_PATH": str(library),
        "IMAGE_PROMPT_LIBRARY_UPDATE_LIBRARY": str(library), "IMAGE_PROMPT_LIBRARY_UPDATE_OWNER": job,
    })
    args = ["internal-start", "--host", env["BACKEND_HOST"], "--port", env["BACKEND_PORT"], "--no-browser"]
    claim_update(prefix, job, library)
    try:
        with (library_update_lock(library), LibraryOperationLock(library) as operation,
              standalone_import_lock(library) as imports):
            record("backup")
            require_owner("backup")
            ledger = check_source_schema(source, library)
            path = library / "db.sqlite"
            original = path.stat()
            if path.resolve() != path or not original.st_ino:
                raise RuntimeError("Cannot identify the source database")
            with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as conn:
                schema = _schema(conn)
            try:
                if _active_work(library):
                    raise RuntimeError("Generation work is pending")
                archive = verified_snapshot(library, prefix, operation, imports)
            except Exception as exc:
                # No trial has started, so the original database is still live.
                require_owner("backup")
                if not os.path.samestat(original, path.stat()):
                    raise RuntimeError("The source database was replaced") from exc
                check_source_schema(source, library)
                record("backup_failed")
                release_update(prefix, job, library)
                print(f"Could not prepare the update: {exc}", file=sys.stderr)
                return SOURCE_READY
            record_recovery(prefix, job, source, previous, archive)
            require_owner("backup")
            record("restart")
            operation.release()
            started = False
            try:
                _control(root, args, {**env, TRIAL: job})
                started = True
                _probe(root.name, job, None)
                require_owner("restart")
            except Exception as exc:
                # Do not infer process death from a missing server.json.
                if started:
                    _control(root, ["internal-stop"], {**env, "IMAGE_PROMPT_LIBRARY_STOP_TRIAL": job})
                elif not isinstance(exc, subprocess.CalledProcessError) or exc.returncode != TRIAL_EXITED:
                    raise
                operation.acquire()
                require_owner("restart")
                if os.path.lexists(prefix / "run/server.json"):
                    raise RuntimeError("The trial is not confirmed stopped")
                record("recovering")
                _recover_schema(path, original, ledger, schema)
                require_owner("recovering")
                check_source_schema(source, library)
                record("failed")
                release_update(prefix, job, library)
                print("The pre-update database version was restored. Restarting the previous app.")
                return SOURCE_READY
            record("complete")
            release_update(prefix, job, library)
            return 0
    except Exception:
        if owns_update(prefix, job, library):
            record("recovery_required")
        raise


if __name__ == "__main__":
    root = Path(__file__).resolve().parents[2]
    if os.name != "nt" or not installed_prefix(root):
        raise SystemExit("Use the installed Windows controller.")
    try:
        if sys.argv[1:] == ["restart"]:
            raise SystemExit(restart(root, Path(os.environ["IMAGE_PROMPT_LIBRARY_PATH"])))
        if len(sys.argv) != 3 or sys.argv[1] != "check-rollback":
            raise SystemExit("Use the installed Windows controller.")
        check_source_schema(selected_root(root.parents[2], previous=True), Path(sys.argv[2]))
    except (RuntimeError, OSError, ValueError, sqlite3.Error, subprocess.CalledProcessError) as exc:
        raise SystemExit(str(exc)) from exc
