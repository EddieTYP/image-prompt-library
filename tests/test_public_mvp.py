import hashlib
import json
import os
import re
import subprocess
from pathlib import Path

from fastapi.testclient import TestClient
from PIL import Image

from backend.config import resolve_library_path
from backend.main import create_app

ROOT = Path(__file__).resolve().parents[1]


def test_public_docs_do_not_use_edward_specific_setup_paths():
    readme = (ROOT / "README.md").read_text()
    public_docs = "\n".join(
        (ROOT / path).read_text()
        for path in (
            "README.md",
            "README_zh-TW.md",
            "README_zh-CN.md",
            "ROADMAP.md",
            "docs/INSTALLATION.md",
            "docs/GUIDE.md",
            "docs/GUIDE_zh-TW.md",
            "docs/GUIDE_zh-CN.md",
            "docs/assets/guide/CREDITS.md",
            "docs/GENERATION.md",
            "docs/BACKUP_AND_RESTORE.md",
            "docs/releases/unreleased.md",
            "docs/DEVELOPMENT.md",
            "docs/TROUBLESHOOTING.md",
        )
    )
    assert "/Users/" not in public_docs
    assert "edward" + "tsoi" not in public_docs.lower()
    assert "scripts/install.sh" in (ROOT / "docs" / "INSTALLATION.md").read_text()
    assert "Quick start" in readme
    assert "Privacy" in readme
    assert "Documentation" in readme
    assert "Troubleshooting" in (ROOT / "docs" / "TROUBLESHOOTING.md").read_text()
    installation = (ROOT / "docs" / "INSTALLATION.md").read_text()
    assert "Windows" in installation
    assert "WSL" in installation
    assert "IMAGE_PROMPT_LIBRARY_PATH" in (ROOT / "docs" / "DEVELOPMENT.md").read_text()
    for name in ("README.md", "README_zh-CN.md", "README_zh-TW.md"):
        localized = (ROOT / name).read_text(encoding="utf-8")
        assert "license-MIT-blue" in localized and "](sample-data/ATTRIBUTION.md)" in localized
        assert "AGPL" not in localized
    assert "Sample data and third-party assets are licensed separately" in (ROOT / "NOTICE").read_text()
    assert "source-available" not in readme.lower()
    assert "not open-source" not in readme.lower()
    assert "not licensed for redistribution" not in readme.lower()


def test_public_readme_badges_use_public_status_urls():
    readme = (ROOT / "README.md").read_text()

    assert "https://github.com/EddieTYP/image-prompt-library/workflows/CI/badge.svg" in readme
    assert "https://github.com/EddieTYP/image-prompt-library/workflows/Deploy%20GitHub%20Pages%20demo/badge.svg" in readme
    assert "actions/workflows/ci.yml/badge.svg" not in readme
    assert "actions/workflows/pages.yml/badge.svg" not in readme
    assert "https://img.shields.io/github/v/release/EddieTYP/image-prompt-library?label=release" in readme
    assert "https://github.com/EddieTYP/image-prompt-library/releases/latest" in readme


def test_public_import_and_example_data_section_prefers_attributed_demo_source():
    readme = (ROOT / "README.md").read_text()

    assert "Sample data and attribution" in readme
    assert "wuyoscar/gpt_image_2_skill" in readme
    assert "optional sample bundles" in readme
    assert "image-prompt-library sample-data en" in readme
    assert "CC BY 4.0" in readme
    assert "freestylefly/awesome-gpt-image-2" in readme
    assert "MIT" in readme
    assert "sample-data/ATTRIBUTION.md" in readme
    assert "sample-data/README.md" in readme
    assert "A fresh local library starts empty" in readme
    credits = (ROOT / "docs/assets/guide/CREDITS.md").read_text(encoding="utf-8")
    assert "../../../sample-data/ATTRIBUTION.md" in credits
    assert "../../../frontend/showcase/catalog.json" in credits
    showcase = ROOT / "frontend" / "showcase"
    works = json.loads((showcase / "catalog.json").read_text(encoding="utf-8"))["works"]
    pictures = re.findall(r"\(\.\./\.\./\.\./frontend/showcase/media/([a-z-]+)\.webp\)", credits)
    assert len(set(pictures)) == len(pictures) == 15
    originals = {work["id"]: work["image"]["sha256"] for work in works}
    for picture in pictures:
        image = showcase / "media" / f"{picture}.webp"
        assert hashlib.sha256(image.read_bytes()).hexdigest() == originals[picture]
    removed_source_name = "Open" + "Nana"
    assert "Sample screenshot/demo dataset" not in readme
    assert removed_source_name not in readme
    assert f"{removed_source_name} scrape" not in readme
    assert "## Sample data and attribution" in readme
    sample_section = readme.split("## Sample data and attribution", 1)[1].split("## Documentation", 1)[0]
    assert "GitHub Release asset" not in sample_section
    assert "bootstrapping a library" not in sample_section
    assert "local/exported source" not in sample_section


