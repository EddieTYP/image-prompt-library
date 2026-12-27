from concurrent.futures import ThreadPoolExecutor, TimeoutError
from threading import Event

import pytest
from PIL import Image

from fastapi.testclient import TestClient
from backend.main import create_app
from backend.db import connect
from backend.services import import_drafts
from backend.services.import_drafts import ImportDraftRepository


def client(tmp_path):
    return TestClient(create_app(library_path=tmp_path / "library"))


def draft_payload(**overrides):
    payload = {
        "source_type": "repository",
        "source_name": "fixture repo",
        "source_url": "https://github.com/example/prompts/blob/main/gallery.md#item-1",
        "source_ref": "abc123",
        "source_path": "gallery.md",
        "title": "Red Dragon Cloud",
        "model": "ChatGPT Image2",
        "author": "@artist",
        "suggested_cluster_name": "Fantasy",
        "suggested_tags": ["dragon", "cloud"],
        "prompts": [
            {
                "language": "zh_hans",
                "text": "红龙云图",
                "is_original": True,
                "provenance": {"kind": "source", "source_language": "zh_hans"},
            }
        ],
        "media": [
            {"url": "https://example.test/red-dragon.png", "role": "result_image", "kind": "remote"}
        ],
        "warnings": ["fixture warning"],
        "confidence": 0.82,
    }
    payload.update(overrides)
    return payload


def test_import_draft_can_be_staged_previewed_and_accepted(tmp_path):
    c = client(tmp_path)

    staged = c.post("/api/import-drafts", json=draft_payload()).json()

    assert staged["status"] == "staged"
    assert staged["title"] == "Red Dragon Cloud"
    assert staged["source_type"] == "repository"
    assert staged["source_ref"] == "abc123"
    assert staged["source_path"] == "gallery.md"
    assert staged["suggested_cluster_name"] == "Fantasy"
    assert staged["duplicate_of_item_id"] is None
    assert staged["warnings"] == ["fixture warning"]
    assert staged["media"][0]["url"] == "https://example.test/red-dragon.png"

    listed = c.get("/api/import-drafts").json()
    assert listed["total"] == 1
    assert listed["drafts"][0]["id"] == staged["id"]

    accepted = c.post(f"/api/import-drafts/{staged['id']}/accept").json()
    assert accepted["draft"]["status"] == "accepted"
    assert accepted["item"]["title"] == "Red Dragon Cloud"
    assert accepted["item"]["cluster"]["name"] == "Fantasy"
    assert {tag["name"] for tag in accepted["item"]["tags"]} == {"dragon", "cloud"}
    prompts = {prompt["language"]: prompt for prompt in accepted["item"]["prompts"]}
    assert prompts["zh_hans"]["is_original"] is True
    assert prompts["zh_hant"]["text"] == "紅龍雲圖"
    assert prompts["zh_hant"]["provenance"]["kind"] == "conversion"
    assert accepted["item"]["source_url"] == draft_payload()["source_url"]

    assert c.post(f"/api/import-drafts/{staged['id']}/accept").status_code == 409


def test_import_draft_marks_duplicate_by_source_url_and_accept_rejects_it(tmp_path):
    c = client(tmp_path)
    existing = c.post("/api/items", json={
        "title": "Existing Dragon",
        "source_name": "fixture repo",
        "source_url": draft_payload()["source_url"],
        "prompts": [{"language": "en", "text": "existing", "is_original": True}],
    }).json()

    staged = c.post("/api/import-drafts", json=draft_payload()).json()

    assert staged["status"] == "duplicate"
    assert staged["duplicate_of_item_id"] == existing["id"]
    response = c.post(f"/api/import-drafts/{staged['id']}/accept")
    assert response.status_code == 409
    assert "duplicate" in response.json()["detail"].lower()


def test_import_draft_marks_duplicate_by_normalized_prompt_text(tmp_path):
    c = client(tmp_path)
    existing = c.post("/api/items", json={
        "title": "Existing Prompt",
        "source_url": "https://example.test/different",
        "prompts": [{"language": "zh_hans", "text": "红龙云图", "is_original": True}],
    }).json()

    staged = c.post("/api/import-drafts", json=draft_payload(source_url="https://example.test/new-url")).json()

    assert staged["status"] == "duplicate"
    assert staged["duplicate_of_item_id"] == existing["id"]


