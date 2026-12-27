"""In-place and interrupted upgrades of the two optional public sample packs."""
from collections import Counter
import hashlib
import io
import json
import re
import sys
import zipfile
from pathlib import Path

import pytest
from PIL import Image

from backend.db import connect, init_db
from backend.repositories import ItemRepository
from backend.schemas import ItemCreate, ItemUpdate
from backend.services import import_sample_bundle as importer
from backend.services import sample_packs as packs

SKILL, AWESOME = packs.BASE_PACKS


def _write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n")


def _archive(path, records):
    with zipfile.ZipFile(path, "w") as archive:
        for n, record in enumerate(records):
            image = io.BytesIO()
            Image.new("RGB", (15, 11), (130, 30, n)).save(image, "PNG")
            archive.writestr(record["image"], image.getvalue())
    return hashlib.sha256(path.read_bytes()).hexdigest()


@pytest.fixture()
def example(tmp_path, monkeypatch):
    monkeypatch.delenv("SAMPLE_DATA_MANIFEST_DIR", raising=False)
    monkeypatch.delenv("SAMPLE_DATA_WORK_DIR", raising=False)
    monkeypatch.setattr(packs, "MANIFESTS", tmp_path / "sample-data/manifests")
    names = {"en": "Prints", "zh_hant": "版畫", "zh_hans": "版画"}
    base = {"schema_version": 2, "source": {"name": "Test gallery", "url": "https://example.com/gallery"},
            "collections": [{"id": "art", "name": "Prints", "names": names}]}

    def row(key):
        return {"id": key, "slug": f"sample-{key}", "title": key, "collection_id": "art",
                "titles": {lang: f"{title} {key}" for lang, title in names.items()},
                "image": f"album/{key}.png",
                "prompts": [{"language": lang, "text": title, "is_original": lang == "en", "is_primary": i == 0}
                            for i, (lang, title) in enumerate(names.items())]}

    original = row("base")
    additions = [row("new-1"), row("new-2")]
    checksum = _archive(tmp_path / "base.zip", [original])
    monkeypatch.setitem(packs.BASE_PACKS, SKILL, ("sample-v1", "base.zip", checksum))
    for lang in names:
        _write(packs.base_path(SKILL, lang), dict(base, id=f"{SKILL}-v1-{lang}", language=lang,
                                                 items=[dict(original, slug=f"sample-base-{lang}")]))
    _write(packs.MANIFESTS / "v2" / f"{SKILL}-locales.json", {"base": {"titles": original["titles"]}})
    _write(packs.update_path(SKILL), dict(base, id=f"{SKILL}-additions-v2", items=additions,
                                         archive_sha256=_archive(tmp_path / f"{SKILL}-additions-v2.zip", additions)))
    monkeypatch.setattr(packs, "MANIFEST_SHA256", {
        path.relative_to(packs.MANIFESTS).as_posix(): hashlib.sha256(path.read_bytes()).hexdigest()
        for path in packs.MANIFESTS.rglob("*.json")
    })
    monkeypatch.setattr(packs, "urlopen", lambda *a, **kw: pytest.fail("Unexpected network access"))
    return tmp_path / "測試作品庫", tmp_path


@pytest.mark.parametrize("explicit", [True, False])
def test_offline_paths_follow_launch_directory_after_entering_app_root(example, monkeypatch, explicit):
    library, source = example
    monkeypatch.setenv("SAMPLE_DATA_MANIFEST_DIR", "./sample-data/manifests")
    monkeypatch.setattr(packs, "MANIFESTS", source / "empty-app/manifests")
    monkeypatch.setattr(sys, "argv", [
        "sample_packs", "--package", SKILL, "--language", "en", "--library", str(library),
        "--source-dir", str(source), "--cache", "unused" if explicit else ".",
    ])
    for name, filename in (("SAMPLE_DATA_IMAGE_ZIP", "base.zip"),
                           ("SAMPLE_DATA_UPDATE_ZIP", f"{SKILL}-additions-v2.zip")):
        if explicit:
            monkeypatch.setenv(name, f"./{filename}")
        else:
            monkeypatch.delenv(name, raising=False)
    packs.main()
    assert len(ItemRepository(library).list_items().items) == 3


