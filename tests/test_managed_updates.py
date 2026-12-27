"""Settings handoff, startup migration and offline recovery without host services."""
import json
import os
import sqlite3
import subprocess
import sys
from contextlib import closing
from pathlib import Path

import pytest

from backend import db, main
from backend.services import app_upgrade as upgrade, update_install as installer, windows_upgrade as windows
from backend.services.library_archives import LibraryArchiveError, LibraryOperationLock, verify_backup

SOURCE = "v1.2.0"
TARGET = "v1.3.0"
JOB = "c" * 32


def select(prefix, current, previous=""):
    for name, version in (("current", current), ("previous", previous)):
        pointer = prefix / "app" / (name + ("-version" if os.name == "nt" else ""))
        if not version:
            pointer.unlink(missing_ok=True)
        elif os.name == "nt":
            pointer.write_text(version + "\n", encoding="ascii")
        else:
            pointer.unlink(missing_ok=True)
            pointer.symlink_to(prefix / "app/versions" / version, target_is_directory=True)


@pytest.fixture
def installed(tmp_path, monkeypatch):
    prefix = tmp_path / "中文 App"
    for name in (SOURCE, TARGET, "v1.1.1"):
        root = prefix / "app/versions" / name
        (root / "backend").mkdir(parents=True)
        (root / "backend/update_runner.py").touch()
        (root / "VERSION").write_text(name, encoding="utf-8")
    select(prefix, SOURCE)
    library = tmp_path / "圖庫"
    monkeypatch.setenv("IMAGE_PROMPT_LIBRARY_PATH", str(library))
    monkeypatch.setenv("BACKUP_DIR", str(prefix / "backups"))
    return prefix, library, upgrade.selected_root(prefix)


def schema(library):
    with closing(sqlite3.connect((library / "db.sqlite").as_uri() + "?mode=ro", uri=True)) as conn:
        return [row[0] for row in conn.execute("SELECT version FROM schema_migrations ORDER BY rowid")]


def create_older_library(library, monkeypatch):
    with monkeypatch.context() as patch:
        patch.setattr(db, "MIGRATIONS", db.MIGRATIONS[:-1])
        db.init_db(library)


@pytest.fixture
def windows_update(installed, monkeypatch):
    prefix, library, source = installed
    create_older_library(library, monkeypatch)
    migrations = source / "backend/migrations"
    migrations.mkdir()
    for migration in db.MIGRATIONS[:-1]:
        (migrations / migration).touch()
    select(prefix, TARGET, SOURCE)
    monkeypatch.setenv("BACKEND_HOST", "127.0.0.1")
    monkeypatch.setenv("BACKEND_PORT", "5151")
    return prefix, library, upgrade.selected_root(prefix)


