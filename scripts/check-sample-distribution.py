"""Check the exact collection of sample files against a reviewed distribution record."""
import argparse
import hashlib
import json
import os
import runpy
import subprocess
from pathlib import Path
from urllib.parse import urlsplit

SAMPLE_NOTICES = runpy.run_path(str(Path(__file__).with_name("verify-release-assets.py")))["SAMPLE_NOTICES"]


def check_source(paths) -> None:
    """Check the index so ignored local packs cannot mask already tracked files."""
    allowed = SAMPLE_NOTICES | {
        "sample-data/README.md", "sample-data/demo-covers.json",
        "sample-data/distribution.json", "sample-data/sources.html",
    }
    public_text = {f"frontend/collection/{key}.json" for key in ("A1", "A2", "B1", "B2", "selection")}
    count = 0
    for path in paths:
        name = path.replace("\\", "/").casefold()
        if (name.startswith(("frontend/public/demo-data/", "docs/assets/screenshots/", ".local-work/", "packs/"))
                or name == "docs/assets/generation-matrix/chatgpt-codex-impasto-florals-2026-05-01/results.json"
                or (name.startswith("frontend/collection/") and path not in public_text)
                or name.endswith(".zip") or (name.startswith("sample-data/") and path not in allowed)):
            count += 1
    if count:
        raise SystemExit(f"Found {count} local sample or archive paths in the index. See sample-data/ATTRIBUTION.md.")


def installer_digest(root: Path) -> str:
    # Review the shipped credits and the importer that selects the downloads.
    # The unbundled local catalog must never expand a public approval.
    entries = []
    for name in sorted(SAMPLE_NOTICES | {"backend/services/sample_packs.py"}):
        file = root / name
        if not file.is_file() or file.resolve() != root.resolve() / name:
            raise ValueError(f"Missing or linked installer input: {name}")
        data = file.read_bytes().replace(b"\r\n", b"\n")
        entries.append((name, hashlib.sha256(data).hexdigest()))
    return hashlib.sha256(json.dumps(entries, separators=(",", ":")).encode()).hexdigest()


def digest(directory: Path) -> str:
    entries = []
    if directory.is_symlink() or not directory.is_dir():
        raise ValueError(f"Missing or linked sample directory: {directory}")
    for file in sorted(directory.rglob("*"), key=lambda path: path.relative_to(directory).as_posix()):
        if file.is_symlink():
            raise ValueError(f"Linked sample path: {file}")
        if file.is_dir():
            continue
        if not file.is_file() or file.suffix.lower() == ".zip":
            raise ValueError(f"Unexpected sample attachment: {file}")
        entries.append((file.relative_to(directory).as_posix(), hashlib.sha256(file.read_bytes()).hexdigest()))
    if not entries:
        raise ValueError("Empty sample directory")
    return hashlib.sha256(json.dumps(entries, separators=(",", ":")).encode()).hexdigest()


def reviewed(record, actual: str) -> bool:
    if not isinstance(record, dict) or record.get("sha256") != actual:
        return False
    evidence = urlsplit(record.get("evidence") or "")
    return evidence.scheme == "https" and bool(evidence.hostname) and evidence.username is None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("surface", choices=("demo", "community", "installer", "source"))
    parser.add_argument("--pages-output", action="store_true", help="Report a pending Pages review as a skipped deploy")
    args = parser.parse_args()
    website = args.surface in ("demo", "community")
    if args.pages_output and not website:
        parser.error("--pages-output is only valid for a website build")
    if args.surface == "source":
        paths = subprocess.check_output(["git", "ls-files", "--cached", "-z", "--full-name"])
        check_source(os.fsdecode(paths).split("\0"))
        print("No local sample payloads in the Git index.")
        return
    if website:
        directory = Path("frontend/dist/demo-data")
        leaves = {"index.html", "LICENSE.txt", "NOTICE.txt"}
        folders = {"assets", "fonts", "demo-data"}
        if {p.name for p in directory.parent.iterdir()} != leaves | folders:
            raise SystemExit("Unexpected demo layout or missing notices")
        for child in directory.parent.iterdir():
            if child.is_symlink() or not (child.is_file() if child.name in leaves else child.is_dir()):
                raise SystemExit(f"Unexpected demo path: {child}")
        for folder, extensions in (("assets", {".css", ".js"}), ("fonts", {".woff2", ".txt"})):
            for child in (directory.parent / folder).iterdir():
                if child.is_symlink() or not child.is_file() or child.suffix not in extensions:
                    raise SystemExit(f"Unexpected static asset: {child}")
                if folder == "fonts" and child.suffix == ".txt" and child.name != "OFL.txt":
                    raise SystemExit(f"Unexpected font notice: {child}")
        actual = digest(directory)
    else:
        actual = installer_digest(Path.cwd())
    records = json.loads(Path("sample-data/distribution.json").read_text(encoding="utf-8"))
    print(f"{args.surface} sample SHA-256: {actual}")
    allowed = reviewed(records.get(args.surface), actual)
    if website and args.pages_output:
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
            print(f"publish={str(allowed).lower()}", file=output)
        if not allowed:
            print("::warning::Sample review pending. Keeping the existing Pages site online.")
    elif not allowed:
        raise SystemExit(f"No matching redistribution review for {args.surface}. See sample-data/ATTRIBUTION.md.")


if __name__ == "__main__":
    main()