def test_public_docs_explain_first_run_status_and_doctor():
    readme = (ROOT / "README.md").read_text()
    installation = (ROOT / "docs" / "INSTALLATION.md").read_text()
    troubleshooting = (ROOT / "docs" / "TROUBLESHOOTING.md").read_text()
    roadmap = (ROOT / "ROADMAP.md").read_text()

    assert "v0.8.0" in roadmap
    for doc in (readme, installation, troubleshooting):
        assert "image-prompt-library status" in doc
        assert "image-prompt-library doctor" in doc
    assert "A fresh local library starts empty" in readme
    assert "image-prompt-library sample-data zh_hans" in readme
    assert "image-prompt-library sample-data zh_hant" in readme
    assert "image-prompt-library sample-data zh_hant awesome-gpt-image-2" in readme
    assert "First run" in installation
    assert "Native Windows PowerShell" in installation
    assert "WSL 2" in installation
    assert "sample-data en" in troubleshooting


def test_readme_links_to_current_workflows_and_explains_privacy():
    readme = (ROOT / "README.md").read_text(encoding="utf-8")
    tour = (ROOT / "docs/GUIDE.md").read_text(encoding="utf-8")
    reference = (ROOT / "docs/GENERATION.md").read_text(encoding="utf-8")

    for label in (
        "Explore", "Library", "Copy", "tag:design-typography", "sort:title", "collection:architecture",
        "**Tag**", "**Move**", "multiple images in one card", "Work queue", "Save to library",
    ):
        assert label in tour
    for label in (
        "Config → Generation → Providers", "ChatGPT / Codex OAuth", "Grok OAuth",
        "Default AI provider", "Suggest title", "Use title", "via ChatGPT", "via Grok",
        "`{{variables}}`", "`{{subject}}`", "unchanged source card", "Save as new",
    ):
        assert label in reference
    assert "never switches providers automatically" in reference
    assert "docs/GENERATION.md#edit-a-result-before-saving" in readme
    assert "## Privacy" in readme
    assert "SQLite" in readme and "stay on the host" in readme
    assert "send the prompt and selected images to the chosen provider" in readme
    assert "only prompt text" in readme
    assert "excluded from portable backups" in readme
    assert "127.0.0.1" in readme
    assert "Editing, private-library management, and generation are available only in a local install" in readme
    assert "openai_codex_oauth_native" not in readme
    assert "GenerationJob" not in readme
    assert "IMAGE_PROMPT_LIBRARY_CODEX_CLIENT_ID" not in readme
    assert "Use the next release tag" not in readme
    assert "main` release-ready" not in readme
    assert "npm run build:demo" not in readme
    assert "## Verification" not in readme
    assert "## Repository layout" not in readme
    assert "For the next version, the default is therefore" not in readme
    assert "current stable release" in readme.lower()


