import json
import runpy
import tarfile
import zipfile
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]


def script(name):
    return runpy.run_path(str(ROOT / "scripts" / name))


def test_source_review_checks_tracked_paths_even_if_they_are_gitignored():
    check = script("check-sample-distribution.py")["check_source"]
    check(["sample-data/README.md", "frontend/showcase/media/harbour.webp", "scripts/package-release.sh",
           "docs/assets/guide/en/library.jpg", "frontend/collection/A1.json"])
    for path in ["sample-data/manifests/en.json", "sample-data/manifests/v2/pack.json",
                 "Frontend/public/demo-DATA/items.json", ".local-work/previews/a", "extra.ZIP",
                 "docs/assets/screenshots/old-library.jpg", "frontend/collection/extra.json",
                 "frontend/collection/media/private.webp",
                 "docs/assets/generation-matrix/chatgpt-codex-impasto-florals-2026-05-01/results.json"]:
        with pytest.raises(SystemExit, match="1 local"):
            check([path])


def test_installer_review_covers_shipped_notices_and_downloader_independently(tmp_path):
    script_vars = script("check-sample-distribution.py")
    digest = script_vars["installer_digest"]
    with pytest.raises(ValueError, match="Missing"):
        digest(tmp_path)
    files = script_vars["SAMPLE_NOTICES"] | {"backend/services/sample_packs.py"}
    for name in files:
        path = tmp_path / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"Version 1\n")
    before = digest(tmp_path)
    private = tmp_path / "sample-data/manifests/v2/local.json"
    private.parent.mkdir(parents=True)
    private.write_bytes(b"Local only")
    assert digest(tmp_path) == before
    for name in files:
        (tmp_path / name).write_bytes(b"Version 2\n")
        assert digest(tmp_path) != before
        (tmp_path / name).write_bytes(b"Version 1\r\n")
        assert digest(tmp_path) == before


def test_reference_directory_is_link_only(tmp_path, preview_inputs):
    export = script("export-sample-links.py")["export"]
    dest = tmp_path / "links"
    export(dest)
    page = (dest / "index.html").read_bytes()
    with zipfile.ZipFile(dest / "sample-sources.zip") as bundle:
        assert bundle.namelist() == ["index.html"]
        assert bundle.read("index.html") == page
    payload = page.split(b'<script type="application/json" id="data">')[1].split(b"</script>")[0]
    rows = json.loads(payload)
    assert len(rows) == 735
    for row in rows:
        assert set(row) == {"id", "part", "title", "credit", "links"}
        assert set(row["title"]) == {"zh_hant", "zh_hans", "en"}
        assert row["links"] and all(url.startswith("https://") for url in row["links"])
    cards = {(r["id"], r["part"]): r for r in rows}
    assert len(cards) == 735
    with pytest.raises(FileExistsError):
        export(dest)


def test_reference_directory_pins_each_credit(private_catalog):
    rows = script("export-sample-links.py")["references"]()
    cards = {(r["id"], r["part"]): r for r in rows}
    assert len(cards) == 735
    assert ("A67", 1) in cards and ("A67", 2) not in cards
    assert ("B385", 2) not in cards and ("B400", 2) not in cards
    for number, name in ((46, "@WolfRiccardo"), (50, "EvoLinkAI"), (65, "@EddGorenstein"), (100, "OpenAI")):
        assert cards[(f"A{number}", 1)]["credit"] == name
    assert "https://x.com/liyue_ai/status/2057739894261518670" in cards[("B459", 2)]["links"]
    assert "https://lovimg.com/image-prompts/7391/100" in cards[("B519", 2)]["links"]


def test_source_title_cannot_repeat_a_prompt_even_from_another_card(preview_inputs, tmp_path, monkeypatch):
    export = script("export-sample-links.py")["export"]
    original = export.__globals__["pack_manifest"]
    calls = 0

    def overlap(*args, **kwargs):
        nonlocal calls
        part = original(*args, **kwargs)
        calls += 1
        if calls == 1:
            part["items"][0]["titles"]["zh_hant"] = "Print • FULL　ＷＩＤＴＨ title"
        if calls == 4:
            part["items"][-1]["prompts"][0]["text"] = "full width"
        return part

    monkeypatch.setitem(export.__globals__, "pack_manifest", overlap)
    dest = tmp_path / "directory"
    with pytest.raises(ValueError, match="prompt"):
        export(dest)
    assert not dest.exists()


