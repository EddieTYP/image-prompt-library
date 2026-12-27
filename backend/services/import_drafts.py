from __future__ import annotations

import hashlib
import json
import re
import stat
from pathlib import Path

from PIL import Image

from backend.config import LIBRARY_STORAGE_ROOTS

from backend.db import connect, init_db
from backend.repositories import ItemRepository, StoredImageInput, new_id, now
from backend.schemas import (
    ImportDraftAcceptResult,
    ImportDraftCreate,
    ImportDraftList,
    ImportDraftMedia,
    ImportDraftRecord,
    ItemCreate,
    PromptIn,
)
from backend.services.image_store import MAX_IMAGE_PIXELS, _file_sha256, media_write_lock, store_image
from backend.services.text_normalize import to_traditional


def _json_default(value):
    if hasattr(value, "model_dump"):
        return value.model_dump()
    raise TypeError(f"Object of type {type(value).__name__} is not JSON serializable")


def _to_json(value) -> str:
    return json.dumps(value, ensure_ascii=False, default=_json_default)


def _from_json(raw: str | None, fallback):
    if not raw:
        return fallback
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        return fallback


def _normalize_text(text: str) -> str:
    return re.sub(r"\s+", "", to_traditional(text).casefold())


class ImportDraftConflict(ValueError):
    pass