def test_readmes_link_localized_guides_and_distinguish_demo_from_upgrade():
    locales = {
        "en": ("", "read-only demo", "development build", "en", "Add to original", "Save as new"),
        "zh-TW": ("_zh-TW", "唯讀示範", "開發版", "zh_hant", "加入原作品", "另存新作品"),
        "zh-CN": ("_zh-CN", "只读演示", "开发版", "zh_hans", "加入原作品", "另存新作品"),
    }
    for language, (suffix, demo, development, pack, attach, save) in locales.items():
        readme = (ROOT / f"README{suffix}.md").read_text(encoding="utf-8")
        guide = (ROOT / f"docs/GUIDE{suffix}.md").read_text(encoding="utf-8")
        intro = readme.split("\n## ", 1)[0]
        assert f"{demo}](https://eddietyp.github.io/image-prompt-library/)" in intro
        assert f"(docs/GUIDE{suffix}.md)" in intro
        assert development in intro and "(docs/assets/guide/CREDITS.md)" in intro
        assert "--update" in readme and "ZIP](sample-data/README.md#local-files)" in readme
        for scene in ("gallery", "results", "compare"):
            image = f"docs/assets/demo/{language}/{scene}.jpg"
            assert re.search(r"\[!\[[^\]\n]+\]" + re.escape(f"({image})]({image})"), readme)
            with Image.open(ROOT / image) as shot:
                assert shot.format == "JPEG" and shot.width >= 640
                shot.verify()
        assert "docs/BACKUP_AND_RESTORE.md#upgrading-to-migration-013" in readme
        assert readme.index("import-staging") < readme.index("scripts/install.ps1")
        assert "docs/GENERATION.md#edit-a-result-before-saving" in readme
        assert "Save as new item" not in readme
        assert f"(../README{suffix}.md)" in guide
        assert "(assets/guide/CREDITS.md)" in guide
        for image in ("harbour", "cedar"):
            assert f"(../frontend/showcase/media/{image}.webp)" in guide
        assert "(../frontend/showcase/catalog.json)" in guide
        assert f"image-prompt-library sample-data {pack}" in guide
        assert f"./scripts/install-sample-data.sh {pack}" in guide
        assert re.search(r"tag:([\w-]+) sort:title", guide)
        for title in ("Vintage Amalfi Coast travel poster", "Japanese Minimalist Living Room"):
            assert title in guide
        assert "800 × 1200" in guide and attach in guide and save in guide
        assert "127.0.0.1" in guide and "OpenAI API" in guide
        assert "https://platform.openai.com/usage" in guide
        assert "v0.12.0" in guide and "DEVELOPMENT.md#source-setup" in guide
        assert f"docs/assets/guide/{language}/library.jpg" in intro


def test_guide_search_examples_match_actual_samples(private_catalog):
    for suffix, pack in (("", "en"), ("_zh-TW", "zh_hant"), ("_zh-CN", "zh_hans")):
        guide = (ROOT / f"docs/GUIDE{suffix}.md").read_text(encoding="utf-8")
        manifest = json.loads((private_catalog / f"{pack}.json").read_text(encoding="utf-8"))
        examples = {item["title"]: item for item in manifest["items"]}
        tag = re.search(r"tag:([\w-]+) sort:title", guide)
        assert tag and tag.group(1) in examples["Vintage Amalfi Coast travel poster"]["tags"]
        assert "Japanese Minimalist Living Room" in examples


def test_guide_images_are_localized_readable_and_credited():
    steps = {"detail", "without-image", "with-image", "mark", "versions", "phone", "dock", "queue-head", "host", "display"}
    for language, suffix in (("en", ""), ("zh-TW", "_zh-TW"), ("zh-CN", "_zh-CN")):
        guide = (ROOT / f"docs/GUIDE{suffix}.md").read_text(encoding="utf-8")
        assert guide.index("/detail.jpg") < guide.index("/mark.jpg") < guide.index("/versions.jpg")
        assert guide.index("/versions.jpg") < guide.index("/phone.jpg")
        assert guide.index("/without-image.jpg") < guide.index("/with-image.jpg")
        images = set(re.findall(r'assets/guide/([^)"\s]+)', guide))
        assert {f"{language}/{step}.jpg" for step in steps} <= images
        for relative in images | {f"{language}/library.jpg"}:
            if relative == "CREDITS.md":
                continue
            assert relative.startswith(f"{language}/")
            with Image.open(ROOT / "docs/assets/guide" / relative) as image:
                assert image.format == "JPEG"
                assert not image.getexif(), relative
                image.verify()