@pytest.mark.parametrize("tampered", [False, True])
def test_online_v1_uses_only_pinned_manifest_and_archive(example, monkeypatch, tampered):
    library, cache = example
    original = packs.base_path(SKILL, "zh_hant").read_bytes()
    monkeypatch.setattr(packs, "MANIFESTS", cache / "empty-app/manifests")
    calls = []

    def download(url, **kwargs):
        calls.append(url)
        assert kwargs["timeout"] > 0
        if url.endswith(".json"):
            return io.BytesIO(b"{}" if tampered else original)
        return io.BytesIO((cache / "base.zip").read_bytes())

    monkeypatch.setattr(packs, "urlopen", download)
    if tampered:
        with pytest.raises(ValueError, match="checksum mismatch"):
            packs.install_pack(library, SKILL, "zh_hant")
        assert len(calls) == 1
        assert not ItemRepository(library).list_items().items
    else:
        items, images, messages = packs.install_pack(library, SKILL, "zh_hant")
        assert (items, images) == (1, 1)
        assert any("SAMPLE_DATA_UPDATE_ZIP" in line for line in messages)
        assert calls[1].endswith("/releases/download/sample-v1/base.zip")
        assert packs.install_pack(library, SKILL, "en")[:2] == (0, 0)
        assert len(calls) == 2
    assert calls[0] == (f"https://raw.githubusercontent.com/EddieTYP/image-prompt-library/"
                        f"{packs.MANIFEST_REVISION}/sample-data/manifests/zh_hant.json")
    assert not packs.MANIFESTS.exists()


def test_implicit_legacy_cache_downloads_only_the_missing_v1_metadata(example, monkeypatch):
    library, cache = example
    raw = packs.base_path(SKILL, "en").read_bytes()
    monkeypatch.setattr(packs, "MANIFESTS", cache / "empty-app/manifests")
    calls = []

    def download(url, **kwargs):
        calls.append(url)
        return io.BytesIO(raw)

    monkeypatch.setattr(packs, "urlopen", download)
    assert packs.install_pack(library, SKILL, "en", cache=cache, base_only=True) == (1, 1, [])
    assert len(calls) == 1 and calls[0].endswith("/en.json")


def test_explicit_update_archive_cannot_silently_download_a_missing_base(example):
    library, cache = example
    with pytest.raises(ValueError, match="SAMPLE_DATA_IMAGE_ZIP"):
        packs.install_pack(library, SKILL, "en", update_zip=cache / f"{SKILL}-additions-v2.zip")
    assert not ItemRepository(library).list_items().items


def test_update_only_and_completed_retry_need_no_other_inputs(example, monkeypatch):
    library, cache = example
    path = packs.update_path(SKILL)
    sidecar = cache / "manifests" / "v2" / path.name
    sidecar.parent.mkdir(parents=True)
    sidecar.write_bytes(path.read_bytes())
    monkeypatch.setattr(packs, "MANIFESTS", cache / "empty-app/manifests")
    assert packs.install_pack(library, SKILL, "en", cache=cache, update_only=True) == (2, 2, [])
    assert packs.install_pack(library, SKILL, "en", update_only=True) == (0, 0, [])
    with pytest.raises(ValueError, match="SAMPLE_DATA_MANIFEST_DIR"):
        packs.install_pack(library, SKILL, "en", base_zip=cache / "base.zip")
    assert len(ItemRepository(library).list_items().items) == 2


@pytest.mark.parametrize("file", ["en.json", f"v2/{SKILL}-locales.json", f"v2/{SKILL}.json"])
def test_altered_sidecars_never_claim_install_receipts(example, file):
    library, cache = example
    (packs.MANIFESTS / file).write_bytes(b"{}")
    with pytest.raises(ValueError, match="checksum mismatch"):
        packs.install_pack(library, SKILL, "en", cache=cache)
    with connect(library) as conn:
        assert not conn.execute("SELECT 1 FROM items").fetchone()
        assert not conn.execute("SELECT 1 FROM sample_pack_parts").fetchone()


