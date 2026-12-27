from __future__ import annotations
import json, re, uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from hashlib import sha256
from contextlib import closing, nullcontext
from typing import Literal
from .db import connect, init_db
from .schemas import ClusterRecord, ImageRecord, ItemBatchRequest, ItemBatchResult, ItemCreate, ItemDetail, ItemImageUpdate, ItemImagesUpdate, ItemList, ItemSummary, ItemUpdate, PromptIn, PromptRecord, TagRecord
from .services.credential_safety import sanitize_structured_credentials
from .services.image_store import media_write_lock
from .services.library_cleanup import LibraryCleanupService
from .services.search_query import parse_item_search_query
from .services.text_normalize import to_traditional

TEMPLATE_TAG_NAME = "template"
_ITEM_LIST_BATCH_SIZE = 500  # Fits SQLite's older 999-variable limit.
_IMAGE_ORDER = "CASE role WHEN 'result_image' THEN 0 ELSE 1 END, sort_order, created_at, rowid"
_PROMPT_TEMPLATE_RE = re.compile(r"{{([^{}]*)}}")


def prompt_has_template_variables(text: str) -> bool:
    for match in _PROMPT_TEMPLATE_RE.finditer(text or ""):
        if match.start() > 0 and text[match.start() - 1] == "\\":
            continue
        previous_open = text.rfind("{{", 0, match.start())
        previous_close = text.rfind("}}", 0, match.start())
        if previous_open > previous_close:
            continue
        if match.group(1).strip():
            return True
    return False


def _sync_template_tag_names(tags: list[str], prompts: list[PromptIn]) -> list[str]:
    clean_tags = [tag.strip() for tag in tags if tag and tag.strip() and tag.strip() != TEMPLATE_TAG_NAME]
    if any(prompt_has_template_variables(prompt.text) for prompt in prompts):
        clean_tags.append(TEMPLATE_TAG_NAME)
    return list(dict.fromkeys(clean_tags))


def now() -> str:
    return datetime.now(timezone.utc).isoformat()

class ItemVersionMismatch(Exception):
    pass


def item_etag(item: ItemDetail) -> str:
    return f'"{sha256(item.model_dump_json().encode("utf-8")).hexdigest()}"'


def check_item_version(current: ItemDetail, if_match: str | None) -> None:
    if if_match is None:
        return
    expected = if_match.strip()
    if expected == "*":
        return
    entity_tag = r'(?:W/)?"[^"\x00-\x20\x7f]*"'
    if not re.fullmatch(rf'{entity_tag}(?:\s*,\s*{entity_tag})*', expected) or item_etag(current) not in re.findall(entity_tag, expected):
        raise ItemVersionMismatch(current.id)


def new_id(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex[:16]}"

def slugify(text: str) -> str:
    slug = re.sub(r"[^a-zA-Z0-9\u4e00-\u9fff]+", "-", text.strip().lower()).strip("-")
    return slug or uuid.uuid4().hex[:8]

@dataclass(frozen=True)
class WriteReceipt:
    # An attachment can be reclassified or removed by another tab. Keep the
    # original request identity independent from mutable item and image rows.
    request_id: str
    payload_hash: str

    @classmethod
    def for_request(cls, key: uuid.UUID | None, operation: str, *parts):
        if key is None:
            return None
        payload = json.dumps([operation, *parts], sort_keys=True, separators=(",", ":")).encode("utf-8")
        return cls(str(key), sha256(payload).hexdigest())

    def result(self, conn) -> str | None:
        row = conn.execute(
            "SELECT payload_hash, result_id FROM item_write_receipts WHERE request_id=?", (self.request_id,)
        ).fetchone()
        if not row:
            return None
        if row["payload_hash"] != self.payload_hash:
            raise ItemWriteConflict("Idempotency-Key was used for a different request")
        return row["result_id"]

    def record(self, conn, result_id: str) -> None:
        conn.execute(
            "INSERT INTO item_write_receipts(request_id, payload_hash, result_id, created_at) VALUES(?,?,?,?)",
            (self.request_id, self.payload_hash, result_id, now()),
        )


class ItemWriteConflict(Exception):
    pass


class ItemWriteRemoved(Exception):
    pass


@dataclass
class StoredImageInput:
    original_path: str
    thumb_path: str | None = None
    preview_path: str | None = None
    remote_url: str | None = None
    width: int | None = None
    height: int | None = None
    file_sha256: str | None = None
    generation_provider: str | None = None
    generation_model: str | None = None
    role: str = "result_image"

