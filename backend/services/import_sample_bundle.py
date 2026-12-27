from __future__ import annotations

import argparse
import hashlib
import json
import zipfile
from pathlib import Path
from typing import Any

from backend.db import connect, init_db
from backend.repositories import ItemRepository, StoredImageInput, new_id, now, slugify
from backend.schemas import ImportResult, ItemCreate, PromptIn
from backend.services.credential_safety import sanitize_structured_credentials
from backend.services.image_store import media_write_lock, store_image
from backend.services.app_upgrade import check_import_schema
from backend.services.library_archives import standalone_import_lock


def _clean_text(value: Any) -> str | None:
    if value is None:
        return None
    text = str(value).strip()
    return text or None


def _load_manifest(path: Path) -> dict[str, Any]:
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError("Sample manifest must be a JSON object")
    if data.get("schema_version") not in {1, 2}:
        raise ValueError("Unsupported sample manifest schema_version")
    if not isinstance(data.get("items"), list):
        raise ValueError("Sample manifest must contain an items list")
    if not isinstance(data.get("collections"), list):
        raise ValueError("Sample manifest must contain a collections list")
    return data


def _collections_by_id(manifest: dict[str, Any]) -> dict[str, dict[str, Any]]:
    collections: dict[str, dict[str, Any]] = {}
    for collection in manifest.get("collections", []):
        if not isinstance(collection, dict):
            continue
        cid = _clean_text(collection.get("id"))
        if cid:
            collections[cid] = collection
    return collections


def _collection_name(collection: dict[str, Any] | None, language: str) -> str:
    if not collection:
        return "Sample prompts"
    names = collection.get("names") if isinstance(collection.get("names"), dict) else {}
    return (
        _clean_text(names.get(language))
        or _clean_text(names.get("en"))
        or _clean_text(collection.get("name"))
        or "Sample prompts"
    )


def _collection_names(collection: dict[str, Any] | None) -> dict[str, str]:
    if not collection:
        return {}
    names = collection.get("names") if isinstance(collection.get("names"), dict) else {}
    out = {str(key): str(value).strip() for key, value in names.items() if str(value).strip()}
    fallback = _clean_text(collection.get("name"))
    if fallback and not out:
        out["en"] = fallback
    return out


def _installed_collection(conn, names: dict[str, str], preferred: str) -> str:
    """Reuse the same localized sample collection when the install language changes."""
    if len(names) < 2:
        return preferred
    choices = ",".join("?" for _ in names)
    rows = conn.execute(
        f"SELECT name,names FROM clusters WHERE name IN ({choices}) ORDER BY name=? DESC, name",
        (*names.values(), preferred),
    )
    for name, localized in rows:
        try:
            if localized and json.loads(localized) == names:
                return name
        except ValueError:
            continue
    return preferred


def _prompts(item: dict[str, Any]) -> list[PromptIn]:
    prompts: list[PromptIn] = []
    for index, prompt in enumerate(item.get("prompts", [])):
        if not isinstance(prompt, dict):
            continue
        language = _clean_text(prompt.get("language")) or "en"
        text = _clean_text(prompt.get("text"))
        if not text:
            continue
        provenance = prompt.get("provenance") if isinstance(prompt.get("provenance"), dict) else {}
        prompts.append(PromptIn(
            language=language,
            text=text,
            is_primary=bool(prompt.get("is_primary", index == 0)),
            is_original=bool(prompt.get("is_original")),
            provenance=provenance,
        ))
    if not prompts:
        title = _clean_text(item.get("title")) or "Untitled sample prompt"
        prompts.append(PromptIn(
            language="en",
            text=title,
            is_primary=True,
            is_original=True,
            provenance={"kind": "manual", "source_language": "en", "derived_from": None, "method": None},
        ))
    if not any(prompt.is_primary for prompt in prompts):
        prompts[0].is_primary = True
    if not any(prompt.is_original for prompt in prompts):
        prompts[0].is_original = True
    original_language = next(prompt.language for prompt in prompts if prompt.is_original)
    original_seen = False
    for prompt in prompts:
        if prompt.is_original and not original_seen:
            original_seen = True
            prompt.provenance = {
                **prompt.provenance,
                "kind": prompt.provenance.get("kind") or "source",
                "source_language": prompt.provenance.get("source_language") or prompt.language,
                "derived_from": prompt.provenance.get("derived_from"),
                "method": prompt.provenance.get("method"),
            }
        else:
            prompt.is_original = False
            prompt.provenance = {
                **prompt.provenance,
                "kind": prompt.provenance.get("kind") or "manual",
                "source_language": prompt.provenance.get("source_language") or original_language,
                "derived_from": prompt.provenance.get("derived_from") or original_language,
                "method": prompt.provenance.get("method"),
            }
    return prompts