@pytest.mark.parametrize("failure", ["none", "failed_start", "before_migration", "probe", "snapshot"])
def test_windows_installer_returns_to_exact_source_schema(windows_update, monkeypatch, failure):
    from backend.repositories import ItemRepository
    from backend.schemas import ItemCreate, PromptIn

    prefix, library, root = windows_update
    monkeypatch.setenv("IMAGE_PROMPT_LIBRARY_INSTALL_PREVIOUS", "v0.11.0")
    database = library / "db.sqlite"
    original = database.stat()
    calls = []
    imports = []

    def control(version, args, env):
        calls.append(args[0])
        assert version == root and env["IMAGE_PROMPT_LIBRARY_PATH"] == str(library)
        if args[0] == "internal-stop":
            assert env["IMAGE_PROMPT_LIBRARY_STOP_TRIAL"] == upgrade.read_receipt(prefix)["id"]
            return
        assert args == ["internal-start", "--host", "127.0.0.1", "--port", "5151", "--no-browser"]
        assert upgrade.check_startup(version, env[installer.TRIAL], library) == prefix
        if failure != "before_migration":
            db.init_db(library)
            # A v0.12.0 standalone importer can still commit after the snapshot.
            imports.append(ItemRepository(library).create_item(ItemCreate(
                title="Concurrent import", prompts=[PromptIn(language="en", text="keep")],
            )).id)
        if failure in {"failed_start", "before_migration"}:
            raise subprocess.CalledProcessError(windows.TRIAL_EXITED, args)

    def probe(version, job, child):
        assert version == TARGET and upgrade.owns_update(prefix, job, library)
        if failure == "probe":
            raise TimeoutError

    def reject(*args):
        raise LibraryArchiveError("invalid backup")

    if failure == "snapshot":
        monkeypatch.setattr(windows, "verified_snapshot", reject)
    monkeypatch.setattr(windows, "_control", control)
    monkeypatch.setattr(windows, "_probe", probe)
    assert windows.restart(root, library) == (0 if failure == "none" else windows.SOURCE_READY)
    assert os.path.samestat(original, database.stat())
    assert schema(library) == (db.MIGRATIONS if failure == "none" else db.MIGRATIONS[:-1])
    assert not (prefix / "app/update.active").exists() and not upgrade.library_marker(library).exists()
    if failure == "snapshot":
        assert not calls
        return
    proof = json.loads((prefix / "app/update-recovery.json").read_text("utf8"))
    assert proof["previous"] == "v0.11.0"
    assert verify_backup(proof["backup"])["migrations"] == db.MIGRATIONS[:-1]
    assert calls == (["internal-start", "internal-stop"] if failure == "probe" else ["internal-start"])
    with closing(sqlite3.connect(database)) as conn:
        assert [r[0] for r in conn.execute("SELECT id FROM items")] == imports
        assert conn.execute("PRAGMA integrity_check").fetchone() == ("ok",)


@pytest.mark.parametrize("risk", ["orphan", "receipt", "extra_schema", "replacement", "lost_marker", "stop"])
def test_windows_unverified_rollback_keeps_candidate_blocked(windows_update, monkeypatch, risk):
    prefix, library, root = windows_update

    def control(version, args, env):
        if args[0] == "internal-stop":
            raise RuntimeError("unconfirmed stop")
        db.init_db(library)
        if risk == "stop":
            return
        if risk == "replacement":
            (library / "db.sqlite").rename(library / "previous.sqlite")
            db.init_db(library)
        elif risk == "lost_marker":
            (prefix / "app/update.active").write_text("0" * 32, "ascii")
        elif risk in {"receipt", "extra_schema"}:
            with closing(sqlite3.connect(library / "db.sqlite")) as conn, conn:
                if risk == "receipt":
                    conn.execute("INSERT INTO item_write_receipts VALUES ('request', 'hash', 'item', 'time')")
                else:
                    conn.execute("CREATE TABLE unexpected(value TEXT)")
        raise subprocess.CalledProcessError(1 if risk == "orphan" else windows.TRIAL_EXITED, args)

    def reject(*args):
        raise TimeoutError

    monkeypatch.setattr(windows, "_control", control)
    monkeypatch.setattr(windows, "_probe", reject)
    with pytest.raises((RuntimeError, subprocess.CalledProcessError)):
        windows.restart(root, library)
    assert schema(library) == db.MIGRATIONS
    assert upgrade.selected_root(prefix) == root
    assert (prefix / "app/update.active").exists() and upgrade.library_marker(library).exists()
    if risk != "lost_marker":
        assert upgrade.read_receipt(prefix)["phase"] == "recovery_required"
    with pytest.raises(RuntimeError):
        upgrade.check_startup(root, None, library)
    with closing(sqlite3.connect(library / "db.sqlite")) as conn:
        assert conn.execute("SELECT count(*) FROM item_write_receipts").fetchone()[0] == int(risk == "receipt")


