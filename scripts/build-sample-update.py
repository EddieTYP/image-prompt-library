"""Rebuild an additions-only ZIP from a pinned public source checkout."""

import argparse
import hashlib
import sys
import zipfile
from pathlib import Path, PurePosixPath

ROOT = Path(__file__).resolve().parents[1] / "sample-data"
LICENSES = {
    "gpt-image-2-skill": "wuyoscar-GPT-Image2-Skill-LICENSE",
    "awesome-gpt-image-2": "freestylefly-awesome-gpt-image-2-LICENSE",
}


def build_archive(source: Path, package: str, manifest: dict, output: Path) -> str:
    """Use deterministic ZIP entries, independent of the checkout's mtimes."""
    source = source.resolve(strict=True)
    credits = [
        manifest["source"]["url"], f"Revision {manifest['source']['commit']}",
        "Includes community material. Individual creators retain their rights.",
        "Translated prompt variants are supplied with the application.",
        "Original images are unmodified. See each source for third-party terms.",
    ]
    if manifest["source"].get("terms_url"):
        credits.append(manifest["source"]["terms_url"])
    output.mkdir(parents=True, exist_ok=True)
    path = output / f"{package}-additions-v2.zip"
    with zipfile.ZipFile(path, "x", compression=zipfile.ZIP_STORED) as bundle:
        for item in sorted(manifest["items"], key=lambda entry: entry["image"]):
            image = item["image"]
            original = (source / item["source_file"]).resolve(strict=True)
            if not original.is_relative_to(source) or "\\" in image or ":" in image or (
                PurePosixPath(image).is_absolute() or ".." in PurePosixPath(image).parts
            ):
                raise ValueError(f"Invalid sample path for {item['id']}")
            content = original.read_bytes()
            if hashlib.sha256(content).hexdigest() != item["image_sha256"]:
                raise ValueError(f"Image checksum mismatch for {image}")
            info = zipfile.ZipInfo(image)
            info.create_system = 3
            bundle.writestr(info, content)
            credits.extend(["", image, item["author"], item["source_url"], *item.get("additional_sources", [])])
        for filename, content in (
            ("LICENSE", (ROOT / "licenses" / LICENSES[package]).read_text(encoding="utf-8")),
            ("CREDITS.txt", "\n".join(credits) + "\n"),
        ):
            info = zipfile.ZipInfo(filename)
            info.create_system = 3
            bundle.writestr(info, content.encode("utf-8"))
    digest = hashlib.sha256()
    with path.open("rb") as archive:
        for part in iter(lambda: archive.read(1024 * 1024), b""):
            digest.update(part)
    return digest.hexdigest()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("package", choices=LICENSES)
    parser.add_argument("--source", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    sys.path.insert(0, str(ROOT.parent))
    from backend.services.sample_packs import pack_manifest, update_path
    data = pack_manifest(update_path(args.package), args.package)
    sha = build_archive(args.source, args.package, data, args.output)
    if sha != data["archive_sha256"]:
        raise SystemExit("Archive differs from the pinned release. Do not distribute.")
    print(f"{args.package} · {len(data['items'])} images · {sha}")
