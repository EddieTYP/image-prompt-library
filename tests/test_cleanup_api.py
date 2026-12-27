import os
import time
from concurrent.futures import ThreadPoolExecutor, TimeoutError
from io import BytesIO
from threading import Event

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from backend.db import connect
from backend.main import create_app
from backend.repositories import ItemRepository
from backend.services.image_store import media_write_lock, store_image
from backend.services.library_cleanup import LibraryCleanupService


def client(tmp_path):
    return TestClient(create_app(library_path=tmp_path / "library"))


def png_bytes(size=(32, 24), color=(120, 40, 220)):
    buf = BytesIO()
    Image.new("RGB", size, color).save(buf, format="PNG")
    return buf.getvalue()


def create_payload(**overrides):
    payload = {
        "title": "Cleanup Fixture",
        "model": "ChatGPT Image2",
        "cluster_name": "Cleanup",
        "tags": ["cleanup"],
        "prompts": [{"language": "en", "text": "A cleanup fixture", "is_primary": True}],
        "source_name": "fixture",
        "source_url": "https://example.test/cleanup",
    }
    payload.update(overrides)
    return payload


def test_cleanup_preview_reports_broken_image_records_and_unreferenced_files(tmp_path):
    c = client(tmp_path)
    library = tmp_path / "library"
    item = c.post("/api/items", json=create_payload()).json()
    extra = library / "originals" / "extra.png"
    extra.parent.mkdir(parents=True, exist_ok=True)
    extra.write_bytes(b"extra")
    with connect(library) as conn:
        conn.execute(
            """INSERT INTO images(id,item_id,original_path,thumb_path,preview_path,role,sort_order,created_at)
               VALUES(?,?,?,?,?,?,?,datetime('now'))""",
            ("img_broken", item["id"], "originals/missing.png", None, None, "result_image", 0),
        )
        conn.commit()

    preview = c.get("/api/cleanup/preview").json()

    assert preview["broken_image_records"][0]["image_id"] == "img_broken"
    assert preview["unreferenced_files"][0]["path"] == "originals/extra.png"
    assert (library / "originals" / "extra.png").exists()
    with connect(library) as conn:
        assert conn.execute("SELECT COUNT(*) FROM images WHERE id='img_broken'").fetchone()[0] == 1


def test_cleanup_apply_preserves_uncertain_originals_and_broken_records(tmp_path):
    c = client(tmp_path)
    library = tmp_path / "library"
    item = c.post("/api/items", json=create_payload()).json()
    uploaded = c.post(
        f"/api/items/{item['id']}/images",
        data={"role": "result_image"},
        files={"file": ("result.png", png_bytes(), "image/png")},
    ).json()
    extra = library / "originals" / "extra.png"
    extra.write_bytes(b"extra")
    with connect(library) as conn:
        conn.execute(
            """INSERT INTO images(id,item_id,original_path,thumb_path,preview_path,role,sort_order,created_at)
               VALUES(?,?,?,?,?,?,?,datetime('now'))""",
            ("img_broken", item["id"], "originals/missing.png", None, None, "reference_image", 1),
        )
        conn.commit()

    preview = c.get("/api/cleanup/preview").json()
    response = c.post(
        "/api/cleanup/apply",
        json={
            "preview_token": preview["preview_token"],
            "remove_broken_image_records": True,
            "remove_unreferenced_files": True,
        },
    )

    assert response.status_code == 410
    assert extra.exists()
    assert (library / uploaded["original_path"]).exists()
    with connect(library) as conn:
        assert conn.execute("SELECT COUNT(*) FROM images WHERE id='img_broken'").fetchone()[0] == 1
        assert conn.execute("SELECT COUNT(*) FROM images WHERE id=?", (uploaded["id"],)).fetchone()[0] == 1


def test_cleanup_apply_requires_preview_token_before_deleting(tmp_path):
    c = client(tmp_path)
    library = tmp_path / "library"
    c.post("/api/items", json=create_payload())
    extra = library / "originals" / "extra.png"
    extra.write_bytes(b"extra")

    response = c.post(
        "/api/cleanup/apply",
        json={
            "preview_token": "missing",
            "remove_broken_image_records": False,
            "remove_unreferenced_files": True,
        },
    )

    assert response.status_code == 409
    assert extra.exists()