@pytest.mark.parametrize("when", ["before_migration", "before_lifespan", "before_activation"])
def test_delayed_candidate_cannot_resume_after_recovery(windows_update, monkeypatch, when):
    from fastapi.testclient import TestClient
    prefix, library, root = windows_update
    upgrade.claim_update(prefix, JOB, library)
    upgrade.write_receipt(prefix, JOB, TARGET, "restart")
    monkeypatch.setattr(main, "__file__", str(root / "backend/main.py"))
    monkeypatch.setenv(installer.TRIAL, JOB)

    def end_trial():
        upgrade.write_receipt(prefix, JOB, TARGET, "failed")
        upgrade.release_update(prefix, JOB, library)

    if when == "before_migration":
        def change(*args):
            result = upgrade.check_startup(*args)
            end_trial()
            return result
        monkeypatch.setattr(main, "check_startup", change)
        with pytest.raises(RuntimeError, match="handoff"):
            main.create_app(library_path=library)
        assert schema(library) == db.MIGRATIONS[:-1]
        return
    app = main.create_app(library_path=library)
    if when == "before_lifespan":
        end_trial()
        with pytest.raises(RuntimeError, match="handoff"):
            with TestClient(app):
                pytest.fail("The abandoned trial entered its lifespan")
        return
    with TestClient(app) as client:
        end_trial()
        assert client.get("/api/config").status_code == 503
        select(prefix, SOURCE, TARGET)
        assert client.post("/api/items", json={}).status_code == 503


def test_first_boot_backs_up_legacy_schema_once_outside_installation(installed, monkeypatch):
    prefix, library, root = installed
    create_older_library(library, monkeypatch)
    upgrade.initialize_library(library, root)
    upgrade.initialize_library(library, root)
    archive, = prefix.with_name(prefix.name + ".backups").glob("*.tar.gz")
    assert verify_backup(archive)["migrations"] == db.MIGRATIONS[:-1]
    assert schema(library) == db.MIGRATIONS
    assert not (prefix / "backups").exists()


def _legacy_poster(**changes):
    return json.dumps({
        "type": "poster", "style": "print", "layout": {"columns": 2},
        "header": {"title": "Window seats", "subtitle": "港島電車"},
        **changes,
    }, ensure_ascii=False, indent=2)


def _seed_legacy_job(library, monkeypatch, metadata):
    create_older_library(library, monkeypatch)
    with closing(db.connect(library)) as conn, conn:
        conn.execute(
            "INSERT INTO generation_jobs(id, prompt_text, metadata, created_at, updated_at) "
            "VALUES ('poster', 'Tram poster', ?, '2026-01-01', '2026-01-01')", (metadata,),
        )
    assert schema(library) == db.MIGRATIONS[:-1]


@pytest.mark.parametrize("heading", [
    {"title": "Window seats", "subtitle": "港島電車"},
    {"main_title": "電車", "english_title": "Tram", "subtitle": "Window seats"},
    {"title": "Tram", "subtitles": ["Window seats", "上層前座"]},
])
def test_legacy_layout_header_survives_first_boot_backup_and_restore(installed, monkeypatch, tmp_path, heading):
    prefix, library, root = installed
    poster = _legacy_poster(header=heading, palette=["sand", "blue"], footer="Transport")
    original = json.dumps({"effective_prompt": poster, "token_count": 17}, ensure_ascii=False)
    _seed_legacy_job(library, monkeypatch, original)
    (library / "originals/poster.bin").write_bytes(b"original artwork")

    upgrade.initialize_library(library, root)
    upgrade.initialize_library(library, root)
    archive, = prefix.with_name(prefix.name + ".backups").glob("*.tar.gz")
    assert verify_backup(archive)["migrations"] == db.MIGRATIONS[:-1]
    restored = installer.restore_library(archive, tmp_path / "restored", confirm=True)
    for path in (library, restored):
        assert schema(path) == db.MIGRATIONS
        assert (path / "originals/poster.bin").read_bytes() == b"original artwork"
        with closing(db.connect(path)) as conn:
            row, = conn.execute("SELECT id, prompt_text, metadata FROM generation_jobs")
            assert tuple(row) == ("poster", "Tram poster", original)


