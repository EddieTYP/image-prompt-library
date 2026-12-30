"""Prepare and verify a reviewed GitHub release body from the checked-out source."""

import argparse
import json
import os
from pathlib import Path
import re
from urllib.parse import quote, unquote, urlsplit


MARKER = "<!-- release-notes -->"


def release_notes(version):
    root = Path.cwd()
    source = root / "docs" / "releases" / f"{version}.md"
    text = source.read_text(encoding="utf-8") if source.is_file() else ""
    header, marker, body = text.partition(MARKER)
    if not marker:
        if version in {"v0.13.0", "v0.13.1", "v0.14.0"}:
            raise ValueError(f"The {version} release requires its reviewed notes.")
        return None  # Tags without an opted-in page use GitHub's generated notes.
    title = header.partition("\n")[0].removeprefix("# ").strip()
    if not title.startswith(version + " ") or not body.strip() or MARKER in body:
        raise ValueError(f"Invalid release heading or body in {source.name}")

    repository = os.environ["GITHUB_REPOSITORY"]
    commit = os.environ["GITHUB_SHA"]

    def pin(match):
        label, target = match.groups()
        url = urlsplit(target)
        if url.scheme == "https" and url.netloc:
            return match[0]
        if url.scheme or url.netloc or url.path.startswith("/") or url.query:
            raise ValueError(f"Unsupported release link: {target}")
        path = (source.parent / unquote(url.path)).resolve() if url.path else source
        if not path.is_relative_to(root) or not path.is_file():
            raise ValueError(f"Missing or out-of-tree release link: {target}")
        prefix = (f"https://raw.githubusercontent.com/{repository}/{commit}/" if label.startswith("!")
                  else f"https://github.com/{repository}/blob/{commit}/")
        fragment = f"#{url.fragment}" if url.fragment else ""
        return f"{label}({prefix}{quote(path.relative_to(root).as_posix())}{fragment})"

    # Release pages use simple inline Markdown links and images. Releases have no
    # source directory, so pin both to the same commit as the three assets.
    rendered = re.sub(r"(!?\[[^\]\n]*\])\(([^)\n]+)\)", pin, body.strip())
    return title, rendered


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("version")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--output", type=Path)
    mode.add_argument("--verify", type=Path)
    args = parser.parse_args()
    notes = release_notes(args.version)
    if notes is None:
        return
    title, body = notes
    if args.verify:
        release = json.loads(args.verify.read_text(encoding="utf-8"))
        actual = (release.get("body") or "").replace("\r\n", "\n").strip()
        if release.get("name") != title or actual != body:
            raise SystemExit("Release title or body differs from the reviewed notes.")
    else:
        args.output.write_text(body, encoding="utf-8")
        print(f"title={title}")
        print(f"body_path={args.output}")


if __name__ == "__main__":
    main()
