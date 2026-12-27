from __future__ import annotations

import gzip
import hashlib
import io
import json
import os
import sqlite3
import stat
import tarfile
import threading
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from backend import db
from backend.schemas import GenerationJobCreate, ItemCreate, PromptIn
from backend.services import library_archives
from backend.services.generation_jobs import GenerationJobRepository
from backend.services.library_archives import (
    LibraryArchiveError,
    LibraryOperationLock,
    backup_library,
    restore_library,
    verify_backup,
)


def _library(tmp_path: Path) -> Path:
    library = tmp_path / "library"
    db.init_db(library)
    for root in ("originals", "thumbs", "previews", "generation-results", "generation-references"):
        (library / root / "nested").mkdir(parents=True, exist_ok=True)
        (library / root / "nested" / f"{root}.bin").write_bytes(root.encode())
    return library


def _members(path: Path) -> list[str]:
    with tarfile.open(path, "r:gz") as tar:
        return tar.getnames()


def _rewrite_archive(
    source: Path,
    destination: Path,
    *,
    manifest_update=None,
    omit: set[str] | None = None,
    replace: dict[str, bytes] | None = None,
    extra: dict[str, bytes] | None = None,
) -> Path:
    omit = omit or set()
    replace = replace or {}
    extra = extra or {}
    with tarfile.open(source, "r:gz") as archive:
        payloads = {
            member.name: archive.extractfile(member).read()
            for member in archive.getmembers()
            if member.isfile() and member.name not in omit
        }
    manifest = json.loads(payloads["manifest.json"])
    if manifest_update is not None:
        manifest_update(manifest)
    payloads["manifest.json"] = (
        json.dumps(manifest, ensure_ascii=False, sort_keys=True, separators=(",", ":")) + "\n"
    ).encode("utf-8")
    payloads.update(replace)
    payloads.update(extra)
    with tarfile.open(destination, "w:gz") as archive:
        for name, payload in payloads.items():
            info = tarfile.TarInfo(name)
            info.size = len(payload)
            archive.addfile(info, io.BytesIO(payload))
    return destination


def _init_migration_prefix(library: Path, migrations: list[str]) -> None:
    library.mkdir()
    for root in ("originals", "thumbs", "previews", "generation-results", "generation-references"):
        (library / root).mkdir()
    conn = sqlite3.connect(library / "db.sqlite")
    try:
        conn.execute("CREATE TABLE schema_migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL)")
        for migration in migrations:
            sql = (Path(db.__file__).parent / "migrations" / migration).read_text(encoding="utf-8")
            conn.executescript(sql)
            conn.execute(
                "INSERT INTO schema_migrations(version, applied_at) VALUES (?, datetime('now'))",
                (migration,),
            )
            conn.commit()
    finally:
        conn.close()


@pytest.mark.parametrize("option", ["output_path", "backup_dir", "configured"])
def test_installed_backup_cannot_write_inside_replaceable_app_files(tmp_path, monkeypatch, option):
    library = _library(tmp_path)
    prefix = tmp_path / "app"
    target = prefix / "app" / "versions" / "old" / "save"
    if option == "configured":
        monkeypatch.setenv("BACKUP_DIR", str(target))
    kwargs = {} if option == "configured" else {option: target}
    with pytest.raises(LibraryArchiveError, match="outside the installation"):
        backup_library(library, install_prefix=prefix, **kwargs)
    assert not prefix.exists()


def test_backup_redirects_only_legacy_default_and_keeps_older_copies(tmp_path, monkeypatch):
    library = _library(tmp_path)
    prefix = tmp_path / "custom app"
    legacy = prefix / "backups"
    legacy.mkdir(parents=True)
    previous = legacy / "previous.tar.gz"
    previous.write_bytes(b"leave in place")
    monkeypatch.setenv("BACKUP_DIR", str(legacy))
    archive = backup_library(library, install_prefix=prefix)
    assert archive.parent == tmp_path / "custom app.backups"
    assert previous.read_bytes() == b"leave in place"
    assert list(legacy.iterdir()) == [previous]
    verify_backup(archive, library)
    with pytest.raises(LibraryArchiveError, match="outside the installation"):
        backup_library(library, legacy / "explicit", install_prefix=prefix)
    elsewhere = tmp_path / "custom app.backups"
    saved = backup_library(library, backup_dir=elsewhere, install_prefix=prefix)
    assert saved.parent == elsewhere
    verify_backup(saved, library)


@pytest.mark.parametrize("marker", ["current", "current-version"])
@pytest.mark.parametrize("has_env", [True, False])
def test_backup_avoids_another_installed_app_including_from_source(tmp_path, marker, has_env):
    library = _library(tmp_path)
    other = tmp_path / "another installation"
    (other / "app" / "versions").mkdir(parents=True)
    (other / "app" / marker).touch()
    if has_env:
        (other / ".env").touch()
    for prefix in (None, tmp_path / "app"):
        with pytest.raises(LibraryArchiveError, match="outside the installation"):
            backup_library(library, other / "my copies" / "save", install_prefix=prefix)
    assert not (other / "my copies").exists()


def test_installed_backup_rejects_link_back_into_app(tmp_path):
    library = _library(tmp_path)
    prefix = tmp_path / "app"
    (prefix / "bin").mkdir(parents=True)
    link = tmp_path / "public"
    try:
        link.symlink_to(prefix / "bin", target_is_directory=True)
    except (OSError, NotImplementedError):
        pytest.skip("requires directory symlinks")
    paths = [link / "save"]
    if os.name == "posix":
        paths.append(link / ".." / "save")
    for path in paths:
        with pytest.raises(LibraryArchiveError, match="outside the installation"):
            backup_library(library, path, install_prefix=prefix)
    assert not (prefix / "bin" / "save").exists()
    assert not (prefix / "save").exists()