def test_generation_guide_uses_current_product_screenshots():
    guide = (ROOT / "docs/GENERATION.md").read_text(encoding="utf-8")
    assert "(GUIDE.md)" in guide
    for relative in re.findall(r'assets/guide/[^)"\s]+', guide):
        assert (ROOT / "docs" / relative).is_file()
    assert "assets/guide/en/host.jpg" in guide
    assert "assets/screenshots/generation-" not in guide
    tutorial = guide.split("## Edit a result before saving", 1)[1].split("\n## ", 1)[0]
    assert tutorial.index("**Version 1**") < tutorial.index("**Version 2**") < tutorial.index("**Save as new**")
    assert tutorial.index("assets/guide/en/versions.jpg") < tutorial.index("**Add to original**")
    assert "assets/guide/en/mark.jpg" in tutorial


def test_documentation_screenshot_extensions_match_file_content():
    assets = ROOT / "docs/assets"
    for collection in ("guide", "demo", "generation-matrix"):
        screenshots = [p for p in (assets / collection).rglob("*") if p.suffix in {".jpg", ".png"}]
        assert screenshots, collection
        for path in screenshots:
            with Image.open(path) as image:
                assert image.format == {".jpg": "JPEG", ".png": "PNG"}[path.suffix], path
                image.verify()


def test_gpt_image_2_skill_public_import_scripts_are_not_shipped():
    removed_scripts = [
        "import-gpt-image-2-skill.sh",
        "import-gpt-image-2-skill-en.sh",
        "import-gpt-image-2-skill-zh-hans.sh",
        "import-gpt-image-2-skill-zh-hant.sh",
    ]
    for filename in removed_scripts:
        assert not (ROOT / "scripts" / filename).exists()


def test_removed_source_specific_importer_is_not_shipped_or_exposed(tmp_path, monkeypatch):
    monkeypatch.setenv("IMAGE_PROMPT_LIBRARY_PATH", str(tmp_path / "library"))
    app = create_app()
    client = TestClient(app)
    removed_source_slug = "open" + "nana"
    removed_source_name = "Open" + "Nana"

    assert not (ROOT / "scripts" / f"import-{removed_source_slug}.sh").exists()
    assert not (ROOT / "backend" / "services" / f"import_{removed_source_slug}.py").exists()
    assert not (ROOT / "backend" / "routers" / "importers.py").exists()

    response = client.post(f"/api/import/{removed_source_slug}", json={"path": "/tmp/gallery.json"})
    assert response.status_code == 404

    readme = (ROOT / "README.md").read_text()
    roadmap = (ROOT / "ROADMAP.md").read_text()
    assert removed_source_name not in readme
    assert removed_source_name not in roadmap


