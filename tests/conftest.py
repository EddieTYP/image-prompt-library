import hashlib
import json
import os
import runpy
import tempfile
from pathlib import Path

import pytest


def pytest_configure(config):
    # backend.main builds its default app at import, before pytest fixtures.
    # A shell override must never route collection, upgrade or uninstall tests
    # to a developer's actual library or installed copy.
    from backend import config as settings

    sandbox = tempfile.TemporaryDirectory(prefix="ipl-test-app-")
    config.add_cleanup(sandbox.cleanup)
    isolated = Path(sandbox.name)
    patch = pytest.MonkeyPatch()
    config.add_cleanup(patch.undo)
    for name in ("IMAGE_PROMPT_LIBRARY_PATH", "IMAGE_PROMPT_LIBRARY_PREFIX",
                 "IMAGE_PROMPT_LIBRARY_API_GATE", "BACKEND_HOST", "BACKEND_PORT"):
        patch.delenv(name, raising=False)
    patch.setattr(settings, "DEFAULT_LIBRARY_PATH", isolated / "library")
    for key, name in (("AUTH_PATH", "auth.json"), ("GROK_AUTH_PATH", "grok-auth.json"), ("CONFIG_PATH", "config.json")):
        patch.setenv("IMAGE_PROMPT_LIBRARY_" + key, str(isolated / name))


@pytest.fixture(autouse=True)
def allow_test_client_hostname(monkeypatch):
    monkeypatch.setenv("IMAGE_PROMPT_LIBRARY_ALLOWED_HOSTS", "testserver")


@pytest.fixture(scope="session")
def private_catalog():
    """Only an explicit local run may load real third-party prompt files."""
    if os.environ.get("IPL_TEST_LOCAL_CATALOG") != "1":
        pytest.skip("Local sample catalog check. Set IPL_TEST_LOCAL_CATALOG=1 with the verified packs.")
    from backend.services.sample_packs import MANIFEST_SHA256, manifest_root

    root = manifest_root()
    for name, expected in MANIFEST_SHA256.items():
        raw = (root / name).read_bytes().replace(b"\r\n", b"\n")
        assert hashlib.sha256(raw).hexdigest() == expected, name
    return root


@pytest.fixture(scope="module")
def preview_inputs(tmp_path_factory):
    """Exercise both packs at full size without shipping third-party works to CI."""
    if os.environ.get("IPL_TEST_LOCAL_CATALOG") == "1":
        yield
        return
    from backend.services import sample_packs as packs

    preview = runpy.run_path(str(Path(__file__).resolve().parents[1] / "scripts/export-demo-data.py"))
    needed = set(preview["FEATURED"]).union(*preview["STORIES"].values())
    root = tmp_path_factory.mktemp("preview-inputs")
    pins = {}
    for pack, source, sizes in (
        ("gpt-image-2-skill", "wuyoscar/gpt_image_2_skill", (162, 29)),
        ("awesome-gpt-image-2", "freestylefly/awesome-gpt-image-2", (371, 173)),
    ):
        picks = sorted(slug for slug in needed if slug.startswith(f"sample-{pack}-"))
        for part, size in enumerate(sizes, 1):
            name = packs._base_name(pack, "zh_hant") if part == 1 else f"v2/{pack}.json"
            titles = {lang: f"Prints {lang}" for lang in packs.LANGUAGES}
            rows = []
            for index in range(size):
                key = f"{pack}-{part}-{index}"
                slug = picks.pop() if picks else f"fixture-{key}"
                rows.append({
                    "id": key, "slug": slug, "number": index + 1, "collection_id": "album",
                    "title": key, "titles": {lang: f"{key}-{lang}" for lang in packs.LANGUAGES},
                    "author": "Example curator", "source_url": f"https://example.org/{key}",
                    "additional_sources": [f"https://example.org/credit/{key}"], "image": "fixture.png",
                    "prompts": [{"language": lang, "is_original": lang == "en", "text": f"Study in blue ({lang})"}
                                for lang in packs.LANGUAGES],
                })
            data = {
                "schema_version": 2, "id": f"{pack}-v{part}", "items": rows,
                "source": {"name": source, "url": "https://example.org", "commit": "0" * 40,
                           "license_url": "https://example.org/license"},
                "collections": [{"id": "album", "name": "Prints", "names": titles}],
            }
            file = root / name
            file.parent.mkdir(parents=True, exist_ok=True)
            raw = json.dumps(data).encode()
            file.write_bytes(raw)
            pins[name] = hashlib.sha256(raw).hexdigest()
    with pytest.MonkeyPatch.context() as patch:
        patch.setenv("SAMPLE_DATA_MANIFEST_DIR", str(root))
        patch.setattr(packs, "MANIFEST_SHA256", pins)
        yield