def test_backup_verify_restore_round_trip_and_preserves_original(tmp_path, monkeypatch):
    library = _library(tmp_path)
    outside = tmp_path / "state"
    outside.mkdir()
    (outside / "auth.json").write_text("credential-canary", encoding="utf-8")
    (outside / "config.json").write_text("config-canary", encoding="utf-8")
    (outside / "session.json").write_text("session-canary", encoding="utf-8")
    monkeypatch.setenv("IMAGE_PROMPT_LIBRARY_AUTH_PATH", str(outside / "auth.json"))
    monkeypatch.setenv("IMAGE_PROMPT_LIBRARY_CONFIG_PATH", str(outside / "config.json"))
    archive = backup_library(library, tmp_path / "backup.tar.gz")

    manifest = verify_backup(archive, library)
    assert {Path(item["path"]).parts[1] for item in manifest["files"]} == {
        "db.sqlite",
        "originals",
        "thumbs",
        "previews",
        "generation-results",
        "generation-references",
    }
    assert "manifest.json" in _members(archive)
    assert all(not name.startswith("state/") for name in _members(archive))
    with tarfile.open(archive, "r:gz") as packaged:
        archive_bytes = b"".join(
            packaged.extractfile(member).read()
            for member in packaged.getmembers()
            if member.isfile()
        )
    for canary in (b"credential-canary", b"config-canary", b"session-canary"):
        assert canary not in archive_bytes

    (library / "originals" / "nested" / "originals.bin").write_text("active", encoding="utf-8")
    restore_library(archive, library, confirm=True)
    assert (library / "originals" / "nested" / "originals.bin").read_bytes() == b"originals"
    assert list(tmp_path.glob(".library.pre-restore-*")), "the replaced library must be preserved"


@pytest.mark.parametrize(
    ("table", "column", "secret_key"),
    (
        ("generation_jobs", "parameters", "api_key_mode"),
        ("generation_jobs", "metadata", "client_secret_mode"),
        ("prompts", "provenance", "authorization_type"),
    ),
)
def test_backup_rejects_legacy_credential_data_in_library_json(tmp_path, table, column, secret_key):
    library = _library(tmp_path)
    repository = GenerationJobRepository(library)
    job = repository.create_job(GenerationJobCreate(prompt_text="legacy backup boundary"))
    item = repository.items.create_item(
        ItemCreate(
            title="Legacy backup boundary",
            prompts=[PromptIn(language="en", text="safe prompt", is_original=True)],
        )
    )
    with db.connect(library) as connection:
        if table == "generation_jobs":
            connection.execute(
                f"UPDATE generation_jobs SET {column}=? WHERE id=?",
                (json.dumps({secret_key: "credential-canary"}), job.id),
            )
        else:
            connection.execute(
                "UPDATE prompts SET provenance=? WHERE item_id=?",
                (json.dumps({secret_key: "credential-canary"}), item.id),
            )
        connection.commit()

    output = tmp_path / f"unsafe-{table}-{column}.tar.gz"
    with pytest.raises(LibraryArchiveError, match=f"credential-like data in {table}.{column}"):
        backup_library(library, output)
    assert not output.exists()


def test_backup_preserves_safe_generation_metadata_descriptors(tmp_path):
    library = _library(tmp_path)
    repository = GenerationJobRepository(library)
    job = repository.create_job(
        GenerationJobCreate(
            prompt_text="safe backup boundary",
            parameters={"max_tokens": 2048, "header_style": "compact"},
        )
    )
    with db.connect(library) as connection:
        connection.execute(
            "UPDATE generation_jobs SET metadata=? WHERE id=?",
            (json.dumps({"auth_mode": "codex_oauth_native", "token_count": 42}), job.id),
        )
        connection.commit()

    assert backup_library(library, tmp_path / "safe-metadata.tar.gz").is_file()


def test_backup_rejects_embedded_legacy_credential_value(tmp_path):
    library = _library(tmp_path)
    repository = GenerationJobRepository(library)
    job = repository.create_job(GenerationJobCreate(prompt_text="embedded legacy boundary"))
    with db.connect(library) as connection:
        connection.execute(
            "UPDATE generation_jobs SET parameters=? WHERE id=?",
            (json.dumps({"note": "access_token=credential-canary"}), job.id),
        )
        connection.commit()

    output = tmp_path / "unsafe-embedded-value.tar.gz"
    with pytest.raises(LibraryArchiveError, match="credential-like data in generation_jobs.parameters"):
        backup_library(library, output)
    assert not output.exists()


@pytest.mark.parametrize("fields", [{}, {"atomic": True}])
def test_backup_allows_internal_generation_acceptance_claim(tmp_path, fields):
    library = _library(tmp_path)
    repository = GenerationJobRepository(library)
    job = repository.create_job(GenerationJobCreate(prompt_text="acceptance recovery boundary"))
    with db.connect(library) as connection:
        connection.execute(
            "UPDATE generation_jobs SET metadata=? WHERE id=?",
            (
                json.dumps({
                    "_generation_accept_claim": {"token": "accept_0123456789abcdef", "mode": "new_item", **fields},
                    "_generation_accept_claim_at": "2026-08-06T00:00:00+00:00",
                    "safe": "kept",
                }),
                job.id,
            ),
        )
        connection.commit()

    assert backup_library(library, tmp_path / "acceptance-recovery.tar.gz").is_file()


@pytest.mark.parametrize(
    "claim",
    [
        {"token": "credential-canary", "mode": "new_item"},
        {"token": "accept_0123456789abcdef", "mode": "unsafe_mode"},
        {"token": "accept_0123456789abcdef", "mode": "new_item", "atomic": "credential-canary"},
        {"token": "accept_0123456789abcdef", "mode": "new_item", "secret": "credential-canary"},
    ],
)
def test_backup_rejects_malformed_internal_generation_acceptance_claim(tmp_path, claim):
    library = _library(tmp_path)
    repository = GenerationJobRepository(library)
    job = repository.create_job(GenerationJobCreate(prompt_text="malformed acceptance claim boundary"))
    with db.connect(library) as connection:
        connection.execute(
            "UPDATE generation_jobs SET metadata=? WHERE id=?",
            (json.dumps({"_generation_accept_claim": claim}), job.id),
        )
        connection.commit()

    output = tmp_path / "unsafe-acceptance-claim.tar.gz"
    with pytest.raises(LibraryArchiveError, match="invalid internal generation acceptance claim"):
        backup_library(library, output)
    assert not output.exists()