@pytest.mark.parametrize("metadata", [
    {"effective_prompt": _legacy_poster(type=None)},
    {"effective_prompt": _legacy_poster(layout=False)},
    {"effective_prompt": _legacy_poster(style=[])},
    {"effective_prompt": _legacy_poster(layout={})},
    {"effective_prompt": _legacy_poster(header={"title": "Title", "subtitle": "Basic Y2FuYXJ5"})},
    {"effective_prompt": _legacy_poster(footer="Basic Y2FuYXJ5")},
    {"effective_prompt": _legacy_poster(layout={"rows": [{"label": "Text\n bEaReR canary"}]})},
    {"effective_prompt": _legacy_poster(header={"title": "Title", "subtitle": "   "})},
    {"effective_prompt": _legacy_poster(header={"title": "Title", "subtitles": []})},
    {"effective_prompt": _legacy_poster(header={"title": "Title", "subtitles": ["Text", {"value": "Text"}]})},
    {"effective_prompt": _legacy_poster(header={"title": "Title", "subtitles": ["Text", "Basic Y2FuYXJ5"]})},
    {"effective_prompt": _legacy_poster(header={"main_title": "Text", "english_title": "x\r\ny", "subtitle": "Text"})},
    {"effective_prompt": _legacy_poster(header={"title": "Title", "subtitle": "Text", "token": "canary"})},
    {"effective_prompt": _legacy_poster(header={"title": {"value": "secret"}, "subtitle": "Text"})},
    {"effective_prompt": _legacy_poster(header={"title": "Title", "subtitle": "Authorization: canary"})},
    {"effective_prompt": _legacy_poster().replace("Window seats", r"\u0061pi_key=credential-canary")},
    {"effective_prompt": _legacy_poster(style="design").replace('"design"', r'"api_key=\n"')},
    {"effective_prompt": _legacy_poster().replace('"title":', '"title": "credential-canary", "title":')},
    {"effective_prompt": _legacy_poster(layout={"header": {"title": "Title", "subtitle": "Text"}})},
    {"effective_prompt": _legacy_poster(), "api_key": "credential-canary"},
    {"effective_prompt": _legacy_poster(headers={"Authorization": "credential-canary"})},
    {"effective_prompt": '{"header":{"title":"Title","subtitle":"Text"}}'},
    {"note": _legacy_poster()},
    '{"effective_prompt":"api_key=credential-canary","effective_prompt":"safe"}',
])
def test_legacy_layout_exception_fails_closed_before_migration(installed, monkeypatch, metadata):
    prefix, library, root = installed
    raw = metadata if isinstance(metadata, str) else json.dumps(metadata)
    _seed_legacy_job(library, monkeypatch, raw)
    with pytest.raises(LibraryArchiveError, match=r"generation_jobs\.metadata") as caught:
        upgrade.initialize_library(library, root)
    assert "credential-canary" not in str(caught.value)
    assert schema(library) == db.MIGRATIONS[:-1]
    assert not list(prefix.with_name(prefix.name + ".backups").glob("*.tar.gz"))
    with closing(db.connect(library)) as conn:
        assert conn.execute("SELECT metadata FROM generation_jobs").fetchone()[0] == raw


def test_legacy_first_import_cannot_bypass_verified_migration(installed, monkeypatch):
    prefix, library, root = installed
    create_older_library(library, monkeypatch)
    monkeypatch.setattr(upgrade, "installed_prefix", lambda _: prefix)
    with pytest.raises(LibraryArchiveError, match="before importing"):
        upgrade.check_import_schema(library)
    def reject_archive(*args):
        raise LibraryArchiveError("backup rejected")
    monkeypatch.setattr(upgrade, "verify_backup", reject_archive)
    with pytest.raises(LibraryArchiveError, match="backup rejected"):
        upgrade.initialize_library(library, root)
    assert schema(library) == db.MIGRATIONS[:-1]


