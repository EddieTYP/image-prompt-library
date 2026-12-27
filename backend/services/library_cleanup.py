from __future__ import annotations

import hashlib
import json
import os
import re
import sqlite3
import stat
import time
from contextlib import suppress
from pathlib import Path

from backend.db import connect
from backend.schemas import CleanupFileRecord, CleanupImageRecord, CleanupPreview
from backend.services.image_store import _file_sha256, media_write_lock

MEDIA_DIRS = ("originals", "thumbs", "previews")
IMAGE_PATH_COLUMNS = ("original_path", "thumb_path", "preview_path")
_TEMP_MEDIA_NAME = re.compile(r"\.[a-f0-9]{64}\.(?:png|jpe?g|webp|gif)\.[a-z0-9_]{8}\.tmp")
_TEMP_MEDIA_MIN_AGE = 24 * 60 * 60


def _is_link(path: Path) -> bool:
    info = path.lstat()
    return stat.S_ISLNK(info.st_mode) or bool(getattr(info, "st_file_attributes", 0) & 0x400)


def _file_key(path: Path) -> str | tuple[int, int]:
    try:
        info = path.stat()
    except (FileNotFoundError, NotADirectoryError):
        pass
    else:
        if info.st_ino:
            return info.st_dev, info.st_ino
    return os.path.normcase(str(path.resolve()))


def _referenced_media(conn, library_path: Path) -> tuple[set[str | tuple[int, int]], bool]:
    keys = set()
    complete = True

    def add_reference(value: str | None) -> None:
        nonlocal complete
        if value:
            try:
                keys.add(_file_key(library_path / value))
            except (OSError, RuntimeError, TypeError, ValueError):
                complete = False

    for row in conn.execute("SELECT original_path,thumb_path,preview_path FROM images"):
        for value in row:
            add_reference(value)
    for (payload,) in conn.execute("SELECT media FROM import_drafts WHERE status IN ('staged', 'duplicate')"):
        try:
            for media in json.loads(payload):
                if not isinstance(media, dict):
                    complete = False
                    continue
                add_reference(media.get("original_path"))
                add_reference(media.get("staged_path"))
        except (TypeError, ValueError):
            complete = False
    return keys, complete