def test_incomplete_receipt_rejects_unknown_language_before_reading_inputs(example):
    library, _ = example
    init_db(library)
    with connect(library) as conn:
        conn.execute("CREATE TABLE sample_pack_parts(package,part,language,complete)")
        conn.execute("INSERT INTO sample_pack_parts VALUES(?,1,'unknown',0)", (SKILL,))
    with pytest.raises(ValueError, match="language"):
        packs.install_pack(library, SKILL, "en")
    assert not ItemRepository(library).list_items().items


def test_unpinned_manifest_name_cannot_trigger_download(example):
    with pytest.raises(ValueError, match="Unknown sample manifest"):
        packs.pack_manifest(packs.MANIFESTS / "unknown.json", SKILL, download=True)


def test_explicit_manifest_folder_cannot_trigger_network_fallback(example, monkeypatch):
    library, cache = example
    monkeypatch.setenv("SAMPLE_DATA_MANIFEST_DIR", str(packs.MANIFESTS))
    with pytest.raises(ValueError, match="SAMPLE_DATA_IMAGE_ZIP"):
        packs.install_pack(library, SKILL, "en")
    # Existing ZIPs from an offline pack still work after a Windows text checkout.
    path = packs.base_path(SKILL, "en")
    path.write_bytes(path.read_bytes().replace(b"\n", b"\r\n"))
    assert packs.install_pack(library, SKILL, "en", cache=cache) == (3, 3, [])


def test_new_install_and_language_switch_preserve_local_changes_and_deletions(example):
    library, cache = example
    assert packs.install_pack(library, SKILL, "zh_hant", cache=cache) == (3, 3, [])
    repo = ItemRepository(library)
    rows = {i.slug: i for i in repo.list_items().items}
    item = repo.get_item(rows["sample-new-1"].id)
    assert item.title == "版畫 new-1"
    assert [p.language for p in item.prompts if p.is_primary] == ["zh_hant"]
    assert [p.language for p in item.prompts if p.is_original] == ["en"]
    repo.update_item(item.id, ItemUpdate(title="My title", notes="Keep", archived=True, favorite=True))
    expected = repo.get_item(item.id)
    repo.delete_item(rows["sample-base-zh-hant"].id)
    repo.delete_item(rows["sample-new-2"].id)
    assert packs.install_pack(library, SKILL, "en") == (0, 0, [])
    assert packs.install_pack(library, SKILL, "en", update_only=True) == (0, 0, [])
    assert repo.get_item(item.id) == expected
    with connect(library) as conn:
        assert conn.execute("SELECT count(*) FROM items").fetchone()[0] == 1


@pytest.mark.parametrize("windows", [True, False])
def test_historical_receipt_survives_removing_every_v1_card(example, windows):
    library, cache = example
    init_db(library)
    path = r"C:\old\sample-data\manifests\zh_hant.json" if windows else "/old/sample-data/manifests/zh_hant.json"
    with connect(library) as conn:
        conn.execute("""INSERT INTO imports(id,source_name,source_path,status,started_at,item_count)
                     VALUES('old','sample-data',?,'completed','2026-01-01',1)""", (path,))
    assert packs.install_pack(library, SKILL, "en", cache=cache, base_zip=Path("must-not-be-read")) == (2, 2, [])
    assert {item.slug for item in ItemRepository(library).list_items().items} == {"sample-new-1", "sample-new-2"}


def test_interrupted_retry_keeps_original_locale_and_does_not_resurrect_cards(example, monkeypatch):
    library, cache = example
    real = importer.store_image

    def fail_last(target, content, name):
        if name == "new-2.png":
            raise OSError("test interruption")
        return real(target, content, name)

    with monkeypatch.context() as patch:
        patch.setattr(importer, "store_image", fail_last)
        with pytest.raises(OSError, match="interruption"):
            packs.install_pack(library, SKILL, "zh_hans", cache=cache)
    repo = ItemRepository(library)
    installed = {i.slug: i for i in repo.list_items().items}
    assert set(installed) == {"sample-base-zh-hans", "sample-new-1"}
    with connect(library) as conn:
        assert tuple(conn.execute("SELECT status,item_count FROM imports WHERE status='failed'").fetchone()) == ("failed", 1)
    repo.delete_item(installed["sample-new-1"].id)
    assert packs.install_pack(library, SKILL, "en", cache=cache) == (1, 1, [])
    assert {i.title for i in repo.list_items().items} == {"版画 base", "版画 new-2"}
    assert len(repo.list_clusters()) == 1
    assert packs.install_pack(library, SKILL, "zh_hant") == (0, 0, [])


