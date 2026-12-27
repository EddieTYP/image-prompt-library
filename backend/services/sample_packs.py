"""Install immutable sample packs without rewriting an existing collection."""

from __future__ import annotations

import argparse
import hashlib
import http.client
import io
import json
import os
import tempfile
import time
import zipfile
from collections.abc import Iterator
from contextlib import ExitStack, contextmanager
from pathlib import Path
from urllib.request import urlopen

from backend.db import connect, init_db
from backend.services.app_upgrade import check_import_schema
from backend.services.import_sample_bundle import _fingerprint, _import_bundle
from backend.services.library_archives import standalone_import_lock

MANIFESTS = Path(__file__).resolve().parents[2] / ".local-work" / "sample-data-installer" / "manifests"
# v1 remains available at the published revision. Additions and translations
# are local inputs. Both must match the IDs and content used for receipts.
MANIFEST_REVISION = "f1952d5a3d9128ac9bf886677da2313250aef27a"
MANIFEST_SHA256 = {
    "awesome-gpt-image-2/zh_hant.json": "2b32b208f740026ff7e6feb2d9babde364bcc288ab5e8706aacb3cea79dd68cc",
    "en.json": "03af9c6f8866a269b3b17c6faadcf96501680fadcefa30c0e06edec1dbddc377",
    "v2/awesome-gpt-image-2-locales.json": "d836375efbb7e12446402cd580b8d323c2c1e08f97d7cbc4474ed81d560c3d21",
    "v2/awesome-gpt-image-2.json": "6dfc5304bcd247cd6f06091320c215917c1cefa9e05db7652dbaf41fe20384b6",
    "v2/gpt-image-2-skill-locales.json": "ad48934b483b7d8b521f148c8432fd42575663c3bc524cf1abb4371275083879",
    "v2/gpt-image-2-skill.json": "1ecd48890c544007a40ef01e31b9f6a4313bf1ab99c346c16702c12ed0dfb07d",
    "zh_hans.json": "071264aecfdb2d1a4340fdf4e3d2974d0fb451d4e36d9c43f557f364fc48e759",
    "zh_hant.json": "e218eb03f452916d05e10a429b52e4461d3c78217c47b889edfc991df3b6f275",
}
BASE_PACKS = {
    "gpt-image-2-skill": (
        "sample-data-v1", "image-prompt-library-sample-images-v1.zip",
        "8a458f6c8c96079f40fbc46c689e7de0bd2eb464ee7f800f94f3ca60131d5035",
    ),
    "awesome-gpt-image-2": (
        "sample-data-awesome-gpt-image-2-v1", "image-prompt-library-awesome-gpt-image-2-sample-images-v1.zip",
        "153714b7611524d7b98b4b0452baa86c8d05053477bb670b731953e8d26a8c9c",
    ),
}
LANGUAGES = ("en", "zh_hans", "zh_hant")
LEGACY_REVISIONS = {
    "gpt-image-2-skill": ("wuyoscar/GPT-Image2-Skill", "74a665173a19e461fa08f84ae76d800f85d2dd1e"),
    "awesome-gpt-image-2": ("freestylefly/awesome-gpt-image-2", "3b72a5326010ffd9efedd3d57d2f292b13fff304"),
}


def manifest_root(source_dir: Path | None = None, cache: Path | None = None) -> Path:
    custom = os.getenv("SAMPLE_DATA_MANIFEST_DIR")
    if custom:
        return (source_dir or Path.cwd()) / custom
    if cache and (cache / "manifests").is_dir():
        return cache / "manifests"
    return MANIFESTS


def _base_name(package: str, language: str) -> str:
    if package == "awesome-gpt-image-2":
        return f"{package}/zh_hant.json"
    return f"{language}.json"


def base_path(package: str, language: str) -> Path:
    return manifest_root() / _base_name(package, language)


def update_path(package: str) -> Path:
    return manifest_root() / "v2" / f"{package}.json"


def _download(url: str, target, limit: int) -> None:
    filename = url.rsplit("/", 1)[-1]
    for attempt in range(3):
        try:
            target.seek(0)
            target.truncate()
            with urlopen(url, timeout=90) as response:
                while chunk := response.read(1024 * 1024):
                    if target.tell() + len(chunk) > limit:
                        raise ValueError(f"Sample file exceeds download limit: {filename}")
                    target.write(chunk)
            target.seek(0)
            return
        except (OSError, http.client.HTTPException) as exc:
            if attempt == 2:
                raise OSError(f"Could not download {filename} after 3 attempts: {exc}") from exc
            time.sleep(attempt + 1)