def test_cleanup_preview_ignores_generation_results(tmp_path):
    c = client(tmp_path)
    library = tmp_path / "library"
    c.post("/api/items", json=create_payload())
    generated = library / "generation-results" / "orphan.png"
    generated.parent.mkdir(parents=True, exist_ok=True)
    generated.write_bytes(b"generated")

    preview = c.get("/api/cleanup/preview").json()

    assert [record["path"] for record in preview["unreferenced_files"]] == []
    assert generated.exists()


def test_cleanup_treats_image_record_symlink_as_unsafe_without_deleting_target(tmp_path):
    c = client(tmp_path)
    library = tmp_path / "library"
    item = c.post("/api/items", json=create_payload()).json()
    target = library / "originals" / "target.png"
    link = library / "originals" / "link.png"
    outside_dir = library / "outside-media"
    dir_link = library / "originals" / "linkdir"
    target.parent.mkdir(parents=True, exist_ok=True)
    outside_dir.mkdir(parents=True, exist_ok=True)
    target.write_bytes(b"target")
    (outside_dir / "image.png").write_bytes(b"outside")
    try:
        link.symlink_to(target)
        dir_link.symlink_to(outside_dir, target_is_directory=True)
    except (OSError, NotImplementedError) as exc:
        pytest.skip(f"symlink creation is not available: {exc}")
    with connect(library) as conn:
        conn.execute(
            """INSERT INTO images(id,item_id,original_path,thumb_path,preview_path,role,sort_order,created_at)
               VALUES(?,?,?,?,?,?,?,datetime('now'))""",
            ("img_symlink", item["id"], "originals/link.png", None, None, "result_image", 0),
        )
        conn.execute(
            """INSERT INTO images(id,item_id,original_path,thumb_path,preview_path,role,sort_order,created_at)
               VALUES(?,?,?,?,?,?,?,datetime('now'))""",
            ("img_symlink_parent", item["id"], "originals/linkdir/image.png", None, None, "result_image", 1),
        )
        conn.execute(
            """INSERT INTO images(id,item_id,original_path,thumb_path,preview_path,role,sort_order,created_at)
               VALUES(?,?,?,?,?,?,?,datetime('now'))""",
            ("img_target", item["id"], "originals/target.png", None, None, "result_image", 2),
        )
        conn.commit()

    preview = c.get("/api/cleanup/preview").json()
    response = c.post(
        "/api/cleanup/apply",
        json={
            "preview_token": preview["preview_token"],
            "remove_broken_image_records": True,
            "remove_unreferenced_files": True,
        },
    )

    broken = {record["image_id"]: record["reason"] for record in preview["broken_image_records"]}
    assert broken == {"img_symlink": "unsafe_image_path", "img_symlink_parent": "unsafe_image_path"}
    assert response.status_code == 410
    assert target.exists()
    assert (outside_dir / "image.png").exists()


def test_missing_original_keeps_all_referenced_recovery_copies(tmp_path):
    c = client(tmp_path)
    library = tmp_path / "library"
    item = c.post("/api/items", json=create_payload()).json()
    uploaded = c.post(
        f"/api/items/{item['id']}/images",
        files={"file": ("result.png", png_bytes(), "image/png")},
    ).json()
    recovery_paths = {uploaded["thumb_path"], uploaded["preview_path"]}
    (library / uploaded["original_path"]).unlink()

    preview = c.get("/api/cleanup/preview").json()
    response = c.post("/api/cleanup/apply", json={
        "preview_token": preview["preview_token"],
        "remove_broken_image_records": True,
        "remove_unreferenced_files": True,
    })

    assert [record["image_id"] for record in preview["broken_image_records"]] == [uploaded["id"]]
    assert not recovery_paths.intersection(record["path"] for record in preview["unreferenced_files"])
    assert response.status_code == 410
    for path in recovery_paths:
        assert c.get(f"/media/{path}").status_code == 200
    assert c.get(f"/api/items/{item['id']}").json()["images"][0]["id"] == uploaded["id"]


def test_cleanup_apply_rechecks_stale_preview_after_second_client_upload(tmp_path):
    c = client(tmp_path)
    other = TestClient(c.app)
    library = tmp_path / "library"
    item = c.post("/api/items", json=create_payload()).json()
    store_image(library, png_bytes(), "result.png")

    preview = c.get("/api/cleanup/preview").json()
    assert len(preview["unreferenced_files"]) == 3
    uploaded = other.post(
        f"/api/items/{item['id']}/images",
        files={"file": ("result.png", png_bytes(), "image/png")},
    ).json()
    response = c.post("/api/cleanup/apply", json={
        "preview_token": preview["preview_token"],
        "remove_unreferenced_files": True,
    })

    assert response.status_code == 409
    for column in ("original_path", "thumb_path", "preview_path"):
        assert other.get(f"/media/{uploaded[column]}").status_code == 200