def test_import_draft_tables_are_migrated(tmp_path):
    c = client(tmp_path)
    assert c.get("/api/health").status_code == 200
    with connect(tmp_path / "library") as conn:
        tables = {row["name"] for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    assert "import_drafts" in tables


@pytest.mark.parametrize("pause", ["before_duplicate_scan", "after_duplicate_scan"])
def test_competing_accepts_create_one_item_and_keep_the_accepted_draft(tmp_path, monkeypatch, pause):
    first = client(tmp_path)
    second = TestClient(first.app)
    draft = first.post("/api/import-drafts", json=draft_payload()).json()
    uri = f"/api/import-drafts/{draft['id']}/accept"
    arrived = Event()
    release = Event()
    original_scan = ImportDraftRepository._find_duplicate

    def gated_scan(repository, payload, *args, **kwargs):
        if arrived.is_set():
            return original_scan(repository, payload, *args, **kwargs)
        if pause == "after_duplicate_scan":
            found = original_scan(repository, payload, *args, **kwargs)
        arrived.set()
        assert release.wait(8)
        if pause == "before_duplicate_scan":
            return original_scan(repository, payload, *args, **kwargs)
        return found

    monkeypatch.setattr(ImportDraftRepository, "_find_duplicate", gated_scan)
    with ThreadPoolExecutor(max_workers=2) as pool:
        first_attempt = pool.submit(first.post, uri)
        try:
            assert arrived.wait(5)
            second_attempt = pool.submit(second.post, uri)
            try:
                second_attempt.result(timeout=1)
            except TimeoutError:
                pass
        finally:
            release.set()
        results = [first_attempt.result(), second_attempt.result()]

    assert sorted(result.status_code for result in results) == [200, 409]
    accepted = next(result.json() for result in results if result.status_code == 200)
    assert first.get("/api/items").json()["total"] == 1
    saved = first.get(f"/api/import-drafts/{draft['id']}").json()
    assert saved["status"] == "accepted"
    assert saved["accepted_item_id"] == accepted["item"]["id"]
    assert saved["duplicate_of_item_id"] is None


@pytest.mark.parametrize("problem", ["missing_original", "missing_stage", "invalid_role", "invalid_bytes", "unsafe_path"])
def test_invalid_local_media_keeps_draft_and_rolls_back_entire_item(tmp_path, problem):
    c = client(tmp_path)
    library = tmp_path / "library"
    staging = library / "import-staging" / "fixture"
    staging.mkdir(parents=True)
    Image.new("RGB", (16, 12), "red").save(staging / "first.png")
    Image.new("RGB", (16, 12), "blue").save(staging / "second.png")
    Image.new("RGB", (16, 12), "blue").save(library / "originals" / "known.png")
    media = [
        {"staged_path": "import-staging/fixture/first.png", "kind": "local_file", "role": "result_image"}
    ]
    second = {"staged_path": "import-staging/fixture/second.png", "kind": "local_file", "role": "result_image"}
    if problem == "missing_original":
        second = {"original_path": "originals/missing.png", "kind": "local_file"}
    elif problem == "missing_stage":
        second.update(staged_path="import-staging/fixture/missing.png", original_path="originals/known.png")
    elif problem == "invalid_role":
        second["role"] = "bad_role"
    elif problem == "unsafe_path":
        second["staged_path"] = "import-staging/../originals/known.png"
    else:
        (staging / "second.png").write_bytes(b"invalid image")
    media.append(second)
    draft = c.post("/api/import-drafts", json=draft_payload(media=media)).json()

    response = c.post(f"/api/import-drafts/{draft['id']}/accept")
    assert response.status_code in {409, 422}
    assert c.get(f"/api/import-drafts/{draft['id']}").json() == draft
    with connect(library) as conn:
        assert conn.execute("SELECT COUNT(*) FROM items").fetchone()[0] == 0
        assert conn.execute("SELECT COUNT(*) FROM images").fetchone()[0] == 0
    assert list((library / "originals").rglob("*.png")) == [library / "originals" / "known.png"]
    assert list((library / "previews").rglob("*.webp")) == []


def test_import_draft_can_accept_an_existing_local_original(tmp_path):
    c = client(tmp_path)
    library = tmp_path / "library"
    original = "originals/fixture.png"
    Image.new("RGB", (16, 12), "indigo").save(library / original)
    draft = c.post("/api/import-drafts", json=draft_payload(
        media=[{"original_path": original, "kind": "local_file", "role": "result_image"}]
    )).json()

    response = c.post(f"/api/import-drafts/{draft['id']}/accept")
    assert response.status_code == 200
    image, = response.json()["item"]["images"]
    assert image["original_path"] == original
    assert c.get(f"/media/{original}").status_code == 200


@pytest.mark.parametrize("root", ["generation-results", "generation-references"])
def test_accepted_draft_owns_its_copy_of_transient_generation_media(tmp_path, root):
    c = client(tmp_path)
    library = tmp_path / "library"
    source = library / root / "temporary.png"
    source.parent.mkdir(exist_ok=True)
    Image.new("RGB", (18, 16), "indigo").save(source)
    draft = c.post("/api/import-drafts", json=draft_payload(
        media=[{"original_path": f"{root}/{source.name}", "kind": "local_file"}]
    )).json()
    response = c.post(f"/api/import-drafts/{draft['id']}/accept")
    assert response.status_code == 200
    image, = response.json()["item"]["images"]
    assert image["original_path"].startswith("originals/")
    assert (library / image["original_path"]).read_bytes() == source.read_bytes()


def test_transient_media_lost_after_validation_leaves_retryable_draft(tmp_path, monkeypatch):
    from backend.services.import_drafts import ImportDraftRepository

    c = client(tmp_path)
    source = tmp_path / "library" / "generation-results" / "temporary.png"
    source.parent.mkdir(exist_ok=True)
    Image.new("RGB", (18, 16), "indigo").save(source)
    draft = c.post("/api/import-drafts", json=draft_payload(
        media=[{"original_path": "generation-results/temporary.png", "kind": "local_file"}]
    )).json()
    original_prepare = ImportDraftRepository._prepare_media

    def simulate_discard(self, media):
        prepared = original_prepare(self, media)
        source.rename(source.with_suffix(".discarded"))
        return prepared

    with monkeypatch.context() as patch:
        patch.setattr(ImportDraftRepository, "_prepare_media", simulate_discard)
        assert c.post(f"/api/import-drafts/{draft['id']}/accept").status_code == 409
    assert c.get(f"/api/import-drafts/{draft['id']}").json() == draft
    assert c.get("/api/items").json()["total"] == 0
    source.with_suffix(".discarded").rename(source)
    assert c.post(f"/api/import-drafts/{draft['id']}/accept").status_code == 200


def test_accept_rolls_back_when_second_image_cannot_be_published(tmp_path, monkeypatch):
    c = client(tmp_path)
    library = tmp_path / "library"
    staging = library / "import-staging" / "fixture"
    staging.mkdir(parents=True)
    Image.new("RGB", (16, 12), "red").save(staging / "first.png")
    Image.new("RGB", (16, 12), "blue").save(staging / "second.png")
    draft = c.post("/api/import-drafts", json=draft_payload(media=[
        {"staged_path": "import-staging/fixture/first.png", "kind": "local_file", "role": "result_image"},
        {"staged_path": "import-staging/fixture/second.png", "kind": "local_file", "role": "reference_image"},
    ])).json()
    uri = f"/api/import-drafts/{draft['id']}/accept"
    original_store = import_drafts.store_image

    def fail_second_store(library_path, data, filename):
        if filename == "second.png":
            raise OSError("fixture write failure")
        return original_store(library_path, data, filename)

    with monkeypatch.context() as patch:
        patch.setattr(import_drafts, "store_image", fail_second_store)
        assert c.post(uri).status_code == 409
    assert c.get(f"/api/import-drafts/{draft['id']}").json() == draft
    with connect(library) as conn:
        assert conn.execute("SELECT COUNT(*) FROM items").fetchone()[0] == 0
        assert conn.execute("SELECT COUNT(*) FROM images").fetchone()[0] == 0

    retried = c.post(uri)
    assert retried.status_code == 200
    assert [image["role"] for image in retried.json()["item"]["images"]] == ["result_image", "reference_image"]
    assert c.get("/api/items").json()["total"] == 1
