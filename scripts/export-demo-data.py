#!/usr/bin/env python3
"""Build the local full-catalog preview. Public Pages uses scripts/showcase.mjs."""
from __future__ import annotations

import json
import argparse
import hashlib
import gc
import os
import re
import sys
import tempfile
from contextlib import ExitStack
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from PIL import Image, ImageOps

from backend.repositories import ItemRepository
from backend.services.credential_safety import normalize_structured_key, sanitize_structured_credentials
from backend.services.import_sample_bundle import _import_bundle, _load_manifest
from backend.services.sample_packs import BASE_PACKS, LEGACY_REVISIONS, base_path, pack_manifest, update_path, verified_archive


def _to_simplified(value: str) -> str:
    try:
        from opencc import OpenCC  # type: ignore

        return OpenCC("t2s").convert(value)
    except Exception:
        return value

DEFAULT_OUTPUT = ROOT / ".local-work" / "catalog-input" / "demo-data"
PUBLIC_DEMO_SOURCES = {"wuyoscar/gpt_image_2_skill", "freestylefly/awesome-gpt-image-2"}
SAMPLE_PACKAGES = tuple((base_path(name, "zh_hant"), asset[2]) for name, asset in BASE_PACKS.items())
# Keep the published filenames of the original, randomly named covers.
COVERS = json.loads((ROOT / "sample-data/demo-covers.json").read_text(encoding="utf-8"))
if not all(re.fullmatch(r"img_[a-f0-9]{16}", name) for name in COVERS.values()):
    raise ValueError("Invalid cover name")


def skill(name: int | str) -> str:
    if isinstance(name, int):
        return f"sample-gpt-image-2-skill-no-{name}-zh-hant"
    return f"sample-gpt-image-2-skill-gallery-{name}"


def case(number: int) -> str:
    return f"sample-awesome-gpt-image-2-case-{number:03d}"


FEATURED = (
    skill(46), skill(117), case(514), skill("stitch-whales"), case(450),
    skill("tide-station"), skill("light-well"), case(519), skill("tram-print"),
    case(536), skill("field-notes"), skill("swell-type"), case(474),
    skill("berry-board"), case(507), skill("sea-door"), skill("dew-lane"),
    case(497), skill("snow-brocade"), case(459), skill(50), case(441),
)
STORIES = {
    "generate": (skill(162), case(440)),
    "stickers": (case(37) + "-zh-hant", case(40) + "-zh-hant"),
    "winter": (skill(65), skill(100)), "poster": (skill(33), skill(101)),
}
PRIVATE_RUNTIME_KEYS = {
    "access_token",
    "account_id",
    "auth_mode",
    "auth_store_path",
    "authorization_code",
    "client_id",
    "code_verifier",
    "device_auth_id",
    "id_token",
    "providers",
    "refresh_token",
    "session_id",
    "token_present",
    "tokens",
    "user_code",
}
DEMO_IMAGE_MAX_WIDTH = int(os.environ.get("DEMO_IMAGE_MAX_WIDTH", "900"))
DEMO_IMAGE_QUALITY = int(os.environ.get("DEMO_IMAGE_QUALITY", "62"))


def _compress_image(source: Path, destination: Path, max_width: int = DEMO_IMAGE_MAX_WIDTH) -> tuple[int, int]:
    destination.parent.mkdir(parents=True, exist_ok=True)
    with Image.open(source) as image:
        image = ImageOps.exif_transpose(image)
        if image.mode not in {"RGB", "RGBA"}:
            image = image.convert("RGB")
        if image.width > max_width:
            ratio = max_width / image.width
            height = max(1, round(image.height * ratio))
            image = image.resize((max_width, height), Image.Resampling.LANCZOS)
        if image.mode == "RGBA":
            background = Image.new("RGB", image.size, (255, 255, 255))
            background.paste(image, mask=image.getchannel("A"))
            image = background
        image.save(destination, "WEBP", quality=DEMO_IMAGE_QUALITY, method=6)
        return image.width, image.height


def _source_for_image(library_path: Path, image: dict) -> Path:
    for key in ("preview_path", "thumb_path", "original_path"):
        value = image.get(key)
        if value:
            candidate = library_path / value
            if candidate.exists():
                return candidate
    raise FileNotFoundError(f"No source image found for {image.get('id')}")