def test_startup_removes_only_old_published_temp_duplicates(tmp_path):
    c = client(tmp_path)
    library = tmp_path / "library"
    stored = store_image(library, png_bytes(), "result.png")
    original = library / stored.original_path
    contents = original.read_bytes()
    age = time.time() - 48 * 60 * 60
    duplicate = original.with_name(f".{original.name}.old_temp.tmp")
    sole_copy = original.with_name(f".{'f' * 64}.png.solecopy.tmp")
    different = original.with_name(f".{original.name}.diffcopy.tmp")
    still_recent = original.with_name(f".{original.name}.new_temp.tmp")
    unrelated = original.with_name("user.tmp")
    referenced = original.with_name(f".{original.name}.ref_temp.tmp")
    for path, data in (
        (duplicate, contents),
        (sole_copy, contents),
        (different, b"different bytes"),
        (still_recent, contents),
        (unrelated, contents),
        (referenced, contents),
    ):
        path.write_bytes(data)
        if path != still_recent:
            os.utime(path, (age, age))

    item = c.post("/api/items", json=create_payload()).json()
    with connect(library) as conn:
        conn.execute(
            """INSERT INTO images(id,item_id,original_path,role,sort_order,created_at)
               VALUES(?,?,?,?,?,datetime('now'))""",
            ("img_recovery", item["id"], referenced.relative_to(library).as_posix(), "result_image", 0),
        )

    with media_write_lock(library), c:
        assert c.get("/api/health").status_code == 200
    assert duplicate.exists(), "maintenance should skip a busy library"

    with c:
        assert c.get("/api/health").status_code == 200

    assert not duplicate.exists()
    for path in (original, sole_copy, different, still_recent, unrelated, referenced):
        assert path.is_file()


def test_startup_maintenance_skips_reference_scan_without_temp_candidates(tmp_path, monkeypatch):
    client(tmp_path)
    library = tmp_path / "library"
    store_image(library, png_bytes(), "result.png")

    def unexpected_reference_scan(*args):
        pytest.fail("maintenance tried to read media references without any temporary candidates")

    monkeypatch.setattr("backend.services.library_cleanup._referenced_media", unexpected_reference_scan)
    LibraryCleanupService(library).maintain()


def test_delete_waits_for_upload_to_commit_shared_media_reference(tmp_path, monkeypatch):
    c = client(tmp_path)
    other = TestClient(c.app)
    first = c.post("/api/items", json=create_payload()).json()
    second = c.post("/api/items", json=create_payload(title="Second item")).json()
    uploaded = c.post(
        f"/api/items/{first['id']}/images",
        files={"file": ("result.png", png_bytes(), "image/png")},
    ).json()

    upload_ready = Event()
    release_upload = Event()
    delete_attempted = Event()
    original_add = ItemRepository.add_image
    original_delete = ItemRepository.delete_item

    def gated_add(repository, item_id, image):
        if item_id == second["id"]:
            upload_ready.set()
            assert release_upload.wait(5)
        return original_add(repository, item_id, image)

    def observed_delete(repository, item_id, *, if_match=None):
        delete_attempted.set()
        return original_delete(repository, item_id, if_match=if_match)

    monkeypatch.setattr(ItemRepository, "add_image", gated_add)
    monkeypatch.setattr(ItemRepository, "delete_item", observed_delete)
    with ThreadPoolExecutor(max_workers=2) as pool:
        upload = pool.submit(
            other.post, f"/api/items/{second['id']}/images",
            files={"file": ("result.png", png_bytes(), "image/png")},
        )
        try:
            assert upload_ready.wait(5)
            deletion = pool.submit(c.delete, f"/api/items/{first['id']}")
            assert delete_attempted.wait(5)
            with pytest.raises(TimeoutError):
                deletion.result(timeout=0.2)
        finally:
            release_upload.set()
        assert upload.result().status_code == 200
        assert deletion.result().status_code == 200

    for column in ("original_path", "thumb_path", "preview_path"):
        assert other.get(f"/media/{uploaded[column]}").status_code == 200