def _checked_json(path: Path, name: str, *, download: bool = False) -> dict:
    """Validate the exact bytes we parse, including any offline locale overlay."""
    if name not in MANIFEST_SHA256:
        raise ValueError("Unknown sample manifest")
    limit = 2 * 1024 * 1024
    if path.is_file():
        with path.open("rb") as file:
            data = file.read(limit + 1)
    elif download and not name.startswith("v2/"):
        url = f"https://raw.githubusercontent.com/EddieTYP/image-prompt-library/{MANIFEST_REVISION}"
        with io.BytesIO() as file:
            _download(f"{url}/sample-data/manifests/{name}", file, limit)
            data = file.read()
    else:
        raise ValueError(f"Missing {name}. Set SAMPLE_DATA_MANIFEST_DIR to the matching manifests folder.")
    if hashlib.sha256(data.replace(b"\r\n", b"\n")).hexdigest() != MANIFEST_SHA256[name]:
        raise ValueError(f"Sample manifest checksum mismatch: {name}")
    return json.loads(data)


def pack_manifest(path: Path, package: str, *, download: bool = False) -> dict:
    """Apply local translations to new imports. Never patch installed cards."""
    if path.name == f"{package}.json":
        return _checked_json(path, f"v2/{package}.json")
    name = _base_name(package, path.stem)
    manifest = _checked_json(path, name, download=download)
    root = path.parent.parent if package == "awesome-gpt-image-2" else path.parent
    overlay = f"v2/{package}-locales.json"
    catalog = _checked_json(root / overlay, overlay) if (root / overlay).exists() else {}
    repo, revision = LEGACY_REVISIONS[package]
    old_prefix = manifest["source"]["url"] + "/blob/main/"
    source = manifest["source"]
    source["commit"] = revision
    if package == "awesome-gpt-image-2":
        source["license_url"] = f"https://github.com/{repo}/blob/{revision}/LICENSE"
        source["terms_url"] = f"https://github.com/{repo}/blob/{revision}/docs/disclaimer.md"
    for item in manifest["items"]:
        localized = catalog[item["id"]] if catalog else {}
        if "titles" in localized:
            item["titles"] = localized["titles"]
        for field in ("author", "source_url", "additional_sources"):
            if field in localized:
                item[field] = localized[field]
        item["license"] = (
            "CC BY 4.0 (gallery documentation)" if package == "gpt-image-2-skill"
            else "MIT (repository) · third-party rights retained"
        )
        if item.get("source_url", "").startswith(old_prefix):
            relative = item["source_url"].removeprefix(old_prefix)
            item["source_url"] = f"https://github.com/{repo}/blob/{revision}/{relative}"
        if "prompts" in localized:
            original = next(p["text"] for p in item["prompts"] if p.get("is_original"))
            if original != next(p["text"] for p in localized["prompts"] if p.get("is_original")):
                raise ValueError(f"Original prompt mismatch for {item['id']}")
            item["prompts"] = localized["prompts"]
        # Keep the source's template intact. Notes explain differences from
        # the example image without being copied into a generation prompt.
        if notes := localized.get("source_notes"):
            for prompt in item["prompts"]:
                prompt.setdefault("provenance", {})["source_note"] = notes.get(prompt["language"], notes["en"])
    return manifest


@contextmanager
def verified_archive(
    path: Path | None, asset: tuple[str, str, str], manifest: dict,
) -> Iterator[zipfile.ZipFile]:
    """Check and read the same open handle. Never extract or trust ZIP paths."""
    tag, filename, expected = asset
    with ExitStack() as stack:
        if path is not None:
            source = stack.enter_context(path.open("rb"))
        else:
            url = f"https://github.com/EddieTYP/image-prompt-library/releases/download/{tag}/{filename}"
            source = stack.enter_context(tempfile.TemporaryFile())
            _download(url, source, 600 * 1024 * 1024)
        digest = hashlib.sha256()
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
        if digest.hexdigest() != expected:
            raise ValueError(f"Sample image archive checksum mismatch: {filename}")
        source.seek(0)
        archive = stack.enter_context(zipfile.ZipFile(source))
        names = set(archive.namelist())
        if len(names) != len(archive.infolist()):
            raise ValueError(f"Duplicate ZIP members in {filename}")
        items = manifest["items"]
        if not items or any(not item.get("image") or item["image"] not in names for item in items):
            raise ValueError(f"Missing sample image in {filename}")
        for field in ("id", "slug"):
            keys = [item.get(field, item.get("id")) for item in items]
            if not all(keys) or len(set(keys)) != len(items):
                raise ValueError(f"Duplicate sample {field} in {filename}")
        yield archive