def _replace_prompts_exactly(conn, repo: ItemRepository, item_id: str, prompts: list[PromptIn]) -> None:
    """Avoid repository auto-adding translated prompt fields for sample manifests.

    Sample manifest prompt languages are intentionally truthful to the source. If an
    item only has English, importing a Chinese-localized manifest must keep English
    only rather than generating an artificial Chinese prompt field.
    """
    timestamp = now()
    conn.execute("DELETE FROM prompts WHERE item_id=?", (item_id,))
    primary = next((p for p in prompts if p.is_primary), prompts[0])
    for prompt in prompts:
        conn.execute(
            """INSERT INTO prompts(id,item_id,language,text,is_primary,is_original,provenance,created_at,updated_at)
                VALUES(?,?,?,?,?,?,?,?,?)""",
            (
                new_id("prm"),
                item_id,
                prompt.language,
                prompt.text,
                int(prompt is primary),
                int(prompt.is_original),
                json.dumps(
                    sanitize_structured_credentials(prompt.provenance or {}, redact_image_data=True),
                    ensure_ascii=False,
                ),
                timestamp,
                timestamp,
            ),
        )
    repo.rebuild_search(conn, item_id)


def _notes(manifest: dict[str, Any], item: dict[str, Any]) -> str:
    source = manifest.get("source") if isinstance(manifest.get("source"), dict) else {}
    manifest_id = _clean_text(manifest.get("id")) or "sample-data"
    source_name = _clean_text(item.get("source_name")) or _clean_text(source.get("name"))
    license_name = _clean_text(item.get("license")) or _clean_text(source.get("license"))
    if source.get("commit") and (item.get("image_sha256") or item.get("additional_sources") or source.get("license_url")):
        return "\n".join(filter(None, [
            f"{source_name} · {license_name}", item.get("source_title"),
            *item.get("additional_sources", []), source.get("license_url"), source.get("terms_url"),
        ]))
    if source_name and license_name:
        return f"Sample demo item from {source_name} ({license_name}); preserve attribution when publishing screenshots or fixtures. Manifest: {manifest_id}."
    if license_name:
        return f"Sample demo item ({license_name}); preserve attribution when publishing screenshots or fixtures. Manifest: {manifest_id}."
    return f"Sample demo item. Manifest: {manifest_id}."


def _fingerprint(value: Any) -> str:
    encoded = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _sample_image(asset_root: Path, item: dict[str, Any], slug: str, log: list[str]) -> Path | None:
    image_value = _clean_text(item.get("image"))
    if not image_value:
        log.append(f"Missing image field for {slug}")
        return None
    image_path = (asset_root / image_value).resolve()
    if not image_path.is_relative_to(asset_root):
        log.append(f"Image path escapes sample asset root for {slug}: {image_value}")
        return None
    if not image_path.is_file():
        log.append(f"Missing image for {slug}: {image_value}")
        return None
    return image_path


def import_sample_bundle(manifest_path: Path | str, assets_dir: Path | str, library: Path | str) -> ImportResult:
    with standalone_import_lock(library):
        check_import_schema(library)
        return _import_bundle(manifest_path, assets_dir, library)


