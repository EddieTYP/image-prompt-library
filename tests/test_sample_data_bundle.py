import hashlib
import json
import os
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path

import pytest

from PIL import Image

from backend.repositories import ItemRepository
from backend.schemas import ItemCreate, ItemUpdate, PromptIn
from backend.services.import_sample_bundle import import_sample_bundle
from backend.services.library_archives import backup_library, restore_library

ROOT = Path(__file__).resolve().parents[1]
PRIVATE_RUNTIME_KEYS = {
    "tokens",
    "access_token",
    "refresh_token",
    "id_token",
    "auth_mode",
    "auth_store_path",
    "account_id",
    "token_present",
    "providers",
    "client_id",
    "device_auth_id",
    "user_code",
    "authorization_code",
    "code_verifier",
    "session_id",
}


def nested_keys(value):
    if isinstance(value, dict):
        for key, child in value.items():
            yield key
            yield from nested_keys(child)
    elif isinstance(value, list):
        for child in value:
            yield from nested_keys(child)


def test_sample_data_manifests_are_localized_and_truthful(private_catalog):
    manifest_dir = private_catalog
    manifests = {lang: json.loads((manifest_dir / f"{lang}.json").read_text(encoding="utf-8")) for lang in ("en", "zh_hans", "zh_hant")}

    assert set(manifests) == {"en", "zh_hans", "zh_hant"}
    assert len(manifests["en"]["items"]) == 162
    assert len(manifests["zh_hans"]["items"]) == 162
    assert len(manifests["zh_hant"]["items"]) == 162
    assert len(manifests["en"]["collections"]) == 10
    assert {collection["id"] for collection in manifests["en"]["collections"]} == {
        collection["id"] for collection in manifests["zh_hant"]["collections"]
    }
    assert "wuyoscar/gpt_image_2_skill" in manifests["en"]["source"]["name"]
    assert manifests["en"]["source"]["license"] == "CC BY 4.0"

    english_origin_ids = {
        item["id"]
        for item in manifests["zh_hant"]["items"]
        for prompt in item["prompts"]
        if prompt["language"] == "en" and prompt.get("is_original")
    }
    assert english_origin_ids, "sample data should preserve English as the source/original language when upstream English was original"
    for manifest in manifests.values():
        for language in ("en", "zh_hant", "zh_hans"):
            assert sum(1 for item in manifest["items"] for prompt in item["prompts"] if prompt["language"] == language) == 162


def assert_v2_prompt_provenance(manifest: dict):
    assert manifest["schema_version"] == 2
    for item in manifest["items"]:
        prompts = item.get("prompts", [])
        originals = [prompt for prompt in prompts if prompt.get("is_original")]
        assert len(originals) == 1, item["id"]
        for prompt in prompts:
            provenance = prompt.get("provenance")
            assert isinstance(provenance, dict), item["id"]
            assert set(provenance) <= {"kind", "source_language", "derived_from", "method"}, item["id"]
            assert provenance.get("kind") in {"source", "conversion", "translation", "manual"}
            assert provenance.get("source_language") in {"en", "zh_hant", "zh_hans"}
            if not prompt.get("is_original"):
                assert provenance.get("derived_from") in {"en", "zh_hant", "zh_hans"}


def test_sample_data_manifests_use_schema_v2_prompt_provenance(private_catalog):
    manifest_dir = private_catalog
    for lang in ("en", "zh_hans", "zh_hant"):
        assert_v2_prompt_provenance(json.loads((manifest_dir / f"{lang}.json").read_text(encoding="utf-8")))


def test_sample_data_manifests_exclude_private_runtime_fields(private_catalog):
    manifest_dir = private_catalog

    for path in manifest_dir.rglob("*.json"):
        payload = json.loads(path.read_text(encoding="utf-8"))
        assert PRIVATE_RUNTIME_KEYS.isdisjoint(nested_keys(payload)), path

def test_sample_data_attribution_documents_third_party_license_boundary():
    attribution = (ROOT / "sample-data" / "ATTRIBUTION.md").read_text(encoding="utf-8")
    readme = (ROOT / "sample-data" / "README.md").read_text(encoding="utf-8")

    assert "wuyoscar/gpt_image_2_skill" in attribution
    assert "CC BY 4.0" in attribution
    assert "No additional restrictions" in attribution
    assert "The Image Prompt Library code license does not apply" in attribution
    assert "sample-data-v1" in readme
    assert "image-prompt-library-sample-images-v1.zip" in readme
    assert "SHA256" in readme
    assert "8a458f6c8c96079f40fbc46c689e7de0bd2eb464ee7f800f94f3ca60131d5035" in readme
    assert "./scripts/install-sample-data.sh en" in readme
    assert "fill_sample_manifest_translations.py" in readme
    assert (ROOT / "backend" / "services" / "fill_sample_manifest_translations.py").exists()