class ImportDraftRepository:
    def __init__(self, library_path: Path | str):
        self.library_path = Path(library_path)
        init_db(self.library_path)
        self.items = ItemRepository(self.library_path)

    def create_draft(self, payload: ImportDraftCreate) -> ImportDraftRecord:
        draft_id = new_id("drf")
        timestamp = now()
        with media_write_lock(self.library_path), connect(self.library_path) as conn:
            conn.execute("BEGIN IMMEDIATE")
            duplicate_of = self._find_duplicate(payload, conn)
            status = "duplicate" if duplicate_of else "staged"
            conn.execute(
                """
                INSERT INTO import_drafts(
                    id,status,source_type,source_name,source_url,source_ref,source_path,title,model,author,
                    suggested_cluster_name,suggested_tags,prompts,media,warnings,confidence,
                    duplicate_of_item_id,created_at,updated_at
                ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                """,
                (
                    draft_id,
                    status,
                    payload.source_type,
                    payload.source_name,
                    payload.source_url,
                    payload.source_ref,
                    payload.source_path,
                    payload.title,
                    payload.model,
                    payload.author,
                    payload.suggested_cluster_name,
                    _to_json(payload.suggested_tags),
                    _to_json(payload.prompts),
                    _to_json(payload.media),
                    _to_json(payload.warnings),
                    payload.confidence,
                    duplicate_of,
                    timestamp,
                    timestamp,
                ),
            )
            conn.commit()
        return self.get_draft(draft_id)

    def get_draft(self, draft_id: str) -> ImportDraftRecord:
        with connect(self.library_path) as conn:
            return self._get_draft(conn, draft_id)

    def _get_draft(self, conn, draft_id: str) -> ImportDraftRecord:
        row = conn.execute("SELECT * FROM import_drafts WHERE id=?", (draft_id,)).fetchone()
        if row is None:
            raise KeyError(draft_id)
        return self._record_from_row(row)

    def list_drafts(self, *, status: str | None = None, limit: int = 100, offset: int = 0) -> ImportDraftList:
        where = "WHERE status=?" if status else ""
        params: list[object] = [status] if status else []
        with connect(self.library_path) as conn:
            total = conn.execute(f"SELECT COUNT(*) FROM import_drafts {where}", params).fetchone()[0]
            rows = conn.execute(
                f"SELECT * FROM import_drafts {where} ORDER BY created_at DESC LIMIT ? OFFSET ?",
                (*params, limit, offset),
            ).fetchall()
        return ImportDraftList(drafts=[self._record_from_row(row) for row in rows], total=total, limit=limit, offset=offset)

    def accept_draft(self, draft_id: str) -> ImportDraftAcceptResult:
        with media_write_lock(self.library_path), connect(self.library_path) as conn:
            conn.execute("BEGIN IMMEDIATE")
            draft = self._get_draft(conn, draft_id)
            if draft.status == "accepted":
                raise ImportDraftConflict("Import draft has already been accepted")
            if draft.status == "duplicate" or draft.duplicate_of_item_id:
                raise ImportDraftConflict("Import draft is marked as duplicate and cannot be accepted")
            if draft.status != "staged":
                raise ImportDraftConflict("Only staged import drafts can be accepted")

            # Check every source before creating the item or publishing any new media.
            prepared = [
                checked for media in draft.media if (checked := self._prepare_media(media)) is not None
            ]
            duplicate_of = self._find_duplicate(draft, conn)
            if duplicate_of:
                conn.execute(
                    "UPDATE import_drafts SET status='duplicate', duplicate_of_item_id=?, updated_at=? WHERE id=?",
                    (duplicate_of, now(), draft_id),
                )
                conn.commit()
                raise ImportDraftConflict("Import draft is marked as duplicate and cannot be accepted")

            payload = ItemCreate(
                title=draft.title,
                model=draft.model,
                source_name=draft.source_name,
                source_url=draft.source_url,
                author=draft.author,
                cluster_name=draft.suggested_cluster_name,
                tags=draft.suggested_tags,
                prompts=draft.prompts,
            )
            item_id = self.items._insert_item(conn, payload, imported=True)
            for image, staged_path in prepared:
                if staged_path is not None:
                    image = self._store_staged_media(image, staged_path)
                self.items._insert_image(conn, item_id, image)
            timestamp = now()
            conn.execute(
                "UPDATE import_drafts SET status='accepted', accepted_item_id=?, accepted_at=?, updated_at=? WHERE id=?",
                (item_id, timestamp, timestamp, draft_id),
            )
            return ImportDraftAcceptResult(draft=self._get_draft(conn, draft_id), item=self.items._get_item(conn, item_id))

    def _prepare_media(self, media: ImportDraftMedia) -> tuple[StoredImageInput, Path | None] | None:
        effective_path = media.staged_path or media.original_path
        if not effective_path:
            return None
        if media.role not in {"result_image", "reference_image"}:
            raise ImportDraftConflict("Import draft has an invalid image role")

        relative = Path(effective_path)
        if (
            len(relative.parts) < 2
            or relative.anchor
            or any(part == ".." or ":" in part for part in relative.parts)
            or relative.parts[0] not in (LIBRARY_STORAGE_ROOTS | {"import-staging"})
        ):
            raise ImportDraftConflict("Import draft has an unsafe local image path")

        try:
            source = self.library_path.resolve()
            for part in relative.parts:
                source /= part
                info = source.lstat()
                if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
                    raise OSError("Unsafe local image path")
            if not stat.S_ISREG(info.st_mode):
                raise OSError("Local image is not a regular file")
            with Image.open(source) as image:
                if image.width * image.height > MAX_IMAGE_PIXELS:
                    raise ValueError("Local image is too large")
                image.load()
            digest = _file_sha256(source)
            if digest is None or (media.file_sha256 and digest != media.file_sha256.lower()):
                raise ValueError("Local image contents changed")
        except (OSError, ValueError, SyntaxError, Image.DecompressionBombError) as exc:
            raise ImportDraftConflict(f"Import draft has missing or invalid local image media: {relative.name}") from exc

        image = StoredImageInput(
            original_path=relative.as_posix(),
            remote_url=media.url,
            width=media.width,
            height=media.height,
            file_sha256=digest,
            role=media.role,
        )
        # Generation jobs own their temporary files and can discard them independently.
        # Verify the bytes again and publish a library-owned copy before accepting.
        copy_required = media.staged_path or relative.parts[0] in {
            "import-staging", "generation-results", "generation-references",
        }
        return image, source if copy_required else None

    def _store_staged_media(self, image: StoredImageInput, source: Path) -> StoredImageInput:
        try:
            data = source.read_bytes()
            if hashlib.sha256(data).hexdigest() != image.file_sha256:
                raise ValueError("Staged image contents changed")
            stored = store_image(self.library_path, data, source.name)
        except (OSError, ValueError, SyntaxError, Image.DecompressionBombError) as exc:
            raise ImportDraftConflict(f"Import draft could not store local image media: {source.name}") from exc
        return StoredImageInput(
            original_path=stored.original_path,
            thumb_path=stored.thumb_path,
            preview_path=stored.preview_path,
            remote_url=image.remote_url,
            width=stored.width,
            height=stored.height,
            file_sha256=stored.file_sha256,
            role=image.role,
        )

    def _find_duplicate(self, payload: ImportDraftCreate, conn) -> str | None:
        if payload.source_url:
            row = conn.execute(
                "SELECT id FROM items WHERE source_url=? AND archived=0 ORDER BY created_at LIMIT 1",
                (payload.source_url,),
            ).fetchone()
            if row:
                return row["id"]
        draft_texts = {_normalize_text(prompt.text) for prompt in payload.prompts if prompt.text.strip()}
        if not draft_texts:
            return None
        rows = conn.execute(
            """
            SELECT i.id, p.text
            FROM items i
            JOIN prompts p ON p.item_id=i.id
            WHERE i.archived=0
            ORDER BY i.created_at
            """
        )
        for row in rows:
            if _normalize_text(row["text"]) in draft_texts:
                return row["id"]
        return None

    def _record_from_row(self, row) -> ImportDraftRecord:
        data = dict(row)
        data["suggested_tags"] = [str(tag) for tag in _from_json(data.get("suggested_tags"), [])]
        data["prompts"] = [PromptIn.model_validate(prompt) for prompt in _from_json(data.get("prompts"), [])]
        data["media"] = [ImportDraftMedia.model_validate(media) for media in _from_json(data.get("media"), [])]
        data["warnings"] = [str(warning) for warning in _from_json(data.get("warnings"), [])]
        return ImportDraftRecord(**data)
