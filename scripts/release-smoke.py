"""Compare downloaded release files and reopen a synthetic card across an upgrade."""

from contextlib import closing
from dataclasses import asdict
import hashlib
from io import BytesIO
import json
import os
from pathlib import Path
import socket
import sqlite3
import subprocess
import sys
import time
from urllib.request import build_opener, ProxyHandler


ITEM = "itm_release_smoke"
PROMPT = "A green square on paper"


def asset_digest(directory, version):
    # Fixed order and fixed-length digests bind the archive to both sidecars.
    digest = hashlib.sha256()
    for suffix in (".tar.gz", ".tar.gz.sha256", ".manifest.json"):
        path = directory / f"image-prompt-library-{version}{suffix}"
        file_hash = hashlib.sha256()
        with path.open("rb") as stream:
            for block in iter(lambda: stream.read(1024 * 1024), b""):
                file_hash.update(block)
        digest.update(file_hash.digest())
    return digest.hexdigest()


def read_ledger(database):
    with closing(sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True)) as db:
        return [row[0] for row in db.execute("SELECT version FROM schema_migrations ORDER BY rowid")]


def first_launch(root, library, command):
    from backend.services.library_archives import verify_backup

    prefix = root.parents[2]
    backups = prefix.with_name(prefix.name + ".backups")
    before = read_ledger(library / "db.sqlite")
    if not before[-1].startswith("012_") or any(backups.glob("*.tar.gz")):
        raise SystemExit("Expected the untouched v0.12.0 database and a clean backup location.")
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    args = [command, "start", "--host", "127.0.0.1", "--port", str(port)]
    if os.name == "nt":
        subprocess.run([*args, "--no-browser"], check=True, timeout=120)
    else:
        server = subprocess.Popen(args)
    try:
        client = build_opener(ProxyHandler({}))

        def get(route):
            with client.open(f"http://127.0.0.1:{port}/api/{route}", timeout=3) as response:
                return json.load(response)

        deadline = time.monotonic() + 60
        while True:
            try:
                health = get("health")
                break
            except OSError:
                if time.monotonic() >= deadline or (os.name != "nt" and server.poll() is not None):
                    raise
                time.sleep(0.25)
        if not health.get("ok") or health.get("version") != root.name:
            raise SystemExit("Installed launcher did not serve the candidate.")
        if Path(get("config")["library_path"]).resolve() != library.resolve():
            raise SystemExit("The candidate served a different library.")
        card = get(f"items/{ITEM}")
        if card["prompts"][0]["text"] != PROMPT or len(card["images"]) != 1:
            raise SystemExit("The running app did not return the baseline card.")
    finally:
        if os.name == "nt":
            subprocess.run([command, "stop"], check=True, timeout=60)
        else:
            server.terminate()
            server.wait(timeout=30)

    archive, = backups.glob("*.tar.gz")
    if verify_backup(archive)["migrations"] != before:
        raise SystemExit("Automatic backup did not preserve the pre-upgrade schema.")
    old = root.with_name("v0.12.0")
    python = old / ".venv" / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    subprocess.run([python, "-I", old / "scripts/library-archive.py", "verify-backup", archive,
                    "--library", library], check=True, timeout=60)


def main():
    if sys.argv[1] == "assets":
        directory, version, *expected = sys.argv[2:]
        actual = asset_digest(Path(directory), version)
        if expected and expected != [actual]:
            raise SystemExit("Installer downloads differ from the verified release assets.")
        print(actual)
        return
    stage, app, folder, *args = sys.argv[1:]
    root, library = Path(app).resolve(), Path(folder)
    if stage not in {"seed", "launch", "upgraded", "recovered"}:
        raise SystemExit("Unknown smoke stage.")
    sentinel = library / "originals" / "release-smoke-sentinel.txt"
    if sentinel.read_text(encoding="utf-8-sig").strip() != "release-smoke":
        raise SystemExit("Expected the isolated release smoke library.")
    sys.path.insert(0, str(root))
    from backend.db import MIGRATIONS
    from backend.repositories import ItemRepository, StoredImageInput
    from backend.schemas import ItemCreate, PromptIn
    from backend.services.image_store import store_image
    from PIL import Image

    database = library / "db.sqlite"
    if stage == "launch":
        first_launch(root, library, *args)
    if stage == "seed":
        if database.exists() or not MIGRATIONS[-1].startswith("012_"):
            raise SystemExit("Expected a fresh v0.12.0 installation.")
        repo = ItemRepository(library)
        repo.create_item(ItemCreate(title="Release smoke", prompts=[PromptIn(language="en", text=PROMPT)]),
                         forced_id=ITEM)
        with BytesIO() as data:
            Image.new("RGB", (8, 8), "seagreen").save(data, "PNG")
            stored = store_image(library, data.getvalue())
        repo.add_image(ITEM, StoredImageInput(**asdict(stored)))

    # Opening the repository runs migrations. Check the existing ledger first
    # so a missing restore or an accidental upgrade cannot pass as recovery.
    ledger = read_ledger(database)
    if ledger != MIGRATIONS or ("013_item_write_receipts.sql" in ledger) != (stage in {"launch", "upgraded"}):
        raise SystemExit("Unexpected release smoke database version.")
    item = ItemRepository(library).get_item(ITEM)
    if item.title != "Release smoke" or [prompt.text for prompt in item.prompts] != [PROMPT]:
        raise SystemExit("The original card or prompt was lost.")
    image, = item.images
    original = (library / image.original_path).read_bytes()
    if hashlib.sha256(original).hexdigest() != image.file_sha256:
        raise SystemExit("The original file changed.")
    with Image.open(BytesIO(original)) as picture:
        if picture.size != (8, 8) or picture.getpixel((0, 0)) != (46, 139, 87):
            raise SystemExit("The original picture could not be reopened.")
    print(f"{stage} - {ledger[-1]} - card, prompt and original verified")


if __name__ == "__main__":
    main()