def test_crash_marker_prevents_opening_an_empty_library(installed, monkeypatch):
    prefix, library, root = installed
    upgrade.claim_update(prefix, JOB, library)
    upgrade.write_receipt(prefix, JOB, TARGET, "recovering")
    monkeypatch.setattr(main, "__file__", str(root / "backend/main.py"))
    with pytest.raises(RuntimeError, match="interrupted"):
        main.create_app(library_path=library)
    assert not library.exists()
    with pytest.raises(RuntimeError, match="interrupted"):
        upgrade.check_startup(root.parent / "v1.1.1", None)
    with pytest.raises(RuntimeError):
        upgrade.check_startup(root, "d" * 32)
    with pytest.raises(RuntimeError):
        upgrade.release_update(prefix, "d" * 32, library)
    assert upgrade.owns_update(prefix, JOB, library)


def test_interruption_protects_missing_library_across_installations(installed, tmp_path, monkeypatch):
    prefix, library, _ = installed
    other = tmp_path / "other installation"
    root = other / "app/versions" / SOURCE
    (root / "backend").mkdir(parents=True)
    (root / "VERSION").write_text(SOURCE, encoding="ascii")
    select(other, SOURCE)
    monkeypatch.setattr(main, "__file__", str(root / "backend/main.py"))
    # The worker vanished between the two renames. No OS lock remains.
    upgrade.claim_update(prefix, JOB, library)
    upgrade.write_receipt(prefix, JOB, TARGET, "recovering")
    with pytest.raises(FileExistsError):
        upgrade.claim_update(other, "d" * 32, library)
    assert not (other / "app/update.active").exists()
    with pytest.raises(LibraryArchiveError, match="interrupted"):
        main.create_app(library_path=library)
    with pytest.raises(LibraryArchiveError, match="interrupted"):
        upgrade.check_import_schema(library)
    assert not library.exists() and upgrade.owns_update(prefix, JOB, library)
    upgrade.release_update(prefix, JOB, library)
    assert not upgrade.library_marker(library).exists()


def test_only_current_installer_can_import_candidate_with_disposable_probe(installed, monkeypatch):
    prefix, library, root = installed
    candidate = root.parent / TARGET
    probe = prefix / ".health-example/library"
    upgrade.claim_update(prefix, JOB, library)
    monkeypatch.setenv("IMAGE_PROMPT_LIBRARY_OFFLINE_PROBE", str(probe))
    with pytest.raises(RuntimeError, match="interrupted"):
        upgrade.check_startup(candidate, None, probe)
    monkeypatch.setenv("IMAGE_PROMPT_LIBRARY_UPDATE_OWNER", JOB)
    monkeypatch.setenv("IMAGE_PROMPT_LIBRARY_OFFLINE_PROBE", str(probe))
    with pytest.raises(RuntimeError, match="interrupted"):
        upgrade.check_startup(candidate, None, library)
    monkeypatch.setenv("IMAGE_PROMPT_LIBRARY_OFFLINE_PROBE", str(probe))
    monkeypatch.setattr(main, "__file__", str(candidate / "backend/main.py"))
    main.create_app(library_path=probe)
    assert (probe / "db.sqlite").is_file() and not library.exists()
    with pytest.raises(RuntimeError, match="interrupted"):
        main.create_app(library_path=library)


def test_trial_does_not_serve_or_dispatch_work_before_commit(installed, monkeypatch):
    from fastapi.testclient import TestClient
    prefix, library, root = installed
    select(prefix, TARGET, SOURCE)
    upgrade.claim_update(prefix, JOB, library)
    upgrade.write_receipt(prefix, JOB, TARGET, "restart")
    monkeypatch.setattr(main, "__file__", str(root.parent / TARGET / "backend/main.py"))
    monkeypatch.setattr(main, "APP_VERSION", TARGET)
    monkeypatch.setenv(installer.TRIAL, JOB)
    work = []
    monkeypatch.setattr(main, "enqueue_generation_jobs", lambda _, **kw: work.append("queue"))
    monkeypatch.setattr(main, "_maintain_library", lambda _: work.append("maintenance"))
    with TestClient(main.create_app(library_path=library)) as client:
        assert client.get("/api/health").headers["x-ipl-update"] == JOB
        assert client.get("/api/config").status_code == 503
        assert client.post("/api/items", json={}).status_code == 503
        assert not work
        upgrade.write_receipt(prefix, JOB, TARGET, "complete")
        assert client.get("/api/config").status_code == 503
        upgrade.release_update(prefix, JOB, library)
        assert client.get("/api/config").status_code == 200
        assert "x-ipl-update" not in client.get("/api/health").headers
    assert work == ["queue"] * len(main.AUTOMATED_PROVIDER_IDS) + ["maintenance"]


