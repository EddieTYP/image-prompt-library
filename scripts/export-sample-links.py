"""Build a stand-alone source directory without opening a library or any media."""
import argparse
import json
import sys
import unicodedata
from pathlib import Path
from urllib.parse import urlsplit
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from backend.services.sample_packs import BASE_PACKS, base_path, pack_manifest, update_path

# These catalog titles contain an entire short prompt. Use independent labels
# in the link directory without changing the installed titles or translations.
DIRECTORY_TITLES = {
    ("B167", 1): {"zh_hant": "社交平台上的玄武門之變", "zh_hans": "社交平台上的玄武门之变"},
    ("B190", 1): {"zh_hant": "咖啡機的產品陳列"},
    ("B192", 1): {"zh_hant": "智能眼鏡的產品展示"},
}


def _normalized(text: str) -> str:
    return "".join(unicodedata.normalize("NFKC", text).casefold().split())


def references():
    rows = []
    prompts = set()
    for group, package in zip("AB", BASE_PACKS, strict=True):
        for part, path in enumerate((base_path(package, "zh_hant"), update_path(package)), 1):
            for item in pack_manifest(path, package)["items"]:
                prompts.update(_normalized(prompt["text"]) for prompt in item["prompts"])
                links = list(dict.fromkeys([item["source_url"], *item.get("additional_sources", [])]))
                for link in links:
                    parsed = urlsplit(link)
                    if (parsed.scheme != "https" or not parsed.hostname or parsed.username is not None
                            or "\\" in link or any(c.isspace() for c in link)):
                        raise ValueError(f"Invalid reference for {item['id']}")
                # Only display metadata. Never serialize a full manifest row here.
                key = group + str(item["number"])
                if not item.get("titles"):
                    raise ValueError(f"Missing local title translations for {package}. Supply its v2 locales file.")
                title = {lang: item["titles"][lang] for lang in ("zh_hant", "zh_hans", "en")}
                title.update(DIRECTORY_TITLES.get((key, part), {}))
                rows.append({"id": key, "part": part, "title": title, "credit": item["author"], "links": links})

    # A display label can also reproduce a prompt from a different work.
    prompts.discard("")
    for row in rows:
        for value in (*row["title"].values(), row["credit"], *row["links"]):
            text = _normalized(value)
            if any(len(p) <= len(text) and p in text for p in prompts):
                raise ValueError(f"Reference for {row['id']} contains a full prompt")
    return rows


def export(output: Path):
    rows = references()
    if not rows or len({(row["id"], row["part"]) for row in rows}) != len(rows):
        raise ValueError("Empty directory or duplicate sample number within a revision")
    template = (ROOT / "sample-data/sources.html").read_text(encoding="utf-8")
    data = json.dumps(rows, ensure_ascii=False, separators=(",", ":")).replace("<", r"\u003c")
    page = template.replace("<!--SOURCE-DATA-->", data).encode("utf-8")
    output.mkdir(parents=True, exist_ok=False)
    (output / "index.html").write_bytes(page)
    with ZipFile(output / "sample-sources.zip", "x") as archive:
        info = ZipInfo("index.html")
        info.create_system = 3
        archive.writestr(info, page, compress_type=ZIP_DEFLATED)
    print(f"{len(rows)} references in {output}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True, help="New directory")
    export(parser.parse_args().output)