def test_legacy_without_receipts_matches_across_languages_but_not_by_title(example):
    library, cache = example
    repo = ItemRepository(library)
    old = repo.create_item(ItemCreate(title="Edited", slug="sample-gpt-image-2-skill-no-1-en",
                                      source_name="wuyoscar/gpt_image_2_skill",
                                      cluster_name="Prints", notes="My notes"))
    with connect(library) as conn:
        conn.execute("UPDATE clusters SET names=?", (json.dumps({"en": "Prints", "zh_hant": "版畫", "zh_hans": "版画"}),))
    before = repo.get_item(old.id)
    assert packs.install_pack(library, SKILL, "zh_hant", cache=cache) == (2, 2, [])
    assert repo.get_item(old.id) == before
    assert len(repo.list_clusters()) == 1


def test_unpublished_additions_keep_base_install_working_without_downloading_v2(example, tmp_path):
    library, cache = example
    pending = tmp_path / "no-additions"
    result = packs.install_pack(library, SKILL, "en", base_zip=cache / "base.zip", cache=pending)
    assert result[:2] == (1, 1)
    assert "SAMPLE_DATA_UPDATE_ZIP" in result[2][0]
    assert "SAMPLE_DATA_MANIFEST_DIR" in result[2][0]
    with pytest.raises(ValueError, match="SAMPLE_DATA_UPDATE_ZIP"):
        packs.install_pack(library, SKILL, "en", cache=pending, update_only=True)
    assert packs.install_pack(library, SKILL, "en", cache=cache, update_only=True) == (2, 2, [])
    assert packs.install_pack(library, SKILL, "en", cache=pending) == (0, 0, [])


def test_additions_only_and_manual_slug_collisions(example):
    library, cache = example
    repo = ItemRepository(library)
    custom = repo.create_item(ItemCreate(slug="sample-new-1", title="My own item", notes="Do not attach"))
    count, images, messages = packs.install_pack(library, SKILL, "en", cache=cache, update_only=True)
    assert (count, images) == (1, 1)
    assert "existing item" in messages[0]
    assert repo.get_item(custom.id) == custom
    assert {x.slug for x in repo.list_items().items} == {"sample-new-1", "sample-new-2"}
    assert packs.install_pack(library, SKILL, "en", cache=cache) == (1, 1, [])


def test_official_v1_zip_and_extracted_overrides_respect_pack_ownership(example):
    library, cache = example
    base = cache / "base.zip"
    assert packs.install_pack(library, SKILL, "en", base_zip=base, base_only=True) == (1, 1, [])
    repo = ItemRepository(library)
    original = repo.get_item(repo.list_items().items[0].id)
    assert packs.install_pack(library, SKILL, "zh_hant", cache=cache) == (2, 2, [])
    for language in ["en", "zh_hans"]:
        standalone = importer.import_sample_bundle(packs.base_path(SKILL, language), cache, library)
        assert "Skipped managed sample pack" in standalone.log
        assert repo.get_item(original.id) == original
    repo.delete_item(original.id)
    copied = json.loads(packs.base_path(SKILL, "en").read_text(encoding="utf-8"))
    copied["id"] = f"  {copied['id']}  "
    _write(cache / "copied.json", copied)
    assert importer.import_sample_bundle(cache / "copied.json", cache, library).item_count == 0
    for language in ["en", "zh_hans"]:
        assert packs.install_pack(library, SKILL, language, base_zip=base, base_only=True) == (0, 0, [])
        assert importer.import_sample_bundle(packs.base_path(SKILL, language), cache, library).item_count == 0
    assert {i.slug for i in repo.list_items().items} == {"sample-new-1", "sample-new-2"}