def test_backup_allows_benign_legacy_generation_acceptance_claim(tmp_path):
    library = _library(tmp_path)
    repository = GenerationJobRepository(library)
    job = repository.create_job(GenerationJobCreate(prompt_text="legacy acceptance claim boundary"))
    with db.connect(library) as connection:
        connection.execute(
            "UPDATE generation_jobs SET metadata=? WHERE id=?",
            (json.dumps({"_generation_accept_claim": "accept_crashed_process"}), job.id),
        )
        connection.commit()

    assert backup_library(library, tmp_path / "legacy-acceptance-claim.tar.gz").is_file()


def test_backup_rejects_credential_shaped_legacy_generation_acceptance_claim(tmp_path):
    library = _library(tmp_path)
    repository = GenerationJobRepository(library)
    job = repository.create_job(GenerationJobCreate(prompt_text="unsafe legacy acceptance claim boundary"))
    with db.connect(library) as connection:
        connection.execute(
            "UPDATE generation_jobs SET metadata=? WHERE id=?",
            (json.dumps({"_generation_accept_claim": "access_token=credential-canary"}), job.id),
        )
        connection.commit()

    output = tmp_path / "unsafe-legacy-acceptance-claim.tar.gz"
    with pytest.raises(LibraryArchiveError, match="credential-like data in generation_jobs.metadata"):
        backup_library(library, output)
    assert not output.exists()


def test_backup_scans_other_generation_acceptance_metadata(tmp_path):
    library = _library(tmp_path)
    repository = GenerationJobRepository(library)
    job = repository.create_job(GenerationJobCreate(prompt_text="acceptance artifact boundary"))
    with db.connect(library) as connection:
        connection.execute(
            "UPDATE generation_jobs SET metadata=? WHERE id=?",
            (
                json.dumps({
                    "_generation_accept_artifacts": {"note": "access_token=credential-canary"},
                }),
                job.id,
            ),
        )
        connection.commit()

    output = tmp_path / "unsafe-acceptance-artifact.tar.gz"
    with pytest.raises(LibraryArchiveError, match="credential-like data in generation_jobs.metadata"):
        backup_library(library, output)
    assert not output.exists()


@pytest.mark.parametrize(
    "raw_error",
    [
        "provider failed: access_token=credential-canary",
        '{"error":{"clientSecret":"credential-canary"}}',
        '{"error":"clientSecret=credential-canary"}',
    ],
)
def test_backup_rejects_legacy_credential_data_in_generation_error(tmp_path, raw_error):
    library = _library(tmp_path)
    repository = GenerationJobRepository(library)
    job = repository.create_job(GenerationJobCreate(prompt_text="legacy error boundary"))
    with db.connect(library) as connection:
        connection.execute(
            "UPDATE generation_jobs SET error=? WHERE id=?",
            (raw_error, job.id),
        )
        connection.commit()

    output = tmp_path / "unsafe-generation-error.tar.gz"
    with pytest.raises(LibraryArchiveError, match="credential-like generation error"):
        backup_library(library, output)
    assert not output.exists()


@pytest.mark.skipif(os.name == "nt", reason="POSIX permission bits are not meaningful on Windows")
def test_backup_archive_is_private_to_its_owner(tmp_path):
    library = _library(tmp_path)

    archive = backup_library(library, tmp_path / "backup.tar.gz")

    assert stat.S_IMODE(archive.stat().st_mode) == 0o600