def test_failed_trial_reconciliation_never_reports_ready(installed, monkeypatch):
    from fastapi.testclient import TestClient
    prefix, library, root = installed
    select(prefix, TARGET, SOURCE)
    upgrade.claim_update(prefix, JOB, library)
    upgrade.write_receipt(prefix, JOB, TARGET, "restart")
    monkeypatch.setattr(main, "__file__", str(root.parent / TARGET / "backend/main.py"))
    monkeypatch.setenv(installer.TRIAL, JOB)

    def reject(*args, **kwargs):
        raise RuntimeError("queue migration failed")

    monkeypatch.setattr(main.GenerationJobRepository, "recover_api_jobs", reject)
    with pytest.raises(RuntimeError, match="queue migration failed"):
        with TestClient(main.create_app(library_path=library)):
            pytest.fail("A trial with a failed recovery cannot accept requests")
    assert upgrade.read_receipt(prefix)["phase"] == "restart"
    assert upgrade.owns_update(prefix, JOB, library)


def test_other_installation_cannot_create_or_open_library_during_trial_handoff(installed):
    from fastapi.testclient import TestClient
    _, library, _ = installed
    with installer.library_update_lock(library):
        with pytest.raises(LibraryArchiveError, match="update is in progress"):
            main.create_app(library_path=library)
    assert not library.exists()
    app = main.create_app(library_path=library)
    with installer.library_update_lock(library):
        with pytest.raises(LibraryArchiveError, match="update is in progress"):
            with TestClient(app):
                pytest.fail("A second server must not accept writes during a trial")


def test_standalone_restore_respects_live_and_interrupted_library_update(installed, tmp_path):
    prefix, library, _ = installed
    source = tmp_path / "another library"
    db.init_db(source)
    archive = upgrade.backup_library(source, tmp_path / "other.tar.gz")
    with installer.library_update_lock(library):
        with pytest.raises(LibraryArchiveError, match="update is in progress"):
            installer.restore_library(archive, library, confirm=True)
    assert not library.exists()

    # A crash can leave the path missing with no live OS lease.
    upgrade.claim_update(prefix, JOB, library)
    with installer.library_update_lock(source) as unrelated:
        with pytest.raises(LibraryArchiveError, match="interrupted"):
            installer.restore_library(archive, library, confirm=True, _held=(unrelated,))
    assert not library.exists() and upgrade.owns_update(prefix, JOB, library)
    upgrade.release_update(prefix, JOB, library)
    assert installer.restore_library(archive, library, confirm=True) == library
    assert schema(library) == db.MIGRATIONS


def prepare(prefix, library, root):
    db.init_db(library)
    upgrade.claim_update(prefix, JOB, library)
    upgrade.write_receipt(prefix, JOB, TARGET, "accepted")
    assert upgrade.installed_prefix(root) == prefix