def test_interrupted_historical_install_warns_without_claiming_base_is_complete(example):
    library, cache = example
    repo = ItemRepository(library)
    old = repo.create_item(ItemCreate(title="Keep", slug="sample-base-en", source_name="Test gallery"))
    with connect(library) as conn:
        conn.execute("""INSERT INTO imports(id,source_name,source_path,status,started_at,item_count)
                     VALUES('old','sample-data','/old/sample-data/manifests/en.json','running','2026-01-01',0)""")
    for count in [2, 0]:
        items, images, messages = packs.install_pack(library, SKILL, "zh_hant", cache=cache)
        assert items == images == count
        assert "interrupted" in messages[0]
        assert repo.get_item(old.id) == old
    with connect(library) as conn:
        assert not conn.execute("SELECT 1 FROM sample_pack_parts WHERE part=1").fetchone()


def test_bad_second_zip_does_not_install_base_or_write_receipts(example):
    library, cache = example
    with pytest.raises(ValueError, match="checksum mismatch"):
        packs.install_pack(library, SKILL, "en", cache=cache, update_zip=cache / "base.zip")
    with connect(library) as conn:
        assert conn.execute("SELECT count(*) FROM items").fetchone()[0] == 0
        assert conn.execute("SELECT count(*) FROM sample_pack_parts").fetchone()[0] == 0
    assert packs.install_pack(library, SKILL, "en", cache=cache) == (3, 3, [])


@pytest.mark.parametrize(("package", "v1_count", "v2_count"), [(SKILL, 162, 29), (AWESOME, 371, 173)])
def test_local_catalog_is_additive_multilingual_and_attributed(private_catalog, package, v1_count, v2_count):
    path = packs.update_path(package)
    update = packs.pack_manifest(path, package)
    assert len(update["items"]) == v2_count
    assert len(update["source"]["commit"]) == 40
    assert len(update["archive_sha256"]) == 64
    assert len({r["image_sha256"] for r in update["items"]}) == v2_count
    assert all(r["source_url"].startswith("https://") and r["author"] for r in update["items"])
    identities = {}
    for language in packs.LANGUAGES:
        original = packs.base_path(package, language)
        base = packs.pack_manifest(original, package)
        source = base["source"]
        key = importer._fingerprint([base["id"], source["url"]])
        identities[key] = (source["name"], [item["slug"] for item in base["items"]])
        assert len(base["items"]) == v1_count
        rows = base["items"] + update["items"]
        for identity in ("slug", "id"):
            assert len({r[identity] for r in rows}) == len(rows)
        for record in rows:
            assert all(record["titles"].get(lang) for lang in packs.LANGUAGES)
            prompts = record["prompts"]
            assert sum(bool(p.get("is_original")) for p in prompts) == 1
            assert len({p["language"] for p in prompts}) == len(prompts)
            assert {p["language"] for p in prompts if p["text"].strip()} >= set(packs.LANGUAGES)
        if package == SKILL:
            chess = next(r for r in rows if r["id"] == "no-100")
            assert "棋" in next(p["text"] for p in chess["prompts"] if p["language"] == "zh_hant")
        else:
            assert {r["number"] for r in update["items"]}.isdisjoint({385, 400})
    assert identities == {key: (name, slugs) for name, key, slugs in packs._legacy_identities(package)}


def test_translations_preserve_template_arguments_and_json_structure(private_catalog):
    def structure(value):
        if isinstance(value, dict):
            return {key: structure(child) for key, child in value.items()}
        if isinstance(value, list):
            return [structure(child) for child in value]
        return str if isinstance(value, str) else (type(value), value)

    def arguments(text):
        return Counter(re.findall(r"\{argument\b[^{}]*\}", text))

    for package in packs.BASE_PACKS:
        for path in (packs.base_path(package, "zh_hant"), packs.update_path(package)):
            for record in packs.pack_manifest(path, package)["items"]:
                original = next(p["text"] for p in record["prompts"] if p.get("is_original"))
                try:
                    shape = structure(json.loads(original))
                except json.JSONDecodeError:
                    shape = None
                for prompt in record["prompts"]:
                    assert arguments(prompt["text"]) == arguments(original), (record["id"], prompt["language"])
                    if shape is not None:
                        assert structure(json.loads(prompt["text"])) == shape, (record["id"], prompt["language"])