def test_public_install_helper_files_exist_and_document_local_data():
    env_example = (ROOT / ".env.example").read_text()
    setup_script = (ROOT / "scripts" / "setup.sh").read_text()
    start_script = (ROOT / "scripts" / "start.sh").read_text()
    dev_script = (ROOT / "scripts" / "dev.sh").read_text()
    backup_script = (ROOT / "scripts" / "backup.sh").read_text()
    archive_script = (ROOT / "backend" / "services" / "library_archives.py").read_text()
    smoke_script = (ROOT / "scripts" / "smoke-test.sh").read_text()

    for windows_script in (
        "scripts/appctl.ps1",
        "scripts/install.ps1",
        "scripts/install-sample-data.ps1",
        "scripts/setup-runtime.ps1",
    ):
        assert (ROOT / windows_script).is_file()
    assert "install.ps1" in (ROOT / "docs" / "INSTALLATION.md").read_text()

    assert "IMAGE_PROMPT_LIBRARY_PATH=./library" in env_example
    assert "BACKEND_HOST=127.0.0.1" in env_example
    assert "BACKEND_PORT=8000" in env_example
    assert "FRONTEND_PORT=5177" in env_example
    assert "8787" not in env_example

    assert "python3 -m venv .venv" in setup_script
    assert "choose_python" in setup_script
    assert "python3.12" in setup_script
    assert "python3.10" in setup_script
    assert "Python 3.10 or newer" in setup_script
    assert "python -m pip install -e '.[dev]'" in setup_script
    assert "npm install" in setup_script

    assert "npm run build" in start_script
    assert "choose_python" in start_script
    assert "python3.12" in start_script
    assert "./scripts/setup.sh" in start_script
    assert "Python 3.10 or newer" in start_script
    assert "backend.main:app" in start_script
    assert "IMAGE_PROMPT_LIBRARY_PATH" in start_script
    assert "INCOMING_BACKEND_PORT" in start_script
    assert "INCOMING_IMAGE_PROMPT_LIBRARY_PATH" in start_script
    assert "FRONTEND_PORT" in dev_script
    assert "BACKEND_PORT" in dev_script
    assert "export BACKEND_HOST" in dev_script
    assert "export BACKEND_PORT" in dev_script
    assert "--port \"$FRONTEND_PORT\"" in dev_script

    vite_config = (ROOT / "vite.config.ts").read_text()
    assert "process.env.BACKEND_PORT" in vite_config
    assert "process.env.BACKEND_HOST" in vite_config
    assert "backendProxyTarget" in vite_config
    assert "'/api': backendProxyTarget" in vite_config
    assert "'/media': backendProxyTarget" in vite_config

    assert "library-archive.py" in backup_script
    assert "db.sqlite" in archive_script
    assert '"originals"' in archive_script
    assert '"thumbs"' in archive_script
    assert '"previews"' in archive_script
    assert '"generation-results"' in archive_script
    assert '"generation-references"' in archive_script
    assert "tarfile" in archive_script

    assert "/api/health" in smoke_script
    assert "/media/db.sqlite" in smoke_script


def test_public_python_version_requirement_matches_runtime_syntax():
    pyproject = (ROOT / "pyproject.toml").read_text()
    setup_script = (ROOT / "scripts" / "setup.sh").read_text()
    readme = (ROOT / "README.md").read_text()

    assert 'requires-python = ">=3.10"' in pyproject
    assert "Python 3.10" in readme
    assert "Python 3.10" in (ROOT / "docs" / "INSTALLATION.md").read_text()
    assert "python3.12" in setup_script
    assert "PYTHON=/path/to/python3.12 ./scripts/setup.sh" in (ROOT / "docs" / "DEVELOPMENT.md").read_text()
    assert "sys.version_info < (3, 10)" in setup_script
    assert "requires Python 3.10" in setup_script


def test_public_npm_dependencies_are_pinned():
    package_json = (ROOT / "package.json").read_text()
    package_lock = (ROOT / "package-lock.json").read_text()

    assert '"latest"' not in package_json
    assert '"latest"' not in package_lock
    assert '"name": "image-prompt-library"' in package_json
    assert '"name": "image-prompt-library"' in package_lock
    assert '"react": "19.2.5"' in package_json
    assert '"vite": "8.2.2"' in package_json


