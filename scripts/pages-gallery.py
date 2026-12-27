"""Prepare the reviewed web collection from fixed upstream revisions, outside the app."""
import argparse
import hashlib
import io
import json
import re
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import quote, urlsplit
from urllib.request import urlopen

from PIL import Image, ImageOps

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "frontend/collection"
STARTER = "wuyoscar/GPT-Image2-Skill"
SECOND = "freestylefly/awesome-gpt-image-2"
EDITIONS = {
    "B2": (SECOND, "1622bb6547f7044acfcc7391af548e72d1b47029"),
    "A2": (STARTER, "a43ac26e6bd26bd58fafefa49e789321c68192f4"),
    "B1": (SECOND, "3b72a5326010ffd9efedd3d57d2f292b13fff304"),
    "A1": (STARTER, "74a665173a19e461fa08f84ae76d800f85d2dd1e"),
}
CONTACT = "https://github.com/EddieTYP/image-prompt-library/issues/new"
MAX_BYTES = 25 * 1024 * 1024


def read(name):
    return json.loads((SOURCE / (name + ".json")).read_bytes())


def source_url(row):
    repo, ref = EDITIONS[row["edition"]]
    path = row["image"]
    if not re.fullmatch(r"(?:docs|data/images)/[\w./ -]+\.(?:png|jpg|jpeg|webp)", path, re.I) or ".." in path:
        raise ValueError(f"Invalid upstream path for {row['slug']}")
    if not re.fullmatch("[a-f0-9]{64}", row["sha256"]):
        raise ValueError("Invalid media checksum")
    return f"https://raw.githubusercontent.com/{repo}/{ref}/{quote(path)}"


def original(row, cache):
    url = source_url(row)
    digest = row["sha256"]
    file = cache / digest
    if file.is_symlink():
        raise ValueError("Unexpected cache link")
    if file.is_file():
        data = file.read_bytes()
    else:
        for attempt in range(4):
            try:
                with urlopen(url, timeout=45) as response:
                    data = response.read(MAX_BYTES + 1)
                break
            except OSError:
                if attempt == 3:
                    raise
                time.sleep(2 ** attempt)
    if len(data) > MAX_BYTES or hashlib.sha256(data).hexdigest() != digest:
        raise ValueError(f"Image mismatch for {row['slug']}")
    if not file.exists():
        file.write_bytes(data)
    return data


def picture(row, cache, media, featured):
    key = row["sha256"]
    with Image.open(io.BytesIO(original(row, cache))) as source:
        image = ImageOps.exif_transpose(source)
        if image.mode != "RGB":
            foreground = image.convert("RGBA")
            image = Image.new("RGB", foreground.size, "white")
            image.paste(foreground, mask=foreground.getchannel("A"))
        sizes = {}
        for width in ([900, 540] if key in featured else [900]):
            frame = image
            if image.width > width:
                frame = image.resize((width, round(image.height * width / image.width)), Image.Resampling.LANCZOS)
            name = f"{key}-{width}.webp"
            frame.save(media / name, "WEBP", quality=62, method=6)
            sizes[width] = ("demo-data/media/" + name, *frame.size)
    return key, sizes


def selection():
    layout = read("selection")
    rows = []
    for edition in EDITIONS:
        for row in read(edition):
            if row["edition"] != edition or not row["author"] or not row["links"]:
                raise ValueError("Missing source credit")
            source_url(row)
            for link in row["links"]:
                parts = urlsplit(link)
                if (parts.scheme != "https" or not parts.hostname or parts.username is not None
                        or "\\" in link or any(c.isspace() for c in link)):
                    raise ValueError("Invalid credit URL")
            rows.append(row)
    by_slug = {row["slug"]: row for row in rows}
    picks = layout["featured"]
    if len(rows) != len(by_slug) or len(set(picks)) != len(picks):
        raise ValueError("Duplicate gallery entry")
    return layout, rows, {by_slug[slug]["sha256"] for slug in picks}


def identity(kind, *parts):
    raw = json.dumps(parts, ensure_ascii=False, separators=(",", ":")).encode()
    return kind + "_" + hashlib.sha256(raw).hexdigest()[:24]