def test_corruption_and_legacy_archive_are_rejected(tmp_path):
    library = _library(tmp_path)
    archive = backup_library(library, tmp_path / "backup.tar.gz")
    corrupted = tmp_path / "corrupt.tar.gz"
    data = bytearray(archive.read_bytes())
    data[len(data) // 2] ^= 0xFF
    corrupted.write_bytes(data)
    with pytest.raises(LibraryArchiveError):
        verify_backup(corrupted)

    legacy = tmp_path / "legacy.tar.gz"
    with tarfile.open(legacy, "w:gz") as tar:
        info = tarfile.TarInfo("db.sqlite")
        info.size = 1
        tar.addfile(info, io.BytesIO(b"x"))
    with pytest.raises(LibraryArchiveError, match="manifest.json"):
        verify_backup(legacy)


@pytest.mark.parametrize("trailer_damage", ("crc", "size", "truncated"))
def test_gzip_trailer_corruption_is_rejected_before_restore(tmp_path, trailer_damage):
    library = _library(tmp_path)
    archive = backup_library(library, tmp_path / "backup.tar.gz")
    corrupted = tmp_path / f"corrupt-{trailer_damage}.tar.gz"
    data = bytearray(archive.read_bytes())
    if trailer_damage == "crc":
        data[-8] ^= 0xFF
    elif trailer_damage == "size":
        data[-4] ^= 0xFF
    else:
        del data[-4:]
    corrupted.write_bytes(data)

    sentinel = library / "originals" / "nested" / "originals.bin"
    before = sentinel.read_bytes()
    with pytest.raises(LibraryArchiveError, match="invalid or incomplete gzip data"):
        verify_backup(corrupted)
    with pytest.raises(LibraryArchiveError, match="invalid or incomplete gzip data"):
        restore_library(corrupted, library, confirm=True)

    assert sentinel.read_bytes() == before
    assert library_archives.LAST_PRESERVED_PATH is None
    assert not list(tmp_path.glob(".library.pre-restore-*"))


def test_restore_revalidates_gzip_after_extraction(tmp_path, monkeypatch):
    source = _library(tmp_path / "source")
    archive = backup_library(source, tmp_path / "backup.tar.gz")
    active = _library(tmp_path / "active")
    sentinel = active / "originals" / "nested" / "originals.bin"
    before = sentinel.read_bytes()
    real_read_members = library_archives._read_archive_members
    read_count = 0

    def corrupt_after_second_validation(path):
        nonlocal read_count
        result = real_read_members(path)
        read_count += 1
        if read_count == 2:
            data = bytearray(path.read_bytes())
            data[-8] ^= 0xFF
            path.write_bytes(data)
        return result

    monkeypatch.setattr(library_archives, "_read_archive_members", corrupt_after_second_validation)
    with pytest.raises(LibraryArchiveError, match="invalid or incomplete gzip data"):
        restore_library(archive, active, confirm=True)

    assert sentinel.read_bytes() == before
    assert library_archives.LAST_PRESERVED_PATH is None
    assert not list(tmp_path.glob(".active.pre-restore-*"))


@pytest.mark.parametrize("tail_damage", ("nonzero", "oversized"))
def test_unexpected_post_tar_data_is_rejected(tmp_path, tail_damage):
    library = _library(tmp_path)
    archive = backup_library(library, tmp_path / "backup.tar.gz")
    invalid = tmp_path / f"invalid-tail-{tail_damage}.tar.gz"
    tar_data = bytearray(gzip.decompress(archive.read_bytes()))
    if tail_damage == "nonzero":
        tar_data[-1] = 1
    else:
        tar_data.extend(b"\0" * (tarfile.RECORDSIZE + 1))
    invalid.write_bytes(gzip.compress(bytes(tar_data), mtime=0))

    with pytest.raises(LibraryArchiveError, match="unexpected data after the tar end marker"):
        verify_backup(invalid)


@pytest.mark.parametrize("marker_damage", ("missing", "single", "first-nonzero"))
def test_two_tar_end_markers_are_required(tmp_path, marker_damage):
    library = _library(tmp_path)
    archive = backup_library(library, tmp_path / "backup.tar.gz")
    invalid = tmp_path / f"invalid-marker-{marker_damage}.tar.gz"
    tar_data = bytearray(gzip.decompress(archive.read_bytes()))
    with tarfile.open(fileobj=io.BytesIO(tar_data), mode="r:") as tar:
        members = tar.getmembers()
    payload_end = max(
        member.offset_data
        + ((member.size + tarfile.BLOCKSIZE - 1) // tarfile.BLOCKSIZE) * tarfile.BLOCKSIZE
        for member in members
    )
    if marker_damage == "missing":
        del tar_data[payload_end:]
    elif marker_damage == "single":
        del tar_data[payload_end + tarfile.BLOCKSIZE :]
    else:
        tar_data[payload_end] = 1
    invalid.write_bytes(gzip.compress(bytes(tar_data), mtime=0))

    with pytest.raises(LibraryArchiveError, match="invalid or incomplete tar end marker"):
        verify_backup(invalid)


def test_lock_is_nonblocking(tmp_path):
    library = _library(tmp_path)
    first = LibraryOperationLock(library).acquire()
    try:
        with pytest.raises(LibraryArchiveError, match="busy"):
            LibraryOperationLock(library).acquire()
    finally:
        first.release()


def test_lock_rejects_symlink_without_touching_target(tmp_path):
    library = _library(tmp_path)
    target = tmp_path / "outside-lock-target"
    target.write_bytes(b"")
    lock_path = tmp_path / ".library.library-operation.lock"
    try:
        lock_path.symlink_to(target)
    except OSError as exc:
        pytest.skip(f"file symlinks are unavailable: {exc}")

    with pytest.raises(LibraryArchiveError, match="lock path is unsafe"):
        LibraryOperationLock(library).acquire()

    assert target.read_bytes() == b""


def test_running_app_holds_the_same_library_lock(tmp_path, monkeypatch):
    monkeypatch.setenv("IMAGE_PROMPT_LIBRARY_PATH", str(tmp_path / "module-default-library"))
    from backend.main import create_app

    library = _library(tmp_path)
    output = tmp_path / "while-running.tar.gz"
    with TestClient(create_app(library_path=library)) as client:
        assert client.get("/api/health").status_code == 200
        with pytest.raises(LibraryArchiveError, match="running app"):
            backup_library(library, output)
    assert backup_library(library, output) == output


def test_sqlite_wal_content_is_snapshotted_without_sidecars(tmp_path):
    library = _library(tmp_path)
    connection = sqlite3.connect(library / "db.sqlite")
    try:
        connection.execute("PRAGMA journal_mode=WAL")
        connection.execute("PRAGMA wal_autocheckpoint=0")
        connection.execute("CREATE TABLE backup_wal_probe(value TEXT NOT NULL)")
        connection.execute("INSERT INTO backup_wal_probe(value) VALUES ('committed-in-wal')")
        connection.commit()
        archive = backup_library(library, tmp_path / "wal.tar.gz")
    finally:
        connection.close()

    names = _members(archive)
    assert "library/db.sqlite-wal" not in names
    assert "library/db.sqlite-shm" not in names
    restored_db = tmp_path / "snapshot.sqlite"
    with tarfile.open(archive, "r:gz") as packaged:
        restored_db.write_bytes(packaged.extractfile("library/db.sqlite").read())
    with sqlite3.connect(restored_db) as snapshot:
        assert snapshot.execute("SELECT value FROM backup_wal_probe").fetchone()[0] == "committed-in-wal"


def test_backup_rejects_source_replaced_by_symlink_after_enumeration(tmp_path, monkeypatch):
    library = _library(tmp_path)
    victim = library / "originals" / "nested" / "originals.bin"
    outside = tmp_path / "outside-secret"
    outside.write_bytes(b"private-outside-canary")
    real_iter_payload = library_archives._iter_payload_files

    def enumerate_then_swap(path):
        entries = real_iter_payload(path)
        victim.unlink()
        try:
            victim.symlink_to(outside)
        except OSError as exc:
            pytest.skip(f"file symlinks are unavailable: {exc}")
        return entries

    monkeypatch.setattr(library_archives, "_iter_payload_files", enumerate_then_swap)
    output = tmp_path / "must-not-leak.tar.gz"
    with pytest.raises(LibraryArchiveError, match="symlink|changed"):
        backup_library(library, output)
    assert not output.exists()


def test_backup_rejects_hardlinked_source_file(tmp_path):
    library = _library(tmp_path)
    outside = tmp_path / "outside-hardlink-source"
    outside.write_bytes(b"outside")
    linked = library / "originals" / "hard-linked.bin"
    try:
        os.link(outside, linked)
    except OSError as exc:
        pytest.skip(f"hard links are unavailable: {exc}")

    with pytest.raises(LibraryArchiveError, match="private regular file"):
        backup_library(library, tmp_path / "hardlink.tar.gz")


def test_archive_inside_library_and_unknown_migration_are_rejected(tmp_path):
    library = _library(tmp_path)
    with pytest.raises(LibraryArchiveError, match="outside"):
        backup_library(library, library / "inside.tar.gz")

    conn = db.connect(library)
    try:
        conn.execute("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)", ("999_future.sql", "now"))
        conn.commit()
    finally:
        conn.close()
    with pytest.raises(LibraryArchiveError, match="known prefix"):
        backup_library(library, tmp_path / "future.tar.gz")


def test_backup_rejects_migration_ledger_that_does_not_match_schema(tmp_path):
    library = _library(tmp_path)
    with db.connect(library) as connection:
        connection.execute("DROP TABLE images")
        connection.commit()

    with pytest.raises(LibraryArchiveError, match="missing required table: images"):
        backup_library(library, tmp_path / "inconsistent-schema.tar.gz")


def test_backup_rejects_view_substituted_for_required_table(tmp_path):
    library = _library(tmp_path)
    with db.connect(library) as connection:
        connection.execute("ALTER TABLE items RENAME TO items_base")
        connection.execute("CREATE VIEW items AS SELECT * FROM items_base WHERE 0")
        connection.commit()

    with pytest.raises(LibraryArchiveError, match="missing required table: items"):
        backup_library(library, tmp_path / "view-schema.tar.gz")


def test_manifest_paths_are_canonical(tmp_path):
    library = _library(tmp_path)
    archive = backup_library(library, tmp_path / "backup.tar.gz")
    with tarfile.open(archive, "r:gz") as tar:
        manifest = json.loads(tar.extractfile("manifest.json").read())
    paths = [entry["path"] for entry in manifest["files"]]
    assert paths == sorted(paths)
    assert all(path == path.replace("\\", "/") and ".." not in Path(path).parts for path in paths)


def test_existing_output_unsafe_member_and_failed_restore_leave_state_unchanged(tmp_path):
    library = _library(tmp_path)
    archive = backup_library(library, tmp_path / "backup.tar.gz")
    with pytest.raises(LibraryArchiveError, match="already exists"):
        backup_library(library, archive)

    unsafe = tmp_path / "unsafe.tar.gz"
    with tarfile.open(unsafe, "w:gz") as tar:
        info = tarfile.TarInfo("library/../outside")
        info.size = 1
        tar.addfile(info, io.BytesIO(b"x"))
    with pytest.raises(LibraryArchiveError, match="traversal"):
        verify_backup(unsafe)

    duplicate_json = tmp_path / "duplicate-json.tar.gz"
    payload = b'{"format":"image-prompt-library","format":"image-prompt-library"}'
    with tarfile.open(duplicate_json, "w:gz") as tar:
        info = tarfile.TarInfo("manifest.json")
        info.size = len(payload)
        tar.addfile(info, io.BytesIO(payload))
    with pytest.raises(LibraryArchiveError, match="duplicate JSON key"):
        verify_backup(duplicate_json)

    sentinel = library / "originals" / "nested" / "originals.bin"
    before = sentinel.read_bytes()
    corrupted = tmp_path / "corrupt-restore.tar.gz"
    data = bytearray(archive.read_bytes())
    data[len(data) // 2] ^= 0xFF
    corrupted.write_bytes(data)
    with pytest.raises(LibraryArchiveError):
        restore_library(corrupted, library, confirm=True)
    assert sentinel.read_bytes() == before


def test_two_libraries_cannot_publish_to_the_same_output_concurrently(tmp_path, monkeypatch):
    first_library = _library(tmp_path / "first")
    second_library = _library(tmp_path / "second")
    output = tmp_path / "shared-output.tar.gz"
    entered = threading.Event()
    release = threading.Event()
    failures: list[BaseException] = []
    real_add_file = library_archives._add_file

    def slow_add_file(*args, **kwargs):
        entered.set()
        assert release.wait(timeout=10)
        return real_add_file(*args, **kwargs)

    def create_first_backup():
        try:
            backup_library(first_library, output)
        except BaseException as exc:  # captured for assertion in the test thread
            failures.append(exc)

    monkeypatch.setattr(library_archives, "_add_file", slow_add_file)
    worker = threading.Thread(target=create_first_backup)
    worker.start()
    assert entered.wait(timeout=10)
    try:
        with pytest.raises(LibraryArchiveError, match="already being created"):
            backup_library(second_library, output)
    finally:
        release.set()
        worker.join(timeout=10)

    assert not worker.is_alive()
    assert not failures
    assert verify_backup(output)["format"] == "image-prompt-library"


@pytest.mark.parametrize(
    "unsafe_name",
    (
        "/absolute",
        "C:/drive-qualified",
        "//server/share/unc",
        "../escaped",
        "library\\originals\\backslash",
        "library/originals/CON.txt",
        "library/originals/trailing-dot.",
        "library/originals/trailing-space ",
        "library/originals/control\x01.txt",
    ),
)
def test_unsafe_cross_platform_member_names_are_rejected(tmp_path, unsafe_name):
    archive = tmp_path / "unsafe-member.tar.gz"
    with tarfile.open(archive, "w:gz") as packaged:
        info = tarfile.TarInfo(unsafe_name)
        info.size = 1
        packaged.addfile(info, io.BytesIO(b"x"))
    with pytest.raises(LibraryArchiveError):
        verify_backup(archive)


@pytest.mark.parametrize("member_type", (tarfile.SYMTYPE, tarfile.LNKTYPE, tarfile.FIFOTYPE, tarfile.DIRTYPE))
def test_link_and_special_archive_members_are_rejected(tmp_path, member_type):
    archive = tmp_path / "special-member.tar.gz"
    with tarfile.open(archive, "w:gz") as packaged:
        info = tarfile.TarInfo("library/originals/unsafe")
        info.type = member_type
        info.linkname = "manifest.json"
        packaged.addfile(info)
    with pytest.raises(LibraryArchiveError, match="non-regular"):
        verify_backup(archive)


def test_case_unicode_and_file_directory_conflicts_are_rejected(tmp_path):
    cases = (
        ("library/originals/Foo.txt", "library/originals/foo.TXT"),
        ("library/originals/\u00e9.txt", "library/originals/e\u0301.txt"),
        ("library/originals/file", "library/originals/file/child"),
    )
    for index, names in enumerate(cases):
        archive = tmp_path / f"conflict-{index}.tar.gz"
        with tarfile.open(archive, "w:gz") as packaged:
            for name in names:
                info = tarfile.TarInfo(name)
                info.size = 1
                packaged.addfile(info, io.BytesIO(b"x"))
        with pytest.raises(LibraryArchiveError):
            verify_backup(archive)


def test_manifest_identity_extra_member_and_checksum_are_rejected(tmp_path):
    library = _library(tmp_path)
    archive = backup_library(library, tmp_path / "valid.tar.gz")

    wrong_identity = _rewrite_archive(
        archive,
        tmp_path / "wrong-identity.tar.gz",
        manifest_update=lambda manifest: manifest.update(format="another-product"),
    )
    with pytest.raises(LibraryArchiveError, match="format identity"):
        verify_backup(wrong_identity)

    extra_manifest_field = _rewrite_archive(
        archive,
        tmp_path / "extra-manifest-field.tar.gz",
        manifest_update=lambda manifest: manifest.update(unexpected="not-version-one"),
    )
    with pytest.raises(LibraryArchiveError, match="top-level schema"):
        verify_backup(extra_manifest_field)

    extra = _rewrite_archive(
        archive,
        tmp_path / "extra.tar.gz",
        extra={"library/originals/extra.txt": b"extra"},
    )
    with pytest.raises(LibraryArchiveError, match="exactly match"):
        verify_backup(extra)

    changed = _rewrite_archive(
        archive,
        tmp_path / "changed.tar.gz",
        replace={"library/originals/nested/originals.bin": b"changed"},
    )
    with pytest.raises(LibraryArchiveError, match="checksum/size mismatch"):
        verify_backup(changed)


def test_restore_rejects_missing_database_media_reference_before_mutation(tmp_path):
    source = _library(tmp_path / "source")
    referenced = source / "originals" / "referenced.bin"
    referenced.write_bytes(b"referenced")
    with db.connect(source) as connection:
        connection.execute(
            "INSERT INTO items(id,title,slug,created_at,updated_at) VALUES ('item','Item','item','now','now')"
        )
        connection.execute(
            "INSERT INTO images(id,item_id,original_path,created_at) VALUES ('image','item','originals/referenced.bin','now')"
        )
        connection.commit()
    archive = backup_library(source, tmp_path / "referenced.tar.gz")

    def omit_reference(manifest):
        manifest["files"] = [
            entry for entry in manifest["files"] if entry["path"] != "library/originals/referenced.bin"
        ]
        manifest["total_size"] = sum(entry["size"] for entry in manifest["files"])

    broken = _rewrite_archive(
        archive,
        tmp_path / "missing-reference.tar.gz",
        manifest_update=omit_reference,
        omit={"library/originals/referenced.bin"},
    )
    active = _library(tmp_path / "active")
    sentinel = active / "originals" / "nested" / "originals.bin"
    before = sentinel.read_bytes()
    with pytest.raises(LibraryArchiveError, match="missing or unsafe"):
        restore_library(broken, active, confirm=True)
    assert sentinel.read_bytes() == before


def test_backup_rejects_empty_mandatory_original_path(tmp_path):
    library = _library(tmp_path)
    with db.connect(library) as connection:
        connection.execute(
            "INSERT INTO items(id,title,slug,created_at,updated_at) VALUES ('item','Item','item','now','now')"
        )
        connection.execute(
            "INSERT INTO images(id,item_id,original_path,created_at) VALUES ('image','item','','now')"
        )
        connection.commit()

    with pytest.raises(LibraryArchiveError, match="original_path must reference"):
        backup_library(library, tmp_path / "invalid.tar.gz")


def test_restore_can_publish_to_a_missing_fresh_library_path(tmp_path):
    source = _library(tmp_path / "source")
    archive = backup_library(source, tmp_path / "fresh.tar.gz")
    destination = tmp_path / "fresh-install" / "library"

    restore_library(archive, destination, confirm=True)

    assert (destination / "originals" / "nested" / "originals.bin").read_bytes() == b"originals"
    assert library_archives.LAST_PRESERVED_PATH is None


def test_pending_import_requires_original_when_no_staging_path(tmp_path):
    library, draft_id, _, _ = _pending_repository_import(tmp_path)
    with db.connect(library) as connection:
        connection.execute("UPDATE import_drafts SET media=? WHERE id=?", (
            json.dumps([{"original_path": "originals/missing.png"}]), draft_id,
        ))
    with pytest.raises(library_archives.LibraryArchiveError, match="missing.png"):
        backup_library(library, tmp_path / "missing-media.tar.gz")


def test_restored_create_receipt_preserves_original_item_and_deleted_attachment(tmp_path):
    from fastapi.testclient import TestClient
    from backend.main import create_app
    from io import BytesIO
    from PIL import Image

    library = tmp_path / "source"
    c = TestClient(create_app(library_path=library))
    item_headers = {"Idempotency-Key": "27c863d0-965e-4816-a9fc-71dd7bfadf3f"}
    upload_headers = {"Idempotency-Key": "fcce4fed-579d-458b-9677-e85038939421"}
    payload = {"title": "Receipt", "prompts": [{"text": "Public fixture"}]}
    item = c.post("/api/items", headers=item_headers, json=payload).json()["id"]
    path = f"/api/items/{item}/images"
    data = BytesIO()
    Image.new("RGB", (4, 4), "red").save(data, "PNG")
    files = {"file": ("test.png", data.getvalue(), "image/png")}
    keep = c.post(path, files=files).json()["id"]
    assert c.post(path, files=files, headers=upload_headers).is_success
    assert c.put(path, json={"images": [{"id": keep}]}).is_success
    archive = backup_library(library, tmp_path / "receipts.tar.gz")
    destination = tmp_path / "restored"
    restore_library(archive, destination, confirm=True)
    restored = TestClient(create_app(library_path=destination))
    assert restored.post("/api/items", headers=item_headers, json=payload).json()["id"] == item
    assert restored.post(path, files=files, headers=upload_headers).status_code == 410
    assert restored.get("/api/items").json()["total"] == 1


def test_known_older_schema_is_migrated_only_in_staging(tmp_path):
    old_library = tmp_path / "old-library"
    _init_migration_prefix(old_library, db.MIGRATIONS[:-1])
    archive = backup_library(old_library, tmp_path / "old-schema.tar.gz")
    active = _library(tmp_path / "active")

    restore_library(archive, active, confirm=True)

    with db.connect(active) as connection:
        ledger = [row[0] for row in connection.execute("SELECT version FROM schema_migrations ORDER BY rowid")]
        tables = {row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        image_columns = {row[1] for row in connection.execute("PRAGMA table_info(images)")}
    assert ledger == db.MIGRATIONS
    assert {"generation_sets", "provider_queue_states"}.issubset(tables)
    assert {"generation_provider", "generation_model"}.issubset(image_columns)
    with db.connect(old_library) as connection:
        assert connection.execute("SELECT version FROM schema_migrations ORDER BY rowid").fetchall()[-1][0] == db.MIGRATIONS[-2]


def test_migration_012_upgrade_is_repeatable_and_preserves_baseline_media(tmp_path):
    library = tmp_path / "schema-011"
    _init_migration_prefix(library, db.MIGRATIONS[:11])
    sentinel = library / "originals" / "baseline.txt"
    sentinel.write_bytes(b"before-upgrade")
    db.init_db(library)
    db.init_db(library)
    with db.connect(library) as connection:
        ledger = [row[0] for row in connection.execute("SELECT version FROM schema_migrations ORDER BY rowid")]
        assert ledger == db.MIGRATIONS
        assert ledger.count("012_generation_creation_requests.sql") == 1
        assert connection.execute("SELECT COUNT(*) FROM generation_creation_requests").fetchone()[0] == 0
    assert sentinel.read_bytes() == b"before-upgrade"


def test_backup_restore_preserves_generation_submission_receipt(tmp_path):
    library = _library(tmp_path)
    payload = GenerationJobCreate(prompt_text="archive receipt fixture")
    request_id = "archive-receipt-012"
    original = GenerationJobRepository(library).create_job(payload, request_id=request_id)
    archive = backup_library(library, tmp_path / "with-receipt.tar.gz")
    destination = tmp_path / "restored"
    restore_library(archive, destination, confirm=True)
    replay = GenerationJobRepository(destination).create_job(payload, request_id=request_id)
    assert replay.id == original.id
    with db.connect(destination) as connection:
        assert connection.execute("SELECT COUNT(*) FROM generation_jobs").fetchone()[0] == 1
        assert connection.execute("SELECT COUNT(*) FROM generation_creation_requests").fetchone()[0] == 1


def test_handled_publish_failure_rolls_active_library_back(tmp_path, monkeypatch):
    source = _library(tmp_path / "source")
    archive = backup_library(source, tmp_path / "valid.tar.gz")
    active = _library(tmp_path / "active")
    sentinel = active / "originals" / "nested" / "originals.bin"
    sentinel.write_bytes(b"active-before-failure")
    real_replace = library_archives.os.replace
    calls = 0

    def fail_second_replace(source_path, destination_path):
        nonlocal calls
        calls += 1
        if calls == 2:
            raise OSError("injected publish failure")
        return real_replace(source_path, destination_path)

    monkeypatch.setattr(library_archives.os, "replace", fail_second_replace)
    with pytest.raises(LibraryArchiveError, match="rolled back"):
        restore_library(archive, active, confirm=True)
    assert sentinel.read_bytes() == b"active-before-failure"


def test_backup_failure_does_not_publish_partial_archive(tmp_path, monkeypatch):
    library = _library(tmp_path)
    output = tmp_path / "should-not-exist.tar.gz"

    def fail_archive_file(*args, **kwargs):
        raise OSError("injected archive failure")

    monkeypatch.setattr(library_archives, "_add_file", fail_archive_file)
    with pytest.raises(LibraryArchiveError, match="Could not write archive"):
        backup_library(library, output)
    assert not output.exists()
    assert not list(tmp_path.glob(f".{output.name}.*.tmp"))
    assert not list(tmp_path.glob(f".{output.name}.claim"))


def test_library_archive_error_cleans_private_partial_archive(tmp_path, monkeypatch):
    library = _library(tmp_path)
    output = tmp_path / "changed-source.tar.gz"

    def fail_archive_file(*args, **kwargs):
        raise LibraryArchiveError("Library file changed during backup")

    monkeypatch.setattr(library_archives, "_add_file", fail_archive_file)
    with pytest.raises(LibraryArchiveError, match="changed during backup"):
        backup_library(library, output)
    assert not output.exists()
    assert not list(tmp_path.glob(f".{output.name}.*.tmp"))
    assert not list(tmp_path.glob(f".{output.name}.claim"))


def test_backup_fails_closed_when_disk_space_cannot_be_checked(tmp_path, monkeypatch):
    library = _library(tmp_path)
    output = tmp_path / "unchecked-space.tar.gz"

    def fail_disk_usage(*args, **kwargs):
        raise OSError("injected disk usage failure")

    monkeypatch.setattr(library_archives.shutil, "disk_usage", fail_disk_usage)
    with pytest.raises(LibraryArchiveError, match="determine free disk space"):
        backup_library(library, output)
    assert not output.exists()


def test_verify_fails_before_extraction_when_temp_space_is_insufficient(tmp_path, monkeypatch):
    library = _library(tmp_path)
    archive = backup_library(library, tmp_path / "space-check.tar.gz")
    monkeypatch.setattr(
        library_archives.shutil,
        "disk_usage",
        lambda path: SimpleNamespace(total=1, used=1, free=0),
    )

    with pytest.raises(LibraryArchiveError, match="Insufficient disk space"):
        verify_backup(archive)


def test_sqlite_open_failure_is_reported_without_raw_traceback(tmp_path, monkeypatch):
    library = _library(tmp_path)

    def fail_connect(*args, **kwargs):
        raise sqlite3.OperationalError("injected SQLite open failure")

    monkeypatch.setattr(library_archives.sqlite3, "connect", fail_connect)
    with pytest.raises(LibraryArchiveError, match="Could not validate SQLite database"):
        backup_library(library, tmp_path / "sqlite-failure.tar.gz")


@pytest.mark.parametrize("offset", [-1, 0, 1])
@pytest.mark.parametrize("limit", ["MAX_MEMBER_COUNT", "MAX_TOTAL_UNCOMPRESSED_SIZE", "MAX_MANIFEST_BYTES"])
def test_backup_and_read_limits_agree_including_manifest(tmp_path, monkeypatch, limit, offset):
    library = _library(tmp_path)
    baseline = backup_library(library, tmp_path / "baseline.tar.gz")
    manifest = verify_backup(baseline)
    with tarfile.open(baseline, "r:gz") as tar:
        minimums = {
            "MAX_MEMBER_COUNT": len(tar.getmembers()),
            "MAX_TOTAL_UNCOMPRESSED_SIZE": sum(member.size for member in tar.getmembers()),
            "MAX_MANIFEST_BYTES": tar.getmember("manifest.json").size,
        }
    monkeypatch.setattr(library_archives, limit, minimums[limit] + offset)
    archive = tmp_path / "bounded.tar.gz"

    if offset < 0:
        with pytest.raises(LibraryArchiveError, match="limit"):
            verify_backup(baseline)
        with pytest.raises(LibraryArchiveError, match="limit"):
            backup_library(library, archive)
        assert not archive.exists()
    else:
        assert backup_library(library, archive) == archive
        assert verify_backup(archive)["total_size"] == manifest["total_size"]
        restore_library(archive, library, confirm=True)
        assert (library / "originals" / "nested" / "originals.bin").read_bytes() == b"originals"


def _pending_repository_import(tmp_path):
    from backend.main import create_app

    library = tmp_path / "library"
    repository = tmp_path / "repository"
    repository.mkdir()
    image = repository / "draft.png"
    Image.new("RGB", (16, 12), "indigo").save(image)
    (repository / "gallery.md").write_text(
        "# Sample prompts\n\n## Pending draft\n\n![Draft image](draft.png)\n\n"
        "```text\nA private test image\n```\n",
        encoding="utf-8",
    )
    c = TestClient(create_app(library_path=library))
    response = c.post("/api/import-drafts/repository", json={"path": str(repository)})
    assert response.status_code == 200
    draft, = response.json()["drafts"]
    assert draft["status"] == "staged"
    return library, draft["id"], draft["media"][0]["staged_path"], image.read_bytes()


def test_pending_import_media_survives_backup_and_restore(tmp_path):
    from backend.main import create_app

    library, draft_id, staged_path, original = _pending_repository_import(tmp_path)
    unrelated = (library / staged_path).with_name("private.json")
    unrelated.write_text("private unreferenced data", encoding="utf-8")
    archive = backup_library(library, tmp_path / "pending-import.tar.gz")
    assert f"library/{staged_path}" in _members(archive)
    assert f"library/{unrelated.relative_to(library).as_posix()}" not in _members(archive)

    verify_backup(archive)
    restored = restore_library(archive, tmp_path / "restored", confirm=True)
    assert (restored / staged_path).read_bytes() == original
    c = TestClient(create_app(library_path=restored))
    accepted = c.post(f"/api/import-drafts/{draft_id}/accept")
    assert accepted.status_code == 200
    item = accepted.json()["item"]
    assert len(item["images"]) == 1
    assert (restored / item["images"][0]["original_path"]).read_bytes() == original


def test_verify_rejects_legacy_archive_missing_pending_import_media(tmp_path):
    library, _, staged_path, _ = _pending_repository_import(tmp_path)
    backup = backup_library(library, tmp_path / "pending-import.tar.gz")
    member = f"library/{staged_path}"

    def omit_draft_media(manifest):
        manifest["files"] = [entry for entry in manifest["files"] if entry["path"] != member]
        manifest["total_size"] = sum(entry["size"] for entry in manifest["files"])

    broken = _rewrite_archive(
        backup, tmp_path / "missing-pending-import.tar.gz", manifest_update=omit_draft_media, omit={member}
    )
    with pytest.raises(LibraryArchiveError, match="pending import draft media.*Keep the original Library"):
        verify_backup(broken)
    with pytest.raises(LibraryArchiveError, match="pending import draft media"):
        restore_library(broken, library, confirm=True)
    assert (library / staged_path).is_file()


@pytest.mark.parametrize("unreferenced", [False, True])
def test_verify_rejects_unowned_or_mismatched_pending_import_bytes(tmp_path, unreferenced):
    library, _, staged_path, _ = _pending_repository_import(tmp_path)
    backup = backup_library(library, tmp_path / "pending-import.tar.gz")
    replacement = io.BytesIO()
    Image.new("RGB", (16, 12), "blue").save(replacement, format="PNG")
    data = replacement.getvalue()
    digest = hashlib.sha256(data).hexdigest()
    member = f"library/{staged_path}"
    if unreferenced:
        member = f"library/{Path(staged_path).parent.as_posix()}/unowned-{digest[:12]}.png"

    def replace_manifest_entry(manifest):
        manifest["files"] = [entry for entry in manifest["files"] if entry["path"] != member]
        manifest["files"].append({"path": member, "size": len(data), "sha256": digest})
        manifest["total_size"] = sum(entry["size"] for entry in manifest["files"])

    tampered = _rewrite_archive(
        backup, tmp_path / "tampered.tar.gz", manifest_update=replace_manifest_entry, replace={member: data}
    )
    message = "no pending import draft reference" if unreferenced else "mismatched pending import draft media"
    with pytest.raises(LibraryArchiveError, match=message):
        verify_backup(tampered)


def test_backup_rejects_pending_import_staging_symlink(tmp_path):
    library, _, staged_path, original = _pending_repository_import(tmp_path)
    external = tmp_path / "external.png"
    external.write_bytes(original)
    source = library / staged_path
    source.unlink()
    try:
        source.symlink_to(external)
    except (OSError, NotImplementedError) as exc:
        pytest.skip(f"file symlinks are unavailable: {exc}")

    with pytest.raises(LibraryArchiveError, match="symlink|reparse"):
        backup_library(library, tmp_path / "unsafe-staging.tar.gz")
    assert external.read_bytes() == original