def _rewrite_image_record(library_path: Path, media_dir: Path, image: dict, *, featured: bool) -> dict:
    destination_rel = f"demo-data/media/{image['id']}.webp"
    destination = media_dir / f"{image['id']}.webp"
    source = _source_for_image(library_path, image)
    width, height = _compress_image(source, destination)
    thumb = destination_rel
    if featured and width > 540:
        small = destination.with_name(f"{image['id']}-small.webp")
        _compress_image(source, small, 540)
        thumb = f"demo-data/media/{small.name}"
    rewritten = dict(image)
    rewritten.update({
        "original_path": destination_rel,
        "preview_path": destination_rel,
        "thumb_path": thumb,
        "remote_url": None,
        "width": width,
        "height": height,
        "file_sha256": None,
    })
    return rewritten


def build_demo_titles(detail: dict) -> dict[str, str]:
    """Build demo-only localized display titles without changing app DB/API schema."""
    title = str(detail.get("title") or "").strip()
    titles = {
        "zh_hant": title,
        "zh_hans": _to_simplified(title),
    }
    english_prompt = next(
        (
            str(prompt.get("text") or "").strip()
            for prompt in detail.get("prompts", [])
            if prompt.get("language") == "en" and str(prompt.get("text") or "").strip()
        ),
        "",
    )
    if english_prompt and "\n" not in english_prompt and len(english_prompt) <= 96:
        titles["en"] = english_prompt
    return {key: value for key, value in titles.items() if value}


def _demo_id(kind: str, *parts: str) -> str:
    key = json.dumps(parts, ensure_ascii=False, separators=(",", ":"))
    return f"{kind}_{hashlib.sha256(key.encode('utf-8')).hexdigest()[:24]}"


def _stable_cluster(cluster: dict) -> dict:
    return {**cluster, "id": _demo_id("clu", cluster["name"])}


def _stable_item(detail: dict) -> dict:
    detail = dict(detail)
    item_id = _demo_id("itm", detail.get("source_name") or "", detail["slug"])
    # Demo build times are not user edit times. Keep fixture dates stable.
    timestamp = "1970-01-01T00:00:00+00:00"
    detail.update(id=item_id, created_at=timestamp, updated_at=timestamp)
    if detail.get("cluster"):
        detail["cluster"] = _stable_cluster(detail["cluster"])
    detail["tags"] = [{**tag, "id": _demo_id("tag", tag["kind"], tag["name"])} for tag in detail.get("tags", [])]
    detail["prompts"] = [
        {**prompt, "id": _demo_id("prm", item_id, prompt["language"], str(index)),
         "item_id": item_id, "created_at": timestamp, "updated_at": timestamp}
        for index, prompt in enumerate(detail.get("prompts", []))
    ]
    detail["images"] = [
        {**image, "id": (COVERS.get(detail["slug"]) if index == 0 else None) or _demo_id("img", item_id, str(index)),
         "item_id": item_id, "created_at": timestamp}
        for index, image in enumerate(detail.get("images", []))
    ]
    return detail


def _rewrite_item(library_path: Path, media_dir: Path, detail: dict, titles: dict) -> dict:
    detail = _stable_item(detail)
    featured = detail["slug"] in FEATURED
    images = [_rewrite_image_record(library_path, media_dir, image, featured=featured) for image in detail.get("images", [])]
    detail = dict(detail)
    detail["images"] = images
    detail["first_image"] = images[0] if images else None
    detail["demo_titles"] = titles.get(detail["slug"]) or build_demo_titles(detail)
    return detail


def _rewrite_cluster_previews(clusters: list[dict], items: list[dict]) -> list[dict]:
    preview_by_cluster: dict[str, list[str]] = {}
    preview_item_ids_by_cluster: dict[str, list[str]] = {}
    item_count_by_cluster: dict[str, int] = {}
    for item in items:
        cluster = item.get("cluster")
        first = item.get("first_image")
        if not cluster:
            continue
        item_count_by_cluster[cluster["id"]] = item_count_by_cluster.get(cluster["id"], 0) + 1
        if not first:
            continue
        preview_by_cluster.setdefault(cluster["id"], [])
        if len(preview_by_cluster[cluster["id"]]) < 4:
            preview_by_cluster[cluster["id"]].append(first["thumb_path"])
            preview_item_ids_by_cluster.setdefault(cluster["id"], []).append(item["id"])
    rewritten = []
    for cluster in clusters:
        if cluster["id"] not in item_count_by_cluster:
            continue
        next_cluster = dict(cluster)
        next_cluster["count"] = item_count_by_cluster[cluster["id"]]
        next_cluster["preview_images"] = preview_by_cluster.get(cluster["id"], [])
        next_cluster["preview_item_ids"] = preview_item_ids_by_cluster.get(cluster["id"], [])
        rewritten.append(next_cluster)
    return rewritten