def write_gallery(output, layout, rows, images):
    def write(name, data):
        text = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
        (output / f"{name}.json").write_text(text + "\n", encoding="utf-8", newline="\n")

    credits = [
        "Image Prompt Library · Gallery credits",
        "For a credit correction or removal, please send the work link and the requested change.",
        CONTACT, "", "Creators retain rights in their work. Some credits identify the curator.",
        "Images are resized and converted to WebP. Titles and prompts include translations.",
        "The original starter gallery documentation is credited under CC BY 4.0.",
        "Individual works and their source terms are separate from the app license.",
    ]
    for edition, (repo, ref) in EDITIONS.items():
        credits.append(f"{edition} · https://github.com/{repo}/tree/{ref}")
    credits.extend([
        f"Starter terms · https://github.com/{STARTER}/blob/{EDITIONS['A1'][1]}/skills/gpt-image/SKILL.md#L145-L147",
        f"Community sources · https://github.com/{SECOND}/blob/{EDITIONS['B2'][1]}/docs/disclaimer.md",
    ])
    for notice in sorted((ROOT / "sample-data/licenses").glob("*-LICENSE")):
        credits.extend(["", notice.name, notice.read_text(encoding="utf-8")])
    groups = {names["zh_hant"]: dict(id=identity("clu", names["zh_hant"]), name=names["zh_hant"], names=names)
              for names in layout["categories"]}
    catalog = {}
    tags = {}
    timestamp = "1970-01-01T00:00:00Z"
    for row in rows:
        repo, ref = EDITIONS[row["edition"]]
        slug = row["slug"]
        source = "wuyoscar/gpt_image_2_skill" if repo == STARTER else repo
        key = identity("itm", source, slug)
        sizes = images[row["sha256"]]
        path, width, height = sizes[900]
        photo = dict(id=identity("img", key, "0"), item_id=key, original_path=path, preview_path=path,
                     thumb_path=sizes.get(540, sizes[900])[0], width=width, height=height, role="result_image",
                     sort_order=0, created_at=timestamp)
        prompts = [dict(p, id=identity("prm", key, p["language"], str(i)), item_id=key,
                        created_at=timestamp, updated_at=timestamp) for i, p in enumerate(row["prompts"])]
        labels = []
        for name in row["tags"]:
            tag = tags.setdefault(name, dict(id=identity("tag", "general", name), name=name, kind="general", count=0))
            tag["count"] += 1
            labels.append(tag)
        title = row["titles"]["zh_hant"]
        catalog[slug] = dict(id=key, title=title, slug=slug, demo_titles=row["titles"], source_name=source,
                             source_url=row["links"][0], author=row["author"], model=row["model"],
                             cluster=groups[row["category"]], tags=labels, prompts=prompts,
                             prompt_snippet=prompts[0]["text"][:140], first_image=photo, images=[photo],
                             created_at=timestamp, updated_at=timestamp, archived=False, favorite=False, rating=0)
        credits.extend(["", title, row["author"], f"{repo} · {row['edition']}", *row["links"],
                        f"https://github.com/{repo}/blob/{ref}/{quote(row['image'])}"])
    items = list(catalog.values())
    clusters = []
    for group in groups.values():
        members = [item for item in items if item["cluster"] == group]
        clusters.append(dict(group, count=len(members), sort_order=len(clusters),
                             preview_images=[i["first_image"]["thumb_path"] for i in members[:4]],
                             preview_item_ids=[i["id"] for i in members[:4]]))
    write("clusters", clusters)
    write("tags", sorted(tags.values(), key=lambda t: t["name"].casefold()))
    write("items", items)
    write("featured", dict(total=len(items), items=[catalog[k] for k in layout["featured"]]))
    write("stories", {k: [catalog[s] for s in pair] for k, pair in layout["stories"].items()})
    write("metadata", dict(mode="read-only", item_count=len(items), sources=[STARTER, SECOND]))
    (output / "credits.txt").write_text("\n".join(credits) + "\n", encoding="utf-8", newline="\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    layout, rows, featured = selection()
    args.cache.mkdir(exist_ok=True, parents=True)
    output = args.output
    media = output / "media"
    media.mkdir(parents=True, exist_ok=False)
    unique = {row["sha256"]: row for row in rows}
    with ThreadPoolExecutor(max_workers=5) as pool:
        images = dict(pool.map(lambda row: picture(row, args.cache, media, featured), unique.values()))
    write_gallery(output, layout, rows, images)
    print(f"{len(rows)} entries, {len(images)} source images")


if __name__ == "__main__":
    main()