def test_public_repo_hygiene_files_exist():
    license_text = (ROOT / "LICENSE").read_text()
    notice = (ROOT / "NOTICE").read_text()
    contributing = (ROOT / "CONTRIBUTING.md").read_text()
    roadmap = (ROOT / "ROADMAP.md").read_text()
    security = (ROOT / "SECURITY.md").read_text()
    bug_template = (ROOT / ".github" / "ISSUE_TEMPLATE" / "bug_report.md").read_text()
    feature_template = (ROOT / ".github" / "ISSUE_TEMPLATE" / "feature_request.md").read_text()
    gitignore = (ROOT / ".gitignore").read_text()

    assert license_text.startswith("MIT License")
    assert "Copyright (c) 2026 Edward Tsoi" in license_text
    assert "The above copyright notice and this permission notice" in license_text
    assert "WITHOUT WARRANTY OF ANY KIND" in license_text
    assert "Copyright (C) 2026 Edward Tsoi" in notice
    assert "MIT License" in notice
    assert "Sample data and third-party assets are licensed separately" in notice
    assert "[MIT License](LICENSE)" in contributing
    assert "evidence of permission" in contributing
    assert "Local-first" in contributing
    assert "Run tests" in contributing
    assert "Current stable direction" in roadmap
    assert "[MIT License](LICENSE)" in roadmap
    assert "provider state" in roadmap
    assert "Reporting a vulnerability" in security
    assert "127.0.0.1" in security
    assert "do not expose the app directly to the public internet" in security
    assert "private prompt-library data" in bug_template
    assert "Python version" in bug_template
    assert "Local-first/privacy impact" in feature_template
    assert ".env" in gitignore
    assert "backups/" in gitignore
    for local_only_path in (".codex/", ".codebase-memory/", ".qa-*", ".superpowers/", "docs/qa/"):
        assert local_only_path in gitignore
    assert "Stage explicit paths only" in (ROOT / "AGENTS.md").read_text()
    assert "git diff --cached --name-status" in contributing


def test_public_repo_does_not_track_ignored_local_artifacts():
    result = subprocess.run(
        ["git", "ls-files", "-z"],
        cwd=ROOT,
        text=True,
        capture_output=True,
        check=True,
    )
    tracked = [path for path in result.stdout.split("\0") if path and (ROOT / path).exists()]
    ignored_result = subprocess.run(
        ["git", "check-ignore", "--no-index", "-z", "--stdin"],
        cwd=ROOT,
        input="\0".join(tracked) + "\0",
        text=True,
        capture_output=True,
    )
    ignored_tracked = [path for path in ignored_result.stdout.split("\0") if path]
    forbidden_prefixes = (
        ".agents/",
        ".codex/",
        ".codex-qa-",
        ".codebase-memory/",
        ".qa-",
        ".superpowers/",
        "docs/plans/",
        "docs/qa/",
        "docs/superpowers/",
    )
    forbidden_files = {"docs/PROJECT_STATUS.md", "docs/README_SCREENSHOT_AUDIT.md"}
    forbidden_tracked = [
        path
        for path in tracked
        if path in forbidden_files or path.startswith(forbidden_prefixes)
    ]

    assert sorted(set(ignored_tracked + forbidden_tracked)) == []


def test_library_path_can_be_configured_with_environment(monkeypatch, tmp_path):
    configured = tmp_path / "custom-library"
    monkeypatch.setenv("IMAGE_PROMPT_LIBRARY_PATH", str(configured))

    resolved = resolve_library_path()

    assert resolved == configured
    assert (configured / "originals").is_dir()
    assert (configured / "thumbs").is_dir()
    assert (configured / "previews").is_dir()


def test_built_frontend_can_be_served_by_fastapi(tmp_path):
    dist = tmp_path / "dist"
    assets = dist / "assets"
    assets.mkdir(parents=True)
    (dist / "index.html").write_text("<html><body>Image Prompt Library</body></html>")
    (assets / "app.js").write_text("console.log('ok')")

    app = create_app(tmp_path / "library", frontend_dist_path=dist)
    client = TestClient(app)

    root_response = client.get("/")
    assert root_response.status_code == 200
    assert root_response.headers["cache-control"] == "no-store, no-cache, must-revalidate, max-age=0"
    assert root_response.headers["pragma"] == "no-cache"
    assert root_response.headers["expires"] == "0"
    asset_response = client.get("/assets/app.js")
    assert asset_response.status_code == 200
    assert "console.log" in asset_response.text
    assert asset_response.headers["cache-control"] == "public, max-age=31536000, immutable"
    spa_response = client.get("/some/spa/route")
    assert spa_response.status_code == 200
    assert spa_response.headers["cache-control"] == "no-store, no-cache, must-revalidate, max-age=0"
    assert client.get("/api/not-a-real-route").status_code == 404
    assert client.get("/media/db.sqlite").status_code == 404