class LibraryCleanupService:
    def __init__(self, library_path: Path | str):
        self.library_path = Path(library_path)
        self.library_root = self.library_path.resolve()

    def preview(self) -> CleanupPreview:
        with media_write_lock(self.library_path):
            return self._preview()

    def _preview(self) -> CleanupPreview:
        broken_records: list[CleanupImageRecord] = []
        with connect(self.library_path) as conn:
            conn.execute("BEGIN")
            referenced_paths, complete = _referenced_media(conn, self.library_path)
            rows = conn.execute("SELECT id,item_id,original_path,thumb_path,preview_path FROM images ORDER BY created_at,id").fetchall()
            for row in rows:
                broken_path = None
                broken_reason = None
                for column in IMAGE_PATH_COLUMNS:
                    rel_path = row[column]
                    if not rel_path and column != "original_path":
                        continue
                    candidate = self._safe_media_file(rel_path)
                    if candidate is None:
                        broken_path = rel_path
                        broken_reason = "unsafe_image_path"
                        break
                    if not candidate.is_file():
                        broken_path = rel_path
                        broken_reason = "missing_image_file"
                        break
                if broken_reason is not None:
                    broken_records.append(CleanupImageRecord(image_id=row["id"], item_id=row["item_id"], path=broken_path, reason=broken_reason))

        unreferenced_files: list[CleanupFileRecord] = []
        file_versions = {}
        for candidate in self._media_files() if complete else ():
            rel_path = candidate.relative_to(self.library_root).as_posix()
            if _file_key(candidate) in referenced_paths:
                continue
            try:
                info = candidate.stat()
            except FileNotFoundError:
                continue
            file_versions[rel_path] = (info.st_size, info.st_mtime_ns, info.st_ino)
            unreferenced_files.append(CleanupFileRecord(path=rel_path, bytes=info.st_size, reason="unreferenced_media_file"))

        unreferenced_files.sort(key=lambda record: record.path)
        preview = CleanupPreview(
            broken_image_records=broken_records,
            unreferenced_files=unreferenced_files,
            total_bytes=sum(record.bytes for record in unreferenced_files),
            preview_token="",
        )
        return preview.model_copy(update={"preview_token": self._preview_token(preview, file_versions)})

    def remove_unreferenced_media(self, paths: set[str]) -> None:
        """Finish an explicit image or item removal after its database commit."""
        if not paths:
            return
        # An unavailable inventory is reason to leave the bytes in place.
        with suppress(OSError, ValueError, RuntimeError, sqlite3.Error):
            with media_write_lock(self.library_path), connect(self.library_path) as conn:
                conn.execute("BEGIN IMMEDIATE")
                referenced_paths, complete = _referenced_media(conn, self.library_path)
                if not complete:
                    return
                for rel_path in sorted(paths):
                    candidate = self._safe_media_file(rel_path)
                    if candidate is not None and candidate.is_file() and _file_key(candidate) not in referenced_paths:
                        with suppress(OSError):
                            candidate.unlink()

    def maintain(self) -> None:
        cutoff = time.time() - _TEMP_MEDIA_MIN_AGE
        candidates = []
        for candidate in self._media_files(name_pattern=_TEMP_MEDIA_NAME):
            relative = candidate.relative_to(self.library_root)
            if (
                len(relative.parts) == 4
                and re.fullmatch(r"[0-9]{4}", relative.parts[1])
                and re.fullmatch(r"0[1-9]|1[0-2]", relative.parts[2])
                and candidate.stat().st_mtime < cutoff
            ):
                candidates.append(relative)
        if not candidates:
            return

        # Discovery holds no locks. Recheck the small candidate list under
        # both locks so neither file writers nor SQLite writers can reattach it.
        with media_write_lock(self.library_path, wait_seconds=0), connect(self.library_path) as conn:
            conn.execute("PRAGMA busy_timeout=0")
            conn.execute("BEGIN IMMEDIATE")
            referenced_paths, complete = _referenced_media(conn, self.library_path)
            if not complete:
                return
            for relative in candidates:
                candidate = self._safe_media_file(relative.as_posix())
                if candidate is None or not candidate.is_file() or _file_key(candidate) in referenced_paths:
                    continue
                # A crashed first write may leave the only recoverable bytes
                # in the temporary file. Require its published twin.
                destination_name = candidate.name[1:].rsplit(".", 2)[0]
                destination = self._safe_media_file(relative.with_name(destination_name).as_posix())
                if destination is None or not destination.is_file():
                    continue
                with suppress(OSError):
                    info = candidate.stat()
                    if info.st_mtime < cutoff and info.st_size == destination.stat().st_size:
                        digest = _file_sha256(candidate)
                        if digest is not None and digest == _file_sha256(destination):
                            candidate.unlink()

    def _media_files(self, *, name_pattern: re.Pattern[str] | None = None):
        for media_dir in MEDIA_DIRS:
            root = self.library_root / media_dir
            if not root.is_dir() or _is_link(root):
                continue
            for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
                directory = Path(dirpath)
                dirnames[:] = [name for name in dirnames if not _is_link(directory / name)]
                for filename in filenames:
                    if name_pattern is not None and not name_pattern.fullmatch(filename):
                        continue
                    candidate = directory / filename
                    if candidate.is_file() and not _is_link(candidate):
                        yield candidate

    def _safe_media_file(self, rel_path: str) -> Path | None:
        try:
            rel = Path(rel_path)
            if (
                len(rel.parts) < 2
                or rel.parts[0] not in MEDIA_DIRS
                or rel.anchor
                or ".." in rel.parts
            ):
                return None
            candidate = self.library_root
            for part in rel.parts:
                candidate = candidate / part
                try:
                    if _is_link(candidate):
                        return None
                except (FileNotFoundError, NotADirectoryError):
                    continue
            return candidate
        except (OSError, TypeError, ValueError):
            return None

    def _preview_token(self, preview: CleanupPreview, file_versions: dict[str, tuple[int, int, int]]) -> str:
        payload = {
            "broken_image_records": [record.model_dump() for record in preview.broken_image_records],
            "unreferenced_files": file_versions,
        }
        encoded = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
        return hashlib.sha256(encoded).hexdigest()