def _import_bundle(
    manifest_path: Path | str, assets_dir: Path | str, library: Path | str, *,
    archive: zipfile.ZipFile | None = None, locale: str | None = None,
    manifest: dict[str, Any] | None = None,
) -> ImportResult:
    manifest_file = Path(manifest_path).resolve()
    asset_root = Path(assets_dir).resolve()
    library_path = Path(library)
    if manifest is None:
        manifest = _load_manifest(manifest_file)
    language = locale or _clean_text(manifest.get("language")) or "en"
    init_db(library_path)
    batch_id = new_id("imp")
    started = now()
    with connect(library_path) as conn:
        # Sample ownership is optional importer metadata. Older releases can
        # open the same database and backups include the table unchanged.
        conn.execute("""
            CREATE TABLE IF NOT EXISTS sample_bundle_items (
                bundle_key TEXT NOT NULL,
                sample_key TEXT NOT NULL,
                item_id TEXT NOT NULL UNIQUE REFERENCES items(id) ON DELETE CASCADE,
                version TEXT NOT NULL,
                state TEXT NOT NULL,
                PRIMARY KEY (bundle_key, sample_key)
            )
        """)
        if archive is not None:
            # Persist an installation receipt with the card, independently of
            # its lifetime. A partial retry must respect intervening deletions.
            conn.execute("""CREATE TABLE IF NOT EXISTS sample_pack_receipts (
                bundle_key TEXT NOT NULL, sample_key TEXT NOT NULL,
                PRIMARY KEY (bundle_key, sample_key)
            )""")
        conn.execute(
            "INSERT INTO imports(id,source_name,source_path,status,started_at,log) VALUES(?,?,?,?,?,?)",
            (batch_id, "sample-data", str(manifest_file), "running", started, ""),
        )
        conn.commit()

    result = ImportResult(id=batch_id, item_count=0, image_count=0, status="failed")
    try:
        _install_records(manifest, asset_root, library_path, language, result, archive, locale)
        result.status = "completed"
    finally:
        with connect(library_path) as conn:
            conn.execute(
                "UPDATE imports SET status=?, item_count=?, image_count=?, finished_at=?, log=? WHERE id=?",
                (result.status, result.item_count, result.image_count, now(), result.log, batch_id),
            )
    return result