def _public_tags(items: list[dict]) -> list[dict]:
    tags_by_id: dict[str, dict] = {}
    for item in items:
        for tag in item.get("tags", []):
            tag_id = str(tag.get("id") or "")
            if not tag_id:
                continue
            public_tag = tags_by_id.setdefault(tag_id, {**tag, "count": 0})
            public_tag["count"] += 1
    return sorted(tags_by_id.values(), key=lambda tag: str(tag.get("name") or "").casefold())


def write_json(path: Path, data: object) -> None:
    path.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8", newline="\n")


def _strip_private_runtime_fields(value):
    if isinstance(value, dict):
        return {
            key: _strip_private_runtime_fields(child)
            for key, child in value.items()
            if normalize_structured_key(key) not in PRIVATE_RUNTIME_KEYS
        }
    if isinstance(value, list):
        return [_strip_private_runtime_fields(child) for child in value]
    return value


def _public_item(detail: dict) -> dict:
    public_detail = _strip_private_runtime_fields(detail)
    for prompt in public_detail.get("prompts", []):
        if isinstance(prompt, dict) and isinstance(prompt.get("provenance"), dict):
            prompt["provenance"] = sanitize_structured_credentials(
                prompt["provenance"],
                redact_image_data=True,
            )
    return public_detail


def _write_credits(output: Path, items: list[dict]) -> None:
    lines = [
        "Image Prompt Library • Sample credits",
        "Images are resized and converted to WebP. Titles and prompts include translated versions.",
        "Creators retain rights in their work. Repository licenses may not cover individual contributions.",
        "Names follow each gallery's attribution. A curator may differ from the original creator.",
        "", "Original wuyoscar/gpt_image_2_skill gallery documentation: CC BY 4.0",
    ]
    related = {}
    for package, (repository, commit) in LEGACY_REVISIONS.items():
        manifest = pack_manifest(update_path(package), package)
        source = manifest["source"]
        for part in (pack_manifest(base_path(package, "zh_hant"), package), manifest):
            related.update({item["slug"]: item.get("additional_sources", []) for item in part["items"]})
        lines.extend(["", f"https://github.com/{repository}/tree/{commit}",
                      f"{source['url']}/tree/{source['commit']}", source["license_url"]])
        if source.get("terms_url"):
            lines.append(source["terms_url"])
    for name in ("wuyoscar-gpt_image_2_skill-v1-LICENSE", "wuyoscar-GPT-Image2-Skill-LICENSE",
                 "freestylefly-awesome-gpt-image-2-LICENSE"):
        lines.extend(["", name, (ROOT / "sample-data/licenses" / name).read_text(encoding="utf-8")])
    for item in items:
        lines.extend(["", item["title"], item["author"], item["source_url"], *related.get(item["slug"], [])])
    (output / "credits.txt").write_text("\n".join(lines) + "\n", encoding="utf-8", newline="\n")