class ItemRepository:
    def __init__(self, library_path: Path | str):
        self.library_path = Path(library_path)
        init_db(self.library_path)

    def _unique_slug(self, conn, base: str, current_id: str | None = None) -> str:
        slug = slugify(base)
        candidate = slug
        i = 2
        while True:
            row = conn.execute("SELECT id FROM items WHERE slug=?", (candidate,)).fetchone()
            if not row or row["id"] == current_id:
                return candidate
            candidate = f"{slug}-{i}"
            i += 1

    def ensure_cluster(self, conn, name: str | None, cluster_id: str | None = None):
        if cluster_id:
            if not conn.execute("SELECT id FROM clusters WHERE id=?", (cluster_id,)).fetchone():
                raise ValueError("Cluster not found")
            return cluster_id
        if not name:
            return None
        existing = conn.execute("SELECT id FROM clusters WHERE name=?", (name,)).fetchone()
        if existing:
            return existing["id"]
        cid = new_id("clu")
        ts = now()
        conn.execute("INSERT INTO clusters(id,name,created_at,updated_at) VALUES(?,?,?,?)", (cid, name, ts, ts))
        return cid

    def update_cluster_names(self, cluster_id: str | None, names: dict[str, str] | None) -> None:
        if not cluster_id or not names:
            return
        clean = {str(key): str(value).strip() for key, value in names.items() if str(value).strip()}
        if not clean:
            return
        with connect(self.library_path) as conn:
            conn.execute("UPDATE clusters SET names=?, updated_at=? WHERE id=?", (json.dumps(clean, ensure_ascii=False), now(), cluster_id))
            conn.commit()

    def _cluster_names_from_row(self, row) -> dict[str, str]:
        raw = row["cluster_names"] if "cluster_names" in row.keys() else row["names"] if "names" in row.keys() else None
        if isinstance(raw, str) and raw.strip():
            try:
                parsed = json.loads(raw)
                if isinstance(parsed, dict):
                    return {str(key): str(value) for key, value in parsed.items() if str(value).strip()}
            except json.JSONDecodeError:
                return {}
        return {}

    def ensure_tag(self, conn, name: str, kind: str = "general") -> str:
        clean = name.strip()
        row = conn.execute("SELECT id FROM tags WHERE name=?", (clean,)).fetchone()
        if row:
            return row["id"]
        tid = new_id("tag")
        conn.execute("INSERT INTO tags(id,name,kind,created_at) VALUES(?,?,?,?)", (tid, clean, kind, now()))
        return tid

    def delete_empty_clusters(self, conn):
        conn.execute("""
            DELETE FROM clusters
            WHERE NOT EXISTS (SELECT 1 FROM items WHERE items.cluster_id = clusters.id)
        """)

    def _normalized_prompts(
        self, prompts: list[PromptIn], *, strict_original: bool = False, derive_traditional: bool = True,
    ) -> list[PromptIn]:
        normalized = list(prompts)
        languages = {p.language for p in normalized}
        if strict_original:
            self._validate_explicit_original(normalized)
        zh_hans = next((p for p in normalized if p.language == "zh_hans" and p.text.strip()), None)
        if derive_traditional and zh_hans and "zh_hant" not in languages:
            provenance = {
                "kind": "conversion",
                "source_language": zh_hans.language,
                "derived_from": zh_hans.language,
                "method": "opencc-s2t",
            }
            normalized.insert(0, PromptIn(
                language="zh_hant",
                text=to_traditional(zh_hans.text),
                is_primary=zh_hans.is_primary,
                is_original=False,
                provenance=provenance,
            ))
            if zh_hans.is_primary:
                zh_hans.is_primary = False
        return self._with_single_original(normalized)

    def _validate_explicit_original(self, prompts: list[PromptIn]) -> None:
        usable = [prompt for prompt in prompts if prompt.text.strip()]
        has_explicit_provenance = any(bool(prompt.provenance) for prompt in usable)
        has_explicit_original_marker = any("is_original" in getattr(prompt, "model_fields_set", set()) for prompt in usable)
        if not (has_explicit_provenance or has_explicit_original_marker):
            return
        if sum(1 for prompt in usable if prompt.is_original) != 1:
            raise ValueError("Exactly one prompt must be marked as source/original")

    def _with_single_original(self, prompts: list[PromptIn]) -> list[PromptIn]:
        usable = [prompt for prompt in prompts if prompt.text.strip()]
        if not usable:
            return prompts
        originals = [prompt for prompt in usable if prompt.is_original]
        source_language = (originals[0] if originals else next((p for p in usable if p.is_primary), usable[0])).language
        original_assigned = False
        for prompt in usable:
            is_original = bool(prompt.is_original and prompt.language == source_language and not original_assigned)
            if not originals and prompt.language == source_language and not original_assigned:
                is_original = True
            prompt.is_original = is_original
            if is_original:
                original_assigned = True
                prompt.provenance = {
                    **({} if not prompt.provenance else prompt.provenance),
                    "kind": prompt.provenance.get("kind") or "manual",
                    "source_language": prompt.provenance.get("source_language") or prompt.language,
                    "derived_from": prompt.provenance.get("derived_from"),
                    "method": prompt.provenance.get("method"),
                }
            else:
                prompt.provenance = {
                    **({} if not prompt.provenance else prompt.provenance),
                    "kind": prompt.provenance.get("kind") or "manual",
                    "source_language": prompt.provenance.get("source_language") or source_language,
                    "derived_from": prompt.provenance.get("derived_from") or source_language,
                    "method": prompt.provenance.get("method"),
                }
        return prompts

    def _insert_prompt(self, conn, item_id: str, prompt: PromptIn, is_primary: bool, timestamp: str) -> None:
        conn.execute(
            """INSERT INTO prompts(id,item_id,language,text,is_primary,is_original,provenance,created_at,updated_at)
                VALUES(?,?,?,?,?,?,?,?,?)""",
            (
                new_id("prm"),
                item_id,
                prompt.language,
                prompt.text,
                int(is_primary),
                int(prompt.is_original),
                json.dumps(
                    sanitize_structured_credentials(prompt.provenance or {}, redact_image_data=True),
                    ensure_ascii=False,
                ),
                timestamp,
                timestamp,
            ),
        )

    def create_item(
        self, payload: ItemCreate, imported: bool = False, forced_id: str | None = None, *, request_id: uuid.UUID | None = None
    ) -> ItemDetail:
        receipt = WriteReceipt.for_request(request_id, "create", payload.model_dump(mode="json")) if request_id else None
        with connect(self.library_path) as conn:
            conn.execute("BEGIN IMMEDIATE")
            previous = receipt.result(conn) if receipt else None
            if previous:
                try:
                    return self._get_item(conn, previous)
                except KeyError as exc:
                    raise ItemWriteRemoved("The original item was deleted") from exc
            iid = self._insert_item(conn, payload, imported=imported, forced_id=forced_id)
            if receipt:
                receipt.record(conn, iid)
            detail = self._get_item(conn, iid)
            conn.commit()
        return detail

    def _insert_item(
        self, conn, payload: ItemCreate, *, imported: bool = False,
        forced_id: str | None = None, derive_traditional: bool = True,
    ) -> str:
        iid = forced_id or new_id("itm")
        ts = now()
        cluster_id = self.ensure_cluster(conn, payload.cluster_name, payload.cluster_id)
        slug = self._unique_slug(conn, payload.slug or payload.title)
        conn.execute("""INSERT INTO items(id,title,slug,model,media_type,source_name,source_url,author,cluster_id,rating,favorite,archived,notes,created_at,updated_at,imported_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            (iid, payload.title, slug, payload.model, payload.media_type, payload.source_name, payload.source_url, payload.author, cluster_id, payload.rating, int(payload.favorite), int(payload.archived), payload.notes, ts, ts, ts if imported else None))
        normalized_prompts = self._normalized_prompts(
            payload.prompts, strict_original=not imported, derive_traditional=derive_traditional,
        )
        for idx, prompt in enumerate(normalized_prompts):
            self._insert_prompt(conn, iid, prompt, prompt.is_primary or idx == 0, ts)
        for tag in _sync_template_tag_names(payload.tags, normalized_prompts):
            if tag.strip():
                tid = self.ensure_tag(conn, tag)
                conn.execute("INSERT OR IGNORE INTO item_tags(item_id,tag_id) VALUES(?,?)", (iid, tid))
        self.rebuild_search(conn, iid)
        return iid


    def update_item(
        self, item_id: str, payload: ItemUpdate, if_match: str | None = None, *,
        tag_action: Literal["add_tags", "remove_tags"] | None = None,
        expected_updated_at: str | None = None,
    ) -> ItemDetail:
        data = payload.model_dump(exclude_unset=True)
        scalar = {k:v for k,v in data.items() if k in {"title","model","source_name","source_url","author","rating","notes"}}
        media_lock = media_write_lock(self.library_path) if payload.images is not None else nullcontext()
        with media_lock, connect(self.library_path) as conn:
            conn.execute("BEGIN IMMEDIATE")
            existing_item = conn.execute("SELECT cluster_id, updated_at FROM items WHERE id=?", (item_id,)).fetchone()
            if existing_item is None:
                raise KeyError(item_id)
            if expected_updated_at is not None and existing_item["updated_at"] != expected_updated_at:
                raise ItemVersionMismatch(item_id)
            if if_match is not None:
                check_item_version(self._get_item(conn, item_id), if_match)
            previous_cluster_id = existing_item["cluster_id"]
            if "cluster_name" in data or "cluster_id" in data:
                scalar["cluster_id"] = self.ensure_cluster(conn, data.get("cluster_name"), data.get("cluster_id"))
            for bool_key in ("favorite","archived"):
                if bool_key in data: scalar[bool_key] = int(data[bool_key])
            if scalar or payload.prompts is not None or payload.tags is not None:
                scalar["updated_at"] = now()
                sets = ", ".join(f"{k}=?" for k in scalar)
                conn.execute(f"UPDATE items SET {sets} WHERE id=?", (*scalar.values(), item_id))
            prompts_for_template_tag = None
            if "prompts" in data and data["prompts"] is not None:
                raw_prompts = [PromptIn.model_validate(prompt) if isinstance(prompt, dict) else prompt for prompt in (payload.prompts or [])]
                # Convert on first entry only. Replacing an existing Chinese
                # prompt set must not undo an explicit removal of Traditional.
                existing_chinese = conn.execute(
                    "SELECT 1 FROM prompts WHERE item_id=? AND language IN ('zh_hans','zh_hant') LIMIT 1",
                    (item_id,),
                ).fetchone()
                prompts_for_template_tag = self._normalized_prompts(
                    raw_prompts, strict_original=True, derive_traditional=not existing_chinese,
                )
            if prompts_for_template_tag is None:
                prompts_for_template_tag = self._prompts(conn, item_id)
            if "tags" in data and data["tags"] is not None:
                tags = data["tags"]
                if tag_action:
                    # Read under the write reservation so another tab's prior save is included.
                    existing = [tag.name for tag in self._tags(conn, item_id)]
                    if tag_action == "add_tags":
                        tags = [*existing, *tags]
                    else:
                        remove = set(tags)
                        tags = [tag for tag in existing if tag not in remove]
                conn.execute("DELETE FROM item_tags WHERE item_id=?", (item_id,))
                for tag in _sync_template_tag_names(tags, prompts_for_template_tag):
                    if tag.strip():
                        conn.execute("INSERT OR IGNORE INTO item_tags(item_id,tag_id) VALUES(?,?)", (item_id, self.ensure_tag(conn, tag)))
            elif "prompts" in data and data["prompts"] is not None:
                existing_tags = [row["name"] for row in conn.execute("SELECT t.name FROM tags t JOIN item_tags it ON it.tag_id=t.id WHERE it.item_id=?", (item_id,)).fetchall()]
                conn.execute("DELETE FROM item_tags WHERE item_id=?", (item_id,))
                for tag in _sync_template_tag_names(existing_tags, prompts_for_template_tag):
                    conn.execute("INSERT OR IGNORE INTO item_tags(item_id,tag_id) VALUES(?,?)", (item_id, self.ensure_tag(conn, tag)))
            if "prompts" in data and data["prompts"] is not None:
                conn.execute("DELETE FROM prompts WHERE item_id=?", (item_id,))
                ts = now()
                for idx, prompt in enumerate(prompts_for_template_tag):
                    self._insert_prompt(conn, item_id, prompt, prompt.is_primary or idx == 0, ts)
            self.rebuild_search(conn, item_id)
            if "cluster_id" in scalar and scalar["cluster_id"] != previous_cluster_id:
                self.delete_empty_clusters(conn)
            unused_images = self._update_images(conn, item_id, payload.images) if payload.images is not None else set()
            detail = self._get_item(conn, item_id)
            conn.commit()
            if unused_images:
                LibraryCleanupService(self.library_path).remove_unreferenced_media(unused_images)
        return detail

    def batch_items(self, payload: ItemBatchRequest) -> ItemBatchResult:
        tags = [tag.strip() for tag in payload.tags or [] if tag and tag.strip()]
        if payload.action in {"add_tags", "remove_tags"} and not tags:
            raise ValueError("Tags are required for tag batch actions")
        if payload.action == "move_collection" and not (payload.cluster_id or payload.cluster_name):
            raise ValueError("cluster_id or cluster_name is required")

        changed: list[str] = []
        errors: dict[str, str] = {}
        for item_id in payload.item_ids:
            try:
                expected = None
                if payload.expected_updated_at is not None and payload.action in {"delete", "move_collection"}:
                    expected = payload.expected_updated_at.get(item_id)
                    if not expected:
                        raise ItemVersionMismatch(item_id)
                if payload.action == "delete":
                    self.delete_item(item_id, expected_updated_at=expected)
                elif payload.action == "archive":
                    self.update_item(item_id, ItemUpdate(archived=True))
                elif payload.action == "unarchive":
                    self.update_item(item_id, ItemUpdate(archived=False))
                elif payload.action == "favorite":
                    self.update_item(item_id, ItemUpdate(favorite=True))
                elif payload.action == "unfavorite":
                    self.update_item(item_id, ItemUpdate(favorite=False))
                elif payload.action in {"add_tags", "remove_tags"}:
                    self.update_item(item_id, ItemUpdate(tags=tags), tag_action=payload.action)
                elif payload.action == "move_collection":
                    self.update_item(
                        item_id, ItemUpdate(cluster_id=payload.cluster_id, cluster_name=payload.cluster_name),
                        expected_updated_at=expected,
                    )
                changed.append(item_id)
            except ItemVersionMismatch:
                errors[item_id] = "Item has changed"
            except KeyError:
                errors[item_id] = "Item not found"
        return ItemBatchResult(
            requested=len(payload.item_ids),
            changed=len(changed),
            skipped=0,
            failed=len(errors),
            item_ids=changed,
            errors=errors,
        )

    def set_archived(self, item_id: str, archived: bool=True) -> ItemDetail:
        return self.update_item(item_id, ItemUpdate(archived=archived))

    def delete_item(
        self, item_id: str, *, if_match: str | None = None, expected_updated_at: str | None = None,
    ) -> ItemDetail:
        with media_write_lock(self.library_path), connect(self.library_path) as conn:
            conn.execute("BEGIN IMMEDIATE")
            detail = self._get_item(conn, item_id)
            check_item_version(detail, if_match)
            if expected_updated_at is not None and detail.updated_at != expected_updated_at:
                raise ItemVersionMismatch(item_id)
            candidate_paths = {
                path
                for image in detail.images
                for path in (image.original_path, image.thumb_path, image.preview_path)
                if path
            }
            self._delete_item(conn, item_id)
            conn.commit()
            LibraryCleanupService(self.library_path).remove_unreferenced_media(candidate_paths)
        return detail

    def _delete_item(self, conn, item_id: str) -> None:
        """Remove a checked item under the caller's media lock and write transaction."""
        conn.execute("DELETE FROM item_search WHERE item_id=?", (item_id,))
        conn.execute("DELETE FROM items WHERE id=?", (item_id,))
        self.delete_empty_clusters(conn)

    def toggle_favorite(self, item_id: str) -> ItemDetail:
        with connect(self.library_path) as conn:
            conn.execute("BEGIN IMMEDIATE")
            conn.execute("UPDATE items SET favorite=NOT favorite, updated_at=? WHERE id=?", (now(), item_id))
            detail = self._get_item(conn, item_id)
            conn.commit()
        return detail

    @staticmethod
    def _previous_upload(conn, receipt: WriteReceipt) -> ImageRecord | None:
        image_id = receipt.result(conn)
        if image_id is None:
            return None
        row = conn.execute("SELECT * FROM images WHERE id=?", (image_id,)).fetchone()
        if row is None:
            raise ItemWriteRemoved("The uploaded image was removed")
        return ImageRecord(**dict(row))

    def previous_upload(self, receipt: WriteReceipt) -> ImageRecord | None:
        with connect(self.library_path) as conn:
            return self._previous_upload(conn, receipt)

    def add_image(self, item_id: str, image: StoredImageInput, *, receipt: WriteReceipt | None = None) -> ImageRecord:
        with media_write_lock(self.library_path), connect(self.library_path) as conn:
            conn.execute("BEGIN IMMEDIATE")
            if conn.execute("SELECT 1 FROM items WHERE id=?", (item_id,)).fetchone() is None:
                raise KeyError(item_id)
            if receipt:
                previous = self._previous_upload(conn, receipt)
                if previous:
                    return previous
            record = self._append_image(conn, item_id, image)
            if receipt:
                receipt.record(conn, record.id)
            conn.commit()
        return record

    def _append_image(self, conn, item_id: str, image: StoredImageInput) -> ImageRecord:
        """Append to an existing item in the caller's media lock and transaction."""
        iid = self._insert_image(conn, item_id, image)
        record = ImageRecord(**dict(conn.execute("SELECT * FROM images WHERE id=?", (iid,)).fetchone()))
        # Batch selection snapshots must also notice a non-cover upload.
        conn.execute("UPDATE items SET updated_at=? WHERE id=?", (record.created_at, item_id))
        return record

    def _insert_image(self, conn, item_id: str, image: StoredImageInput) -> str:
        if image.role not in {"result_image", "reference_image"}:
            raise ValueError("Invalid image role")
        iid = new_id("img")
        ts = now()
        order = conn.execute("SELECT COALESCE(MAX(sort_order),-1)+1 FROM images WHERE item_id=?", (item_id,)).fetchone()[0]
        conn.execute("""INSERT INTO images(id,item_id,original_path,thumb_path,preview_path,remote_url,width,height,file_sha256,generation_provider,generation_model,role,sort_order,created_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)""", (iid,item_id,image.original_path,image.thumb_path,image.preview_path,image.remote_url,image.width,image.height,image.file_sha256,image.generation_provider,image.generation_model,image.role,order,ts))
        return iid

    def _cluster_from_row(self, row) -> ClusterRecord | None:
        if not row or not row["cluster_id"]: return None
        return ClusterRecord(id=row["cluster_id"], name=row["cluster_name"], names=self._cluster_names_from_row(row), description=row["cluster_description"], sort_order=row["cluster_sort_order"] or 0)

    def _image_by_id(self, image_id: str) -> ImageRecord:
        with connect(self.library_path) as conn:
            row = conn.execute("SELECT * FROM images WHERE id=?", (image_id,)).fetchone()
            if row is None:
                raise KeyError(image_id)
            return ImageRecord(**dict(row))

    def get_image(self, image_id: str) -> ImageRecord:
        return self._image_by_id(image_id)

    def update_images(self, item_id: str, payload: ItemImagesUpdate, if_match: str | None = None) -> ItemDetail:
        return self.update_item(item_id, ItemUpdate(images=payload.images), if_match)

    def _update_images(self, conn, item_id: str, images: list[ItemImageUpdate]) -> set[str]:
        image_ids = [image.id for image in images]
        image_id_set = set(image_ids)
        if len(image_ids) != len(image_id_set):
            raise ValueError("Image ids must be unique")
        if not any(image.role == "result_image" for image in images):
            raise ValueError("An item must keep at least one result image")

        rows = conn.execute("SELECT * FROM images WHERE item_id=?", (item_id,)).fetchall()
        existing_by_id = {row["id"]: row for row in rows}
        unknown_ids = image_id_set - set(existing_by_id)
        if unknown_ids:
            raise ValueError("Image does not belong to this item")

        removed_rows = [row for image_id, row in existing_by_id.items() if image_id not in image_id_set]
        for sort_order, image in enumerate(images):
            conn.execute(
                "UPDATE images SET role=?, sort_order=? WHERE id=? AND item_id=?",
                (image.role, sort_order, image.id, item_id),
            )
        if removed_rows:
            conn.executemany(
                "DELETE FROM images WHERE id=? AND item_id=?",
                [(row["id"], item_id) for row in removed_rows],
            )
        conn.execute("UPDATE items SET updated_at=? WHERE id=?", (now(), item_id))

        candidate_paths = {
            path
            for row in removed_rows
            for path in (row["original_path"], row["thumb_path"], row["preview_path"])
            if path
        }
        still_used = {
            path
            for path in candidate_paths
            if conn.execute(
                """SELECT 1 FROM images
                   WHERE original_path=? OR thumb_path=? OR preview_path=?
                   LIMIT 1""",
                (path, path, path),
            ).fetchone() is not None
        }
        return candidate_paths - still_used

    def _tags(self, conn, item_id: str) -> list[TagRecord]:
        rows = conn.execute("SELECT t.id,t.name,t.kind,0 as count FROM tags t JOIN item_tags it ON it.tag_id=t.id WHERE it.item_id=? ORDER BY t.name", (item_id,)).fetchall()
        return [TagRecord(**dict(r)) for r in rows]

    def _prompts(self, conn, item_id: str) -> list[PromptRecord]:
        rows = conn.execute("SELECT * FROM prompts WHERE item_id=? ORDER BY is_primary DESC, created_at, rowid", (item_id,))
        return [self._prompt_from_row(row) for row in rows]

    def _prompt_from_row(self, row) -> PromptRecord:
        data = dict(row)
        provenance = data.get("provenance")
        if isinstance(provenance, str) and provenance.strip():
            try:
                data["provenance"] = sanitize_structured_credentials(
                    json.loads(provenance),
                    redact_image_data=True,
                )
            except json.JSONDecodeError:
                data["provenance"] = {}
        else:
            data["provenance"] = {}
        data["is_primary"] = bool(data.get("is_primary"))
        data["is_original"] = bool(data.get("is_original"))
        return PromptRecord(**data)

    def _images(self, conn, item_id: str) -> list[ImageRecord]:
        rows = conn.execute(f"SELECT * FROM images WHERE item_id=? ORDER BY {_IMAGE_ORDER}", (item_id,))
        return [ImageRecord(**dict(row)) for row in rows]

    def _summary_from_row(self, conn, row, images: list[ImageRecord] | None = None) -> ItemSummary:
        prompts = self._prompts(conn, row["id"])
        if images is None:
            images = self._images(conn, row["id"])
        return self._item_summary(row, self._tags(conn, row["id"]), prompts, images[0] if images else None)

    def _item_summary(
        self, row, tags: list[TagRecord], prompts: list[PromptRecord], first_image: ImageRecord | None
    ) -> ItemSummary:
        return ItemSummary(
            id=row["id"],
            title=row["title"],
            slug=row["slug"],
            model=row["model"],
            source_name=row["source_name"],
            source_url=row["source_url"],
            cluster=self._cluster_from_row(row),
            tags=tags,
            prompts=prompts,
            prompt_snippet=prompts[0].text[:220] if prompts else None,
            first_image=first_image,
            rating=row["rating"],
            favorite=bool(row["favorite"]),
            archived=bool(row["archived"]),
            updated_at=row["updated_at"],
            created_at=row["created_at"],
        )

    def _list_summaries(self, conn, rows) -> list[ItemSummary]:
        items = []
        for start in range(0, len(rows), _ITEM_LIST_BATCH_SIZE):
            batch = rows[start:start + _ITEM_LIST_BATCH_SIZE]
            item_ids = tuple(row["id"] for row in batch)
            placeholders = ",".join("?" for _ in item_ids)

            tags: dict[str, list[TagRecord]] = {}
            for row in conn.execute(
                f"""SELECT it.item_id,t.id,t.name,t.kind,0 AS count
                    FROM item_tags it JOIN tags t ON t.id=it.tag_id
                    WHERE it.item_id IN ({placeholders}) ORDER BY it.item_id, t.name""",
                item_ids,
            ):
                tags.setdefault(row["item_id"], []).append(
                    TagRecord(id=row["id"], name=row["name"], kind=row["kind"], count=row["count"])
                )

            prompts: dict[str, list[PromptRecord]] = {}
            for row in conn.execute(
                f"""SELECT * FROM prompts WHERE item_id IN ({placeholders})
                    ORDER BY item_id, is_primary DESC, created_at, rowid""",
                item_ids,
            ):
                prompts.setdefault(row["item_id"], []).append(self._prompt_from_row(row))

            first_images = {
                row["item_id"]: ImageRecord(**dict(row))
                for row in conn.execute(
                    f"""SELECT cover.* FROM items i JOIN images cover ON cover.rowid=(
                            SELECT rowid FROM images WHERE item_id=i.id ORDER BY {_IMAGE_ORDER} LIMIT 1
                        )
                        WHERE i.id IN ({placeholders})""",
                    item_ids,
                )
            }
            for row in batch:
                item_id = row["id"]
                items.append(self._item_summary(
                    row, tags.get(item_id, []), prompts.get(item_id, []), first_images.get(item_id),
                ))
        return items

    def get_item(self, item_id: str) -> ItemDetail:
        with closing(connect(self.library_path)) as conn, conn:
            conn.execute("BEGIN")
            return self._get_item(conn, item_id)

    def _get_item(self, conn, item_id: str) -> ItemDetail:
        row = conn.execute("""SELECT i.*, c.id cluster_id, c.name cluster_name, c.names cluster_names, c.description cluster_description, c.sort_order cluster_sort_order FROM items i LEFT JOIN clusters c ON c.id=i.cluster_id WHERE i.id=?""", (item_id,)).fetchone()
        if not row: raise KeyError(item_id)
        images = self._images(conn, item_id)
        # Snapshot the cover before adding per-version provenance below.
        summary = self._summary_from_row(conn, row, images).model_dump()
        # Resolve provenance by accepted image, not source item: edits and
        # results saved as a new card need not share the original prompt.
        jobs = conn.execute("""SELECT j.id, j.accepted_image_id, j.prompt_text, j.edited_prompt_text
            FROM generation_jobs j JOIN images img ON img.id=j.accepted_image_id
            WHERE img.item_id=? AND j.status='accepted'
            ORDER BY j.accepted_at DESC, j.id DESC""", (item_id,)).fetchall()
        by_image = {}
        for job in jobs:
            by_image.setdefault(job["accepted_image_id"], job)
        for image in images:
            job = by_image.get(image.id)
            if job is not None:
                image.generation_job_id = job["id"]
                image.generation_prompt_text = sanitize_structured_credentials({
                    "text": job["edited_prompt_text"] or job["prompt_text"],
                })["text"]
        return ItemDetail(**summary, images=images, notes=row["notes"], author=row["author"])

    def _date_filter_window(self, value: str) -> tuple[str, str | None]:
        current = datetime.now(timezone.utc)
        today = current.replace(hour=0, minute=0, second=0, microsecond=0)
        if value == "today":
            return today.isoformat(), None
        if value == "yesterday":
            return (today - timedelta(days=1)).isoformat(), today.isoformat()
        days = 7 if value == "7d" else 30
        return (current - timedelta(days=days)).isoformat(), None

    def list_items(self, q: str | None=None, cluster: str | None=None, tag: str | None=None, favorite: bool | None=None, archived: bool | None=False, sort: str="updated_desc", limit: int=100, offset: int=0) -> ItemList:
        parsed_query = parse_item_search_query(q or "")
        if parsed_query.archived is not None:
            archived = parsed_query.archived
        where=[]; params=[]
        if archived is not None: where.append("i.archived=?"); params.append(int(archived))
        if cluster: where.append("(i.cluster_id=? OR c.name=?)"); params += [cluster, cluster]
        if tag: where.append("EXISTS (SELECT 1 FROM item_tags it JOIN tags t ON t.id=it.tag_id WHERE it.item_id=i.id AND (t.id=? OR t.name=?))"); params += [tag, tag]
        if favorite is not None: where.append("i.favorite=?"); params.append(int(favorite))
        if parsed_query.favorite is not None: where.append("i.favorite=?"); params.append(int(parsed_query.favorite))
        if parsed_query.created:
            start, end = self._date_filter_window(parsed_query.created)
            where.append("i.created_at>=?"); params.append(start)
            if end: where.append("i.created_at<?"); params.append(end)
        if parsed_query.updated:
            start, end = self._date_filter_window(parsed_query.updated)
            where.append("i.updated_at>=?"); params.append(start)
            if end: where.append("i.updated_at<?"); params.append(end)
        for tag_filter in parsed_query.tags:
            where.append("EXISTS (SELECT 1 FROM item_tags it JOIN tags t ON t.id=it.tag_id WHERE it.item_id=i.id AND t.name LIKE ?)")
            params.append(f"%{tag_filter}%")
        for collection_filter in parsed_query.collections:
            where.append("c.name LIKE ?")
            params.append(f"%{collection_filter}%")
        for model_filter in parsed_query.models:
            where.append("i.model LIKE ?")
            params.append(f"%{model_filter}%")
        for source_filter in parsed_query.sources:
            where.append("(i.source_name LIKE ? OR i.source_url LIKE ?)")
            params += [f"%{source_filter}%", f"%{source_filter}%"]
        for has_filter in parsed_query.has:
            if has_filter == "image":
                where.append("EXISTS (SELECT 1 FROM images img WHERE img.item_id=i.id)")
            elif has_filter == "result":
                where.append("EXISTS (SELECT 1 FROM images img WHERE img.item_id=i.id AND img.role='result_image')")
            elif has_filter == "reference":
                where.append("EXISTS (SELECT 1 FROM images img WHERE img.item_id=i.id AND img.role='reference_image')")
            elif has_filter == "prompt":
                where.append("EXISTS (SELECT 1 FROM prompts p WHERE p.item_id=i.id AND p.text!='')")
        if parsed_query.keyword:
            tokens = re.findall(r"[\w\u4e00-\u9fff]+", parsed_query.keyword)
            like = f"%{parsed_query.keyword}%"
            # Prefix matches also include indexed source information. The fallback
            # covers literal infixes and old entries without multiplying prompts by tags.
            matches = []
            if tokens:
                matches.append("i.id IN (SELECT item_id FROM item_search WHERE item_search MATCH ?)")
                params.append(" ".join(part + "*" for part in tokens))
            matches.extend([
                "i.title LIKE ?", "i.notes LIKE ?", "c.name LIKE ?",
                "EXISTS (SELECT 1 FROM prompts p WHERE p.item_id=i.id AND p.text LIKE ?)",
                """EXISTS (SELECT 1 FROM item_tags it WHERE it.item_id=i.id
                          AND it.tag_id IN (SELECT id FROM tags WHERE name LIKE ?))""",
            ])
            where.append("(" + " OR ".join(matches) + ")")
            params.extend([like] * 5)
        where_sql = "WHERE " + " AND ".join(where) if where else ""
        order = {"created_desc":"i.created_at DESC", "created_asc":"i.created_at ASC", "title_asc":"i.title COLLATE NOCASE ASC", "title_desc":"i.title COLLATE NOCASE DESC", "source_asc":"i.source_name COLLATE NOCASE ASC", "model_asc":"i.model COLLATE NOCASE ASC", "rating_desc":"i.rating DESC, i.updated_at DESC"}.get(sort, "i.updated_at DESC")
        with closing(connect(self.library_path)) as conn, conn:
            conn.execute("BEGIN")
            source = f"FROM items i LEFT JOIN clusters c ON c.id=i.cluster_id {where_sql}"
            fields = """i.*, c.id cluster_id, c.name cluster_name, c.names cluster_names,
                        c.description cluster_description, c.sort_order cluster_sort_order"""
            if parsed_query.keyword:
                # Count hits once. Keep wide notes and collection metadata out of
                # the window and sort, then hydrate only the requested page.
                rows = conn.execute(f"""
                    WITH page AS (
                        SELECT i.rowid AS item_row, COUNT(*) OVER () AS hits
                        {source} ORDER BY {order}, i.id LIMIT ? OFFSET ?
                    )
                    SELECT {fields}, page.hits FROM page JOIN items i ON i.rowid=page.item_row
                    LEFT JOIN clusters c ON c.id=i.cluster_id ORDER BY {order}, i.id
                """, (*params, limit, offset)).fetchall()
                total = rows[0]["hits"] if rows else 0
                if not rows and (offset > 0 or limit == 0):
                    total = conn.execute(f"SELECT COUNT(*) {source}", params).fetchone()[0]
            else:
                total = conn.execute(f"SELECT COUNT(*) {source}", params).fetchone()[0]
                rows = conn.execute(f"""SELECT {fields} {source} ORDER BY {order}, i.id
                    LIMIT ? OFFSET ?""", (*params, limit, offset)).fetchall()
            return ItemList(items=self._list_summaries(conn, rows), total=total, limit=limit, offset=offset)

    def list_clusters(self) -> list[ClusterRecord]:
        with closing(connect(self.library_path)) as conn, conn:
            # A zero-row DELETE still needs the writer lock. Legacy cleanup
            # rechecks emptiness in the DELETE itself if a writer intervenes.
            if conn.execute("""SELECT 1 FROM clusters c WHERE NOT EXISTS (
                SELECT 1 FROM items i WHERE i.cluster_id=c.id) LIMIT 1""").fetchone():
                self.delete_empty_clusters(conn)
                conn.commit()
            conn.execute("BEGIN")
            rows = conn.execute("""
                SELECT c.*, active.count FROM clusters c JOIN (
                    SELECT cluster_id, COUNT(*) AS count FROM items
                    WHERE archived=0 AND cluster_id IS NOT NULL GROUP BY cluster_id
                ) active ON active.cluster_id=c.id ORDER BY c.sort_order, c.name
            """).fetchall()
            if not rows:
                return []
            previews = {}
            for preview in conn.execute("""
                SELECT cluster_id, item_id, preview_path FROM (
                    SELECT i.cluster_id, i.id AS item_id,
                           COALESCE(img.thumb_path,img.preview_path,img.original_path) AS preview_path,
                           ROW_NUMBER() OVER (
                               PARTITION BY i.cluster_id
                               ORDER BY CASE img.role WHEN 'result_image' THEN 0 ELSE 1 END,
                                        img.sort_order, i.rowid, img.rowid
                           ) AS position
                    FROM items i JOIN images img ON img.item_id=i.id
                    WHERE i.archived=0 AND i.cluster_id IS NOT NULL
                      AND NOT EXISTS (
                        SELECT 1 FROM images better
                        WHERE better.item_id=img.item_id AND (
                          CASE better.role WHEN 'result_image' THEN 0 ELSE 1 END < CASE img.role WHEN 'result_image' THEN 0 ELSE 1 END
                          OR (CASE better.role WHEN 'result_image' THEN 0 ELSE 1 END = CASE img.role WHEN 'result_image' THEN 0 ELSE 1 END AND better.sort_order < img.sort_order)
                          OR (CASE better.role WHEN 'result_image' THEN 0 ELSE 1 END = CASE img.role WHEN 'result_image' THEN 0 ELSE 1 END AND better.sort_order = img.sort_order AND better.created_at < img.created_at)
                        )
                      )
                ) WHERE position <= 4 ORDER BY cluster_id, position
            """):
                if preview["preview_path"]:
                    previews.setdefault(preview["cluster_id"], []).append(preview)
            out = []
            for r in rows:
                preview_rows = previews.get(r["id"], [])
                out.append(ClusterRecord(
                    id=r["id"],
                    name=r["name"],
                    names=self._cluster_names_from_row(r),
                    description=r["description"],
                    sort_order=r["sort_order"],
                    count=r["count"],
                    preview_images=[row["preview_path"] for row in preview_rows],
                    preview_item_ids=[row["item_id"] for row in preview_rows],
                ))
            return out

    def list_tags(self) -> list[TagRecord]:
        with closing(connect(self.library_path)) as conn, conn:
            rows = conn.execute("""
                SELECT t.id, t.name, t.kind, COALESCE(active.count, 0) AS count FROM tags t
                LEFT JOIN (
                    SELECT it.tag_id, COUNT(*) AS count FROM item_tags it
                    JOIN items i ON i.id=it.item_id WHERE i.archived=0 GROUP BY it.tag_id
                ) active ON active.tag_id=t.id ORDER BY t.name
            """).fetchall()
            return [TagRecord(**dict(r)) for r in rows]

    def rebuild_search(self, conn, item_id: str):
        conn.execute("DELETE FROM item_search WHERE item_id=?", (item_id,))
        row = conn.execute("SELECT i.title,i.source_name,i.source_url,i.notes,c.name cluster FROM items i LEFT JOIN clusters c ON c.id=i.cluster_id WHERE i.id=?", (item_id,)).fetchone()
        if not row: return
        prompts = "\n".join(r[0] for r in conn.execute("SELECT text FROM prompts WHERE item_id=?", (item_id,)).fetchall())
        tags = " ".join(r[0] for r in conn.execute("SELECT t.name FROM tags t JOIN item_tags it ON it.tag_id=t.id WHERE it.item_id=?", (item_id,)).fetchall())
        source = " ".join(x or "" for x in (row["source_name"], row["source_url"]))
        conn.execute("INSERT INTO item_search(item_id,title,prompts,tags,cluster,source,notes) VALUES(?,?,?,?,?,?,?)", (item_id,row["title"],prompts,tags,row["cluster"] or "",source,row["notes"] or ""))