def test_import_sample_bundle_loads_manifest_assets_and_is_idempotent(tmp_path: Path):
    assets = tmp_path / "assets"
    image_dir = assets / "images"
    image_dir.mkdir(parents=True)
    image_path = image_dir / "one.png"
    Image.new("RGB", (16, 12), "red").save(image_path)

    manifest = tmp_path / "manifest.json"
    manifest.write_text(json.dumps({
        "schema_version": 2,
        "id": "fixture-sample",
        "language": "zh_hant",
        "source": {"name": "fixture", "license": "CC BY 4.0"},
        "collections": [{"id": "visual", "name": "視覺設計", "names": {"en": "Visual Design", "zh_hant": "視覺設計"}}],
        "items": [{
            "id": "fixture-001",
            "title": "Fixture image",
            "slug": "fixture-image",
            "collection_id": "visual",
            "image": "images/one.png",
            "source_name": "fixture source",
            "source_url": "https://example.test/source",
            "author": "fixture author",
            "license": "CC BY 4.0",
            "tags": ["sample"],
            "prompts": [{
                "language": "zh_hant",
                "text": "一個紅色方塊",
                "is_primary": True,
                "is_original": True,
                "provenance": {
                    "kind": "source",
                    "source_language": "zh_hant",
                    "derived_from": None,
                    "method": None,
                    "note": "access_token=sample-import-canary",
                    "auth_mode": "codex_oauth_native",
                },
            }],
        }],
    }), encoding="utf-8")

    first = import_sample_bundle(manifest, assets, tmp_path / "library")
    manifest_data = json.loads(manifest.read_text(encoding="utf-8"))
    manifest_data["items"][0]["prompts"][0]["text"] = "一個已更新的紅色方塊"
    manifest.write_text(json.dumps(manifest_data), encoding="utf-8")
    second = import_sample_bundle(manifest, assets, tmp_path / "library")

    assert first.item_count == 1
    assert first.image_count == 1
    assert second.item_count == 0
    assert second.image_count == 0
    items = ItemRepository(tmp_path / "library").list_items(limit=10).items
    assert len(items) == 1
    assert items[0].cluster.name == "視覺設計"
    assert items[0].cluster.names == {"en": "Visual Design", "zh_hant": "視覺設計"}
    assert items[0].first_image is not None
    assert items[0].prompts[0].text == "一個已更新的紅色方塊"
    assert items[0].prompts[0].language == "zh_hant"
    assert items[0].prompts[0].is_original is True
    assert items[0].prompts[0].provenance["kind"] == "source"
    assert items[0].prompts[0].provenance["note"] == "[redacted credential data]"
    assert items[0].prompts[0].provenance["auth_mode"] == "codex_oauth_native"
    assert "sample-import-canary" not in (tmp_path / "library" / "db.sqlite").read_bytes().decode(
        "utf-8", errors="ignore"
    )
    detail = ItemRepository(tmp_path / "library").get_item(items[0].id)
    assert detail is not None
    assert "CC BY 4.0" in (detail.notes or "")
    assert "Original source URL" not in (detail.notes or "")
    assert "Original source file" not in (detail.notes or "")
    assert len(detail.notes or "") < 180


def test_install_sample_data_script_verifies_release_zip_checksum():
    installer = (ROOT / "scripts" / "install-sample-data.sh").read_text(encoding="utf-8")

    assert "EXPECTED_SHA256" in installer
    assert "zipfile.ZipFile" in installer
    assert "unzip" not in installer
    assert "sha256sum" in installer or "shasum -a 256" in installer
    assert "8a458f6c8c96079f40fbc46c689e7de0bd2eb464ee7f800f94f3ca60131d5035" in installer


@pytest.mark.skipif(os.name == "nt", reason="POSIX shell coverage runs on POSIX CI")
def test_install_sample_data_script_supports_local_zip_override_without_system_unzip(tmp_path: Path):
    bash_path = shutil.which("bash")
    if not bash_path:
        pytest.skip("bash is required for POSIX installer coverage")

    tool_bin = tmp_path / "tool-bin"
    tool_bin.mkdir()
    command_paths = {}
    for command in ("dirname", "rm", "mkdir"):
        command_path = shutil.which(command)
        if not command_path:
            pytest.skip(f"{command} is required for POSIX installer coverage")
        command_paths[command] = command_path
    try:
        for command, command_path in command_paths.items():
            (tool_bin / command).symlink_to(command_path)
    except OSError as exc:
        pytest.skip(f"POSIX symlink support is required for installer coverage: {exc}")

    assets = tmp_path / "assets"
    image_dir = assets / "images"
    image_dir.mkdir(parents=True)
    Image.new("RGB", (10, 10), "blue").save(image_dir / "fixture.png")
    manifest = tmp_path / "fixture-manifest.json"
    manifest.write_text(json.dumps({
        "schema_version": 2,
        "id": "fixture-installer",
        "language": "en",
        "source": {"name": "fixture", "license": "CC BY 4.0"},
        "collections": [{"id": "demo", "name": "Demo", "names": {"en": "Demo"}}],
        "items": [{
            "id": "fixture-installer-001",
            "title": "Installer fixture",
            "slug": "installer-fixture",
            "collection_id": "demo",
            "image": "images/fixture.png",
            "source_name": "fixture",
            "tags": ["sample"],
            "prompts": [{
                "language": "en",
                "text": "A blue square",
                "is_primary": True,
                "is_original": True,
                "provenance": {"kind": "source", "source_language": "en", "derived_from": None, "method": None},
            }],
        }],
    }), encoding="utf-8")
    zip_path = tmp_path / "sample-images.zip"
    with zipfile.ZipFile(zip_path, "w") as archive:
        archive.write(image_dir / "fixture.png", "images/fixture.png")

    library = tmp_path / "library"
    result = subprocess.run(
        [bash_path, str(ROOT / "scripts" / "install-sample-data.sh"), "en"],
        cwd=tmp_path,
        env={
            "PATH": str(tool_bin),
            "IMAGE_PROMPT_LIBRARY_PATH": str(library),
            "PYTHON": sys.executable,
            "SAMPLE_DATA_MANIFEST": manifest.name,
            "SAMPLE_DATA_IMAGE_ZIP": zip_path.name,
            "SAMPLE_DATA_WORK_DIR": "./local cache",
        },
        text=True,
        capture_output=True,
        check=True,
    )

    assert "Imported 1 items" in result.stdout
    assert ItemRepository(library).list_items(limit=5).total == 1