def _legacy_identities(package: str):
    """Exact v1 identities, available even when no prompt files are installed."""
    if package == "awesome-gpt-image-2":
        name = "freestylefly/awesome-gpt-image-2"
        slugs = [f"sample-{package}-case-{n:03d}-zh-hant" for n in range(1, 375) if n not in {12, 169, 170}]
        yield name, _fingerprint([f"{package}-v1-zh_hant", f"https://github.com/{name}"]), slugs
    else:
        name = "wuyoscar/gpt_image_2_skill"
        for locale in LANGUAGES:
            suffix = locale.replace("_", "-")
            slugs = [f"sample-{package}-no-{n}-{suffix}" for n in range(1, 163)]
            yield name, _fingerprint([f"{package}-v1-{locale}", f"https://github.com/{name}"]), slugs


def _legacy_status(conn, package: str) -> str | None:
    # v1 used a different bundle ID and slug for each language. Never infer
    # ownership from the mutable title, upstream number, or a shared gallery URL.
    has_ownership = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='sample_bundle_items'"
    ).fetchone()
    # The original v1 importer had no ownership table. Its completed imports
    # survive even when the last sample is removed or all slugs are edited.
    history = [(str(path).replace("\\", "/").lower(), status) for path, status in conn.execute(
        "SELECT source_path,status FROM imports WHERE source_name='sample-data'"
    )]
    suffixes = tuple("/sample-data/manifests/" + _base_name(package, language) for language in LANGUAGES)
    statuses = {status for name, status in history if name.endswith(suffixes)}
    if "completed" in statuses:
        return "completed"
    if statuses.intersection({"running", "failed"}):
        # Old imports cannot distinguish a missing item from a deletion. Leave
        # part 1 unmarked and warn, even after the new additions are installed.
        return "interrupted"
    for source, key, slugs in _legacy_identities(package):
        if has_ownership and conn.execute(
            "SELECT 1 FROM sample_bundle_items WHERE bundle_key=? LIMIT 1", (key,)
        ).fetchone():
            return "completed"
        placeholders = ",".join("?" for _ in slugs)
        if conn.execute(
            f"SELECT 1 FROM items WHERE source_name=? AND slug IN ({placeholders}) LIMIT 1",
            (source, *slugs),
        ).fetchone():
            return "completed"
    return None