def _install_records(
    manifest: dict[str, Any], asset_root: Path, library_path: Path, language: str,
    result: ImportResult, archive: zipfile.ZipFile | None, locale: str | None,
) -> None:
    manifest_id = _clean_text(manifest.get("id"))
    if archive is None:
        # A copied v1 manifest or extracted asset directory can still enter
        # through the standalone importer after an upgrade. Its unlocalized
        # contents must never replace managed translations or revive deletions.
        with connect(library_path) as conn:
            if conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sample_pack_parts'").fetchone():
                for package, part in conn.execute("SELECT package,part FROM sample_pack_parts"):
                    keys = ({f"{package}-v1-{lang}" for lang in ("en", "zh_hans", "zh_hant")}
                            if part == 1 else {f"{package}-additions-v2"})
                    if manifest_id in keys:
                        result.log = f"Skipped managed sample pack {package}. Use sample-data to install additions."
                        return
    collections = _collections_by_id(manifest)
    repo = ItemRepository(library_path)
    source = manifest.get("source") if isinstance(manifest.get("source"), dict) else {}
    bundle_id = manifest_id or _fingerprint(manifest)
    bundle_key = _fingerprint([bundle_id, source.get("url") or source.get("name")])
    log: list[str] = []
    seen_sample_keys = set()
    for item in manifest.get("items", []):
        if not isinstance(item, dict):
            continue
        titles = item.get("titles")
        localized = titles.get(language) if isinstance(titles, dict) else None
        title = _clean_text(localized) or _clean_text(item.get("title")) or "Untitled sample prompt"
        sample_key = _clean_text(item.get("id")) or _clean_text(item.get("slug")) or title
        slug = slugify(_clean_text(item.get("slug")) or sample_key)
        if sample_key in seen_sample_keys:
            log.append(f"Skipped {slug}: duplicate sample identity.")
            continue
        seen_sample_keys.add(sample_key)
        prompt_values = _prompts(item)
        if locale and any(prompt.language == locale for prompt in prompt_values):
            for prompt in prompt_values:
                prompt.is_primary = prompt.language == locale
        collection = collections.get(_clean_text(item.get("collection_id")) or "")
        version = _fingerprint([manifest["schema_version"], language, source, item, collection])
        model = _clean_text(item.get("model")) or "GPT Image 2 sample"
        source_name = _clean_text(item.get("source_name")) or _clean_text(source.get("name"))
        source_url = _clean_text(item.get("source_url"))
        author = _clean_text(item.get("author")) or _clean_text(source.get("name"))
        notes = _notes(manifest, item)

        with media_write_lock(library_path), connect(library_path) as conn:
            conn.execute("BEGIN IMMEDIATE")
            if archive is not None and conn.execute(
                "SELECT 1 FROM sample_pack_receipts WHERE bundle_key=? AND sample_key=?",
                (bundle_key, sample_key),
            ).fetchone():
                continue
            existing = conn.execute(
                "SELECT item_id, version, state FROM sample_bundle_items WHERE bundle_key=? AND sample_key=?",
                (bundle_key, sample_key),
            ).fetchone()
            has_image = False
            if existing:
                # A pinned pack is append-only, even across interrupted installs.
                # The standalone manifest editor retains its versioned update path.
                if archive is not None:
                    continue
                item_id = existing["item_id"]
                current = repo._get_item(conn, item_id)
                has_image = bool(current.images)
                if _fingerprint(current.model_dump(mode="json")) != existing["state"]:
                    log.append(f"Skipped {slug}: the installed sample has changed locally.")
                    continue
                if version != existing["version"]:
                    conn.execute(
                        """UPDATE items
                           SET title=?, model=?, source_name=?, source_url=?, author=?, notes=?, updated_at=?
                           WHERE id=?""",
                        (title, model, source_name, source_url, author, notes, now(), item_id),
                    )
                    _replace_prompts_exactly(conn, repo, item_id, prompt_values)
            else:
                if conn.execute("SELECT 1 FROM items WHERE slug=?", (slug,)).fetchone():
                    log.append(f"Skipped {slug}: an existing item has this slug.")
                    continue
                cluster_name = _collection_name(collection, language)
                names = _collection_names(collection)
                if archive is not None:
                    cluster_name = _installed_collection(conn, names, cluster_name)
                new_cluster = conn.execute("SELECT 1 FROM clusters WHERE name=?", (cluster_name,)).fetchone() is None
                item_id = repo._insert_item(conn, ItemCreate(
                    title=title,
                    slug=slug,
                    model=model,
                    cluster_name=cluster_name,
                    tags=list(dict.fromkeys(str(tag).strip() for tag in item.get("tags", []) if str(tag).strip())),
                    prompts=prompt_values,
                    source_name=source_name,
                    source_url=source_url,
                    author=author,
                    notes=notes,
                ), imported=True)
                _replace_prompts_exactly(conn, repo, item_id, prompt_values)
                if new_cluster and names:
                    conn.execute(
                        """UPDATE clusters SET names=?, updated_at=?
                           WHERE id=(SELECT cluster_id FROM items WHERE id=?)""",
                        (json.dumps(names, ensure_ascii=False), now(), item_id),
                    )

            added_image = False
            if not has_image:
                image_path = Path(item["image"]) if archive is not None else _sample_image(asset_root, item, slug, log)
                if image_path is not None:
                    data = archive.read(item["image"]) if archive is not None else image_path.read_bytes()
                    stored = store_image(library_path, data, image_path.name)
                    repo._insert_image(item_id=item_id, conn=conn, image=StoredImageInput(
                        original_path=stored.original_path,
                        thumb_path=stored.thumb_path,
                        preview_path=stored.preview_path,
                        width=stored.width,
                        height=stored.height,
                        file_sha256=stored.file_sha256,
                        role="result_image",
                    ))
                    added_image = True
            state = _fingerprint(repo._get_item(conn, item_id).model_dump(mode="json"))
            conn.execute(
                """INSERT INTO sample_bundle_items(bundle_key,sample_key,item_id,version,state)
                   VALUES(?,?,?,?,?)
                   ON CONFLICT(bundle_key,sample_key) DO UPDATE SET version=excluded.version,state=excluded.state""",
                (bundle_key, sample_key, item_id, version, state),
            )
            if archive is not None:
                conn.execute("INSERT INTO sample_pack_receipts VALUES(?,?)", (bundle_key, sample_key))
            conn.commit()
            result.item_count += int(existing is None)
            result.image_count += int(added_image)
    result.log = "\n".join(log)


def main() -> None:
    parser = argparse.ArgumentParser(description="Install a curated Image Prompt Library sample-data manifest into a local library.")
    parser.add_argument("--manifest", required=True, help="Path to sample-data manifest JSON")
    parser.add_argument("--assets", required=True, help="Directory containing sample image assets referenced by the manifest")
    parser.add_argument("--library", default="library", help="Image Prompt Library data path")
    args = parser.parse_args()
    print(import_sample_bundle(args.manifest, args.assets, args.library).model_dump_json(indent=2))


if __name__ == "__main__":
    main()