@pytest.mark.skipif(os.name == "nt", reason="POSIX shell coverage runs on POSIX CI")
def test_custom_manifest_requires_local_images_or_explicit_download(tmp_path):
    manifest = tmp_path / "custom.json"
    manifest.write_text(json.dumps({"schema_version": 2, "language": "en", "collections": [], "items": []}))
    work = tmp_path / "local cache"
    work.mkdir()
    archive = work / "image-prompt-library-sample-images-v1.zip"
    env = {"PATH": os.environ["PATH"], "IMAGE_PROMPT_LIBRARY_PATH": str(tmp_path / "library"),
           "PYTHON": sys.executable, "SAMPLE_DATA_MANIFEST": manifest.name, "SAMPLE_DATA_WORK_DIR": work.name}
    cmd = ["bash", str(ROOT / "scripts" / "install-sample-data.sh"), "en"]
    missing = subprocess.run(cmd, cwd=tmp_path, env=env, text=True, capture_output=True)
    assert missing.returncode == 1 and "Missing local images" in missing.stderr
    assert "Downloading" not in missing.stdout
    with zipfile.ZipFile(archive, "w") as bundle:
        bundle.writestr("image.txt", "example")
    env["SAMPLE_DATA_IMAGE_ZIP_SHA256"] = hashlib.sha256(archive.read_bytes()).hexdigest()
    cached = subprocess.run(cmd, cwd=tmp_path, env=env, text=True, capture_output=True)
    assert cached.returncode == 0 and "Imported 0 items" in cached.stdout, cached.stderr
    assert "Downloading" not in cached.stdout


def test_sample_reinstall_preserves_manually_created_slug_and_edited_sample(tmp_path):
    assets = tmp_path / "assets"
    assets.mkdir()
    Image.new("RGB", (16, 12), "red").save(assets / "sample.png")
    manifest = tmp_path / "manifest.json"
    manifest_data = {
        "schema_version": 2,
        "id": "safe-sample",
        "source": {"name": "sample publisher"},
        "collections": [],
        "items": [
            {
                "id": "conflict", "title": "Sample conflicts", "slug": "manual",
                "image": "sample.png", "prompts": [{"language": "en", "text": "Overwrite me"}],
            },
            {
                "id": "owned", "title": "Sample fixture", "slug": "sample-fixture",
                "image": "sample.png", "prompts": [{"language": "en", "text": "Sample prompt"}],
            },
        ],
    }
    manifest.write_text(json.dumps(manifest_data), encoding="utf-8")
    library = tmp_path / "library"
    repo = ItemRepository(library)
    manual = repo.create_item(ItemCreate(
        title="Manual title", slug="manual", notes="Manual notes",
        prompts=[PromptIn(language="en", text="Manual prompt", is_original=True)],
    ))

    first = import_sample_bundle(manifest, assets, library)
    assert first.item_count == 1
    assert repo.get_item(manual.id) == manual

    sample = next(item for item in repo.list_items().items if item.slug == "sample-fixture")
    edited = repo.update_item(sample.id, ItemUpdate(
        title="My edited sample", source_url="https://example.test/mine", notes="My notes",
        prompts=[PromptIn(language="en", text="My non-sample prompt", is_original=True)],
    ))
    manifest_data["items"][1]["title"] = "Upstream updated sample"
    manifest_data["items"][1]["prompts"][0]["text"] = "Upstream changed prompt"
    manifest.write_text(json.dumps(manifest_data), encoding="utf-8")

    archive = backup_library(library, tmp_path / "edited-samples.tar.gz")
    restored_library = restore_library(archive, tmp_path / "restored", confirm=True)
    repo = ItemRepository(restored_library)
    reinstalled = import_sample_bundle(manifest, assets, restored_library)
    assert reinstalled.item_count == reinstalled.image_count == 0
    assert repo.get_item(manual.id) == manual
    assert repo.get_item(sample.id) == edited