def install_pack(
    library: Path, package: str, language: str, *, update_only: bool = False, base_only: bool = False,
    base_zip: Path | None = None, update_zip: Path | None = None, cache: Path | None = None,
    source_dir: Path | None = None,
) -> tuple[int, int, list[str]]:
    if package not in BASE_PACKS or language not in LANGUAGES:
        raise ValueError("Unknown sample package or language")
    if base_only and update_only:
        raise ValueError("Choose the base pack or the update, not both")
    root = manifest_root(source_dir, cache)
    offline = bool(base_zip or update_zip or root != MANIFESTS or os.getenv("SAMPLE_DATA_MANIFEST_DIR")
                   or os.getenv("SAMPLE_DATA_WORK_DIR"))
    counts = [0, 0]
    messages: list[str] = []
    with standalone_import_lock(library), ExitStack() as stack:
        check_import_schema(library)
        init_db(library)
        with connect(library) as conn:
            # Keep completed parts even if their cards are intentionally deleted.
            # Persist the original locale so a retry uses exactly the same IDs.
            conn.execute("""CREATE TABLE IF NOT EXISTS sample_pack_parts(
                package TEXT NOT NULL, part INTEGER NOT NULL, language TEXT NOT NULL,
                complete INTEGER NOT NULL, PRIMARY KEY(package,part))""")
            parts = {part: (lang, done) for part, lang, done in conn.execute(
                "SELECT part,language,complete FROM sample_pack_parts WHERE package=?", (package,)
            )}
            legacy = _legacy_status(conn, package) if 1 not in parts else None
            if legacy == "interrupted":
                messages.append("A previous v1 import was interrupted. Its cards were left untouched to preserve "
                                "edits and deletions. To recover missing v1 examples, install in a separate library.")
        pending = []
        for part in (1, 2):
            locale, done = parts.get(part, (language, False))
            if done or (part == 1 and (legacy or update_only)) or (part == 2 and base_only):
                continue
            if locale not in LANGUAGES:
                raise ValueError("Unknown language in the incomplete sample import record.")
            filename = BASE_PACKS[package][1] if part == 1 else f"{package}-additions-v2.zip"
            local = base_zip if part == 1 else update_zip
            if local is None and cache is not None:
                local = next((p for p in (cache / filename, cache / package / filename) if p.is_file()), None)
            if part == 1:
                path = root / _base_name(package, locale)
                # Explicit offline inputs never fall back to a network call.
                # A normal v1 install may reuse a cached ZIP and fetch only its manifest.
                if local is None and offline:
                    raise ValueError(f"Missing {filename}. Set SAMPLE_DATA_IMAGE_ZIP to its local path.")
                manifest = pack_manifest(path, package, download=not offline)
                asset = BASE_PACKS[package]
            else:
                if local is None:
                    message = (f"Additions require a local {filename} and its matching manifest. "
                               "Set SAMPLE_DATA_UPDATE_ZIP to the ZIP and SAMPLE_DATA_MANIFEST_DIR "
                               "to the manifests folder.")
                    if update_only:
                        raise ValueError(message)
                    messages.append(message)
                    continue
                path = root / "v2" / f"{package}.json"
                manifest = pack_manifest(path, package)
                asset = ("sample-data-v2", filename, manifest["archive_sha256"])
            bundle = stack.enter_context(verified_archive(local, asset, manifest))
            pending.append((part, locale, path, bundle, manifest))

        # Both archives are validated before inserting the first card.
        if legacy == "completed":
            with connect(library) as conn:
                conn.execute("INSERT INTO sample_pack_parts VALUES(?,1,?,1)", (package, language))
                conn.commit()
        for part, locale, path, bundle, manifest in pending:
            with connect(library) as conn:
                conn.execute("INSERT OR IGNORE INTO sample_pack_parts VALUES(?,?,?,0)", (package, part, locale))
                conn.commit()
            result = _import_bundle(path, path.parent, library, archive=bundle, locale=locale, manifest=manifest)
            counts[0] += result.item_count
            counts[1] += result.image_count
            if result.log:
                messages.append(result.log)
            with connect(library) as conn:
                conn.execute("UPDATE sample_pack_parts SET complete=1 WHERE package=? AND part=?", (package, part))
                conn.commit()
    return counts[0], counts[1], messages


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--library", required=True, type=Path)
    parser.add_argument("--package", required=True, choices=BASE_PACKS)
    parser.add_argument("--language", required=True, choices=LANGUAGES)
    parser.add_argument("--cache", type=Path, required=True)
    # The launchers enter the application directory to import the backend.
    # Offline inputs stay relative to the directory the user launched from.
    parser.add_argument("--source-dir", type=Path, default=Path.cwd())
    parser.add_argument("--update", action="store_true", help="Install only the new examples, without restoring any v1 cards")
    args = parser.parse_args()
    base = os.getenv("SAMPLE_DATA_IMAGE_ZIP")
    update = os.getenv("SAMPLE_DATA_UPDATE_ZIP")
    try:
        items, images, messages = install_pack(
            args.library, args.package, args.language, update_only=args.update, cache=args.source_dir / args.cache,
            source_dir=args.source_dir,
            base_only=bool(base and not update and not args.update),
            base_zip=args.source_dir / base if base else None, update_zip=args.source_dir / update if update else None,
        )
    except (ValueError, OSError, zipfile.BadZipFile) as exc:
        parser.exit(1, f"Sample installation failed: {exc}\n")
    print(f"Imported {items} items and {images} images into {args.library}")
    for message in messages:
        print(message)


if __name__ == "__main__":
    main()