def test_review_does_not_extend_to_changed_or_extra_files(tmp_path):
    check = script("check-sample-distribution.py")
    digest, reviewed = check["digest"], check["reviewed"]
    with pytest.raises(ValueError):
        digest(tmp_path)
    catalog = tmp_path / "items.json"
    catalog.write_bytes(b"[]")
    reference = {"sha256": digest(tmp_path), "evidence": "https://example.org/terms"}
    assert reviewed(reference, digest(tmp_path))
    assert not reviewed(None, digest(tmp_path))
    assert not reviewed({"sha256": digest(tmp_path)}, digest(tmp_path))
    catalog.write_bytes(b"[1]")
    assert not reviewed(reference, digest(tmp_path))
    catalog.write_bytes(b"[]")
    (tmp_path / "extra.webp").write_bytes(b"unreviewed")
    assert not reviewed(reference, digest(tmp_path))
    (tmp_path / "sample.zip").write_bytes(b"unreviewed")
    with pytest.raises(ValueError):
        digest(tmp_path)


def test_pages_keeps_existing_deployment_when_review_pending(tmp_path, monkeypatch):
    check = script("check-sample-distribution.py")
    monkeypatch.chdir(tmp_path)
    data = tmp_path / "frontend/dist/demo-data"
    data.mkdir(parents=True)
    (data / "credits.txt").write_text("test")
    for folder in ("assets", "fonts"):
        (data.parent / folder).mkdir()
    for name in ("index.html", "LICENSE.txt", "NOTICE.txt"):
        (data.parent / name).write_text("test")
    samples = tmp_path / "sample-data"
    samples.mkdir()
    (samples / "distribution.json").write_text('{"demo":null}')
    output = tmp_path / "workflow"
    monkeypatch.setenv("GITHUB_OUTPUT", str(output))
    monkeypatch.setattr("sys.argv", ["check", "demo", "--pages-output"])
    check["main"]()
    assert output.read_text().strip() == "publish=false"
    (samples / "distribution.json").write_text(json.dumps({"demo": {
        "sha256": check["digest"](data), "evidence": "https://example.org/terms"
    }}))
    check["main"]()
    assert output.read_text().splitlines()[-1] == "publish=true"
    # The offline collection's approval must never authorize the public gallery.
    monkeypatch.setattr("sys.argv", ["check", "community", "--pages-output"])
    check["main"]()
    assert output.read_text().splitlines()[-1] == "publish=false"
    (data.parent / "NOTICE.txt").rename(tmp_path / "original-notice")
    disguised = data.parent / "NOTICE.txt"
    disguised.mkdir()
    (disguised / "extra.zip").write_bytes(b"orphan")
    with pytest.raises(SystemExit, match="Unexpected demo path"):
        check["main"]()
    (data.parent / "unlisted.webp").write_bytes(b"orphan")
    with pytest.raises(SystemExit, match="Unexpected demo"):
        check["main"]()
    pages = (ROOT / ".github/workflows/pages.yml").read_text()
    assert pages.index("check-sample-distribution.py") < pages.index("actions/upload-pages-artifact")
    assert "needs.build.outputs.publish == 'true'" in pages
    release = (ROOT / ".github/workflows/release-assets.yml").read_text()
    assert release.index("check-sample-distribution.py installer") < release.index("Validate tag and source identity")


@pytest.mark.parametrize("name", [
    "frontend/dist/demo-data/items.json", "frontend/public/demo-data/media/old.webp",
    "sample-data/manifests/Images.ZIP", "sample-data/manifests/en.json",
    r"Sample-Data\Manifests\v2\pack-locales.json", "sample-data/licenses/preview.webp",
    "sample-data/local.json", "sample-data/extra.bin", "backend/packs.zip",
])
def test_application_archive_excludes_demo_and_image_bundles(name):
    verify = script("verify-release-assets.py")
    with pytest.raises(verify["VerificationError"], match="unexpected sample bundle"):
        verify["_member_name"](tarfile.TarInfo(name))