@pytest.mark.parametrize("failure", ["space", "verify", "installer", "restart"])
def test_handled_failure_never_reports_recovery_before_probe(installed, monkeypatch, failure):
    prefix, library, root = installed
    prepare(prefix, library, root)
    timeline = []

    def fail(*args, **kwargs):
        raise OSError(28, "no space")

    def control(_root, argv, env):
        assert argv == ["update", "--version", TARGET]
        assert env["PYTHON"] == sys.executable and env["IMAGE_PROMPT_LIBRARY_UPDATE_SHA256"] == "a" * 64
        assert env["IMAGE_PROMPT_LIBRARY_UPDATE_FROM"] == SOURCE
        timeline.append("installer")
        fail()

    def probe(version, job, child):
        assert version == SOURCE and job == JOB
        assert upgrade.read_receipt(prefix)["phase"] == "restarting"
        timeline.append("probe")
        if failure == "restart":
            raise TimeoutError()

    if failure == "space":
        monkeypatch.setattr(upgrade, "backup_library", fail)
    if failure == "verify":
        monkeypatch.setattr(upgrade, "verify_backup", fail)
    monkeypatch.setattr(installer, "_control", control)
    monkeypatch.setattr(installer, "_start", lambda *_: None)
    monkeypatch.setattr(installer, "_probe", probe)
    monkeypatch.setattr(installer, "WINDOWS", False)
    if failure == "restart":
        with pytest.raises(TimeoutError):
            installer.apply(root, JOB, TARGET, "a" * 64, None)
        assert upgrade.owns_update(prefix, JOB, library)
        assert upgrade.read_receipt(prefix)["phase"] == "recovery_required"
    else:
        installer.apply(root, JOB, TARGET, "a" * 64, None)
        assert not upgrade.owns_update(prefix, JOB, library)
        assert upgrade.read_receipt(prefix)["phase"] == ("failed" if failure == "installer" else "backup_failed")
    assert timeline == (["probe"] if failure in ("space", "verify") else ["installer", "probe"])
    assert upgrade.selected_root(prefix) == root and schema(library) == db.MIGRATIONS


@pytest.mark.parametrize("original_previous", ["v1.1.1", ""])
def test_migration_failure_restores_source_schema_and_both_pointers(installed, monkeypatch, original_previous):
    prefix, library, root = installed
    select(prefix, SOURCE, original_previous)
    prepare(prefix, library, root)
    timeline = []

    def control(_root, arguments, env):
        assert env["IMAGE_PROMPT_LIBRARY_UPDATE_OWNER"] == JOB
        timeline.append(arguments[0])
        if arguments[0] == "update":
            with pytest.raises(LibraryArchiveError):
                with LibraryOperationLock(library):
                    pytest.fail("offline backup lease was lost")
            select(prefix, TARGET, SOURCE)
        else:
            assert arguments == ["rollback"]
            assert env["IMAGE_PROMPT_LIBRARY_ROLLBACK_PREVIOUS"] == original_previous
            assert schema(library) == db.MIGRATIONS
            select(prefix, SOURCE, original_previous)

    def start(selected, env, launch, job):
        timeline.append(selected.name)
        with pytest.raises(LibraryArchiveError, match="update is in progress"):
            with installer.library_update_lock(library):
                pytest.fail("Update lease released before the serving app was ready")
        if selected.name == SOURCE:
            proof = json.loads((prefix / "app/update-recovery.json").read_text(encoding="utf-8"))
            with pytest.raises(LibraryArchiveError, match="update is in progress"):
                installer.restore_library(proof["backup"], library, confirm=True)
        if selected.name == TARGET:
            with closing(db.connect(library)) as conn, conn:
                conn.execute("INSERT INTO schema_migrations VALUES ('failed.sql', 'test')")
            raise RuntimeError("startup failed after commit")

    def probe(version, job, child):
        assert version == SOURCE and upgrade.read_receipt(prefix)["phase"] == "restarting"
        timeline.append("healthy")

    monkeypatch.setattr(installer, "_control", control)
    monkeypatch.setattr(installer, "_start", start)
    monkeypatch.setattr(installer, "_probe", probe)
    installer.apply(root, JOB, TARGET, "a" * 64, None)
    assert timeline == ["update", TARGET, "rollback", SOURCE, "healthy"]
    assert upgrade.read_receipt(prefix)["phase"] == "recovered"
    assert upgrade.previous_version(prefix) == original_previous
    assert not upgrade.owns_update(prefix, JOB, library)
    failed, = library.parent.glob(f".{library.name}.pre-restore-*")
    assert schema(failed)[-1] == "failed.sql" and schema(library) == db.MIGRATIONS
    proof = json.loads((prefix / "app/update-recovery.json").read_text())
    assert proof["previous"] == original_previous
    assert verify_backup(Path(proof["backup"]))["migrations"] == db.MIGRATIONS