def _write_demo(library_path: Path, output: Path, titles: dict | None = None, *, full: bool = False) -> None:
    repo = ItemRepository(library_path)
    media_dir = output / "media"
    media_dir.mkdir(parents=True, exist_ok=False)

    item_list = repo.list_items(limit=1000, offset=0)
    # Shipped order is v1 then v2. Retain it independently of random database
    # IDs and the clock, so the full collection opens on the newest additions.
    order = {slug: index for index, slug in enumerate(titles or {})}
    public_items = sorted(
        (item for item in item_list.items if item.source_name in PUBLIC_DEMO_SOURCES),
        key=lambda item: (-order.get(item.slug, -1), item.source_name or "", item.slug),
    )
    items = [
        _rewrite_item(
            library_path,
            media_dir,
            _public_item(repo.get_item(item.id).model_dump(mode="json")),
            titles or {},
        )
        for item in public_items
    ]
    clusters = _rewrite_cluster_previews([_stable_cluster(cluster.model_dump(mode="json")) for cluster in repo.list_clusters()], items)
    clusters.sort(key=lambda cluster: (cluster["sort_order"], cluster["name"], cluster["id"]))
    tags = _public_tags(items)
    sources = sorted({item.source_name for item in public_items if item.source_name})
    source_label = "; ".join(sources) if sources else "sample data"
    metadata = {
        "title": "Image Prompt Library online sandbox",
        "mode": "read-only",
        "image_note": "Images are compressed for the web demo.",
        "source": source_label,
        "item_count": len(items),
        "image_max_width": DEMO_IMAGE_MAX_WIDTH,
        "image_quality": DEMO_IMAGE_QUALITY,
    }

    if full:
        by_slug = {item["slug"]: item for item in items}
        if len(by_slug) != len(items) or len(items) != item_list.total or not all(i["first_image"] for i in items):
            raise ValueError("Incomplete or duplicate gallery records")
        selected = [by_slug[slug] for slug in FEATURED]
        stories = {key: [by_slug[slug] for slug in slugs] for key, slugs in STORIES.items()}
        for key in ("generate", "stickers"):
            prompts = [next(p["text"] for p in item["prompts"] if p.get("is_original")) for item in stories[key]]
            if prompts[0] != prompts[1]:
                raise ValueError(f"Different source prompts in {key}")
        for key in ("winter", "poster"):
            a, b = (item["first_image"] for item in stories[key])
            if a["width"] * b["height"] != a["height"] * b["width"]:
                raise ValueError(f"Mismatched aspect ratios in {key}")
        write_json(output / "featured.json", {"items": selected, "total": len(items)})
        write_json(output / "stories.json", stories)
        _write_credits(output, items)
    write_json(output / "items.json", items)
    write_json(output / "clusters.json", clusters)
    write_json(output / "tags.json", tags)
    write_json(output / "metadata.json", metadata)
    print(f"Exported {len(items)} items to {output}")
    print(f"Compressed media files: {len(list(media_dir.glob('*.webp')))}")


def export_demo(
    sample_images: Path, awesome_images: Path, output: Path = DEFAULT_OUTPUT, *,
    sample_update: Path | None = None, awesome_update: Path | None = None,
) -> None:
    """Build only from pinned sample archives, never an existing Library."""
    if output.resolve().is_relative_to((ROOT / "frontend").resolve()):
        raise ValueError("Keep the full catalog outside frontend. Use .local-work/catalog-input/demo-data.")
    if bool(sample_update) != bool(awesome_update):
        raise ValueError("Supply both sample updates together")
    inputs = list(zip((sample_images, awesome_images), SAMPLE_PACKAGES, BASE_PACKS, strict=True))
    if sample_update and awesome_update:
        for archive, package in zip((sample_update, awesome_update), BASE_PACKS, strict=True):
            manifest = update_path(package)
            inputs.append((archive, (manifest, None), package))
    with tempfile.TemporaryDirectory(prefix="image-prompt-library-demo-") as directory, ExitStack() as stack:
        library = Path(directory) / "library"
        try:
            verified = []
            titles = {}
            for path, (manifest, digest), package in inputs:
                data = pack_manifest(manifest, package) if sample_update else _load_manifest(manifest)
                expected = digest if digest is not None else data["archive_sha256"]
                bundle = stack.enter_context(verified_archive(path, ("", path.name, expected), data))
                verified.append((manifest, data, bundle))
                for item in data["items"]:
                    if "titles" in item:
                        titles[item["slug"]] = item["titles"]
            if sample_update:
                required = set(FEATURED).union(*STORIES.values())
                if missing := required.difference(titles):
                    raise ValueError(f"Missing public examples: {sorted(missing)}")
            if output.exists() and any(output.iterdir()):
                raise FileExistsError("Export to a new directory before reviewing and replacing existing demo files.")
            for manifest, data, bundle in verified:
                result = _import_bundle(manifest, manifest.parent, library, archive=bundle, locale="zh_hant", manifest=data)
                if result.item_count != len(data["items"]) or result.image_count != result.item_count:
                    raise ValueError(f"Incomplete sample import for {manifest.name}")
            _write_demo(library, output, titles, full=bool(sample_update))
        finally:
            # Existing repository helpers leave SQLite connections to GC; release
            # their handles before TemporaryDirectory removes the DB on Windows.
            gc.collect()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Build the local catalog from verified sample archives without accessing an existing library.")
    parser.add_argument("--sample-images", type=Path, required=True)
    parser.add_argument("--awesome-images", type=Path, required=True)
    parser.add_argument("--sample-update", type=Path, required=True)
    parser.add_argument("--awesome-update", type=Path, required=True)
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT, help="New or empty local directory (default: .local-work/catalog-input/demo-data)")
    args = parser.parse_args()
    export_demo(args.sample_images, args.awesome_images, args.output, sample_update=args.sample_update, awesome_update=args.awesome_update)
