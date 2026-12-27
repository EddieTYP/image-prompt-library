import re
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

from test_items_api import client, create_payload, png_bytes


def test_batch_delete_skips_changed_works_and_new_attachments(tmp_path):
    c = client(tmp_path)
    items = [c.post("/api/items", json=create_payload(title=f"Selection {i}")).json() for i in range(4)]
    changed, uploaded, missing, untouched = [item["id"] for item in items]
    selection = {item["id"]: item["updated_at"] for item in items if item["id"] != missing}
    assert c.patch(f"/api/items/{changed}", json={"notes": "Updated after selection"}).status_code == 200
    attachment = c.post(f"/api/items/{uploaded}/images", files={"file": ("photo.png", png_bytes(), "image/png")})
    assert attachment.status_code == 200
    response = c.post("/api/items/batch", json={
        "item_ids": [changed, uploaded, missing, untouched], "action": "delete", "expected_updated_at": selection,
    })
    assert response.status_code == 200
    result = response.json()
    assert result["item_ids"] == [untouched]
    assert result["failed"] == 3
    assert result["errors"] == {key: "Item has changed" for key in [changed, uploaded, missing]}
    assert c.get(f"/api/items/{changed}").json()["notes"] == "Updated after selection"
    assert c.get(f"/api/items/{uploaded}").json()["images"][0]["id"] == attachment.json()["id"]
    assert c.get(f"/api/items/{missing}").status_code == 200
    assert c.get(f"/api/items/{untouched}").status_code == 404


def test_batch_move_keeps_a_newer_choice_in_another_tab(tmp_path):
    c = client(tmp_path)
    item = c.post("/api/items", json=create_payload()).json()
    path = f"/api/items/{item['id']}"
    newer = c.patch(path, json={"cluster_name": "After selection"}).json()
    payload = {"item_ids": [item["id"]], "action": "move_collection", "cluster_name": "Archive"}
    for expected, count in ((item, 0), (newer, 1)):
        response = c.post("/api/items/batch", json={**payload, "expected_updated_at": {item["id"]: expected["updated_at"]}})
        assert response.status_code == 200
        assert response.json()["changed"] == count
        assert c.get(path).json()["cluster"]["name"] == ("Archive" if count else "After selection")


def test_batch_tag_delta_preserves_edits_committed_before_the_write(tmp_path, monkeypatch):
    from backend.repositories import ItemRepository
    from backend.schemas import ItemBatchRequest, ItemCreate, ItemUpdate

    repo = ItemRepository(tmp_path / "library")
    item = repo.create_item(ItemCreate(**create_payload(tags=["original"])))
    update = repo.update_item

    def with_other_tab(item_id, payload, *args, **kwargs):
        previous = repo.get_item(item_id)
        other_tag = f"other-{len(previous.tags)}"
        update(item_id, ItemUpdate(tags=[*[tag.name for tag in previous.tags], other_tag]))
        return update(item_id, payload, *args, **kwargs)

    monkeypatch.setattr(repo, "update_item", with_other_tab)
    for action, expected in [
        ("add_tags", {"original", "other-1", "extra"}),
        ("remove_tags", {"original", "other-1", "other-3"}),
    ]:
        repo.batch_items(ItemBatchRequest(item_ids=[item.id], action=action, tags=["extra"]))
        assert {tag.name for tag in repo.get_item(item.id).tags} == expected


def test_clearing_a_translation_is_not_undone_on_next_edit(tmp_path):
    c = client(tmp_path)
    item = c.post("/api/items", json=create_payload(prompts=[
        {"language": "zh_hans", "text": "红龙", "is_original": True, "is_primary": True},
    ])).json()
    assert len(item["prompts"]) == 2
    for text in ("红龙", "红龙飞天"):
        updated = c.patch(f"/api/items/{item['id']}", json={"prompts": [
            {"language": "zh_hans", "text": text, "is_original": True, "is_primary": True},
        ]})
        assert updated.status_code == 200
        assert [(p["language"], p["text"]) for p in updated.json()["prompts"]] == [("zh_hans", text)]


def test_item_versions_reject_stale_edits_and_preserve_metadata(tmp_path):
    c = client(tmp_path)
    created = c.post("/api/items", json=create_payload(notes="old note", prompts=[
        {"language": "en", "text": "Moonlight", "is_primary": True, "is_original": True},
        {"language": "zh_hant", "text": "月光", "provenance": {
            "kind": "translation", "source_language": "en", "derived_from": "en", "method": "fixture",
        }},
    ]))
    path = f"/api/items/{created.json()['id']}"
    initial = c.get(path)
    version = initial.headers["etag"]
    assert re.fullmatch(r'"[0-9a-f]{64}"', version)
    assert created.headers["etag"] == version
    assert initial.headers["cache-control"] == "no-store"
    weak = c.patch(path, headers={"If-Match": f"W/{version}"}, json={"title": "Rejected"})
    assert weak.status_code == 412

    renamed = c.patch(path, headers={"If-Match": version}, json={"title": "New title"})
    assert renamed.status_code == 200
    assert renamed.headers["etag"] != version
    assert renamed.json()["prompts"] == initial.json()["prompts"]
    stale = c.patch(path, headers={"If-Match": version}, json={"tags": ["should not appear"]})
    assert stale.status_code == 412
    assert c.get(path).json() == renamed.json()

    cleared = c.patch(path, headers={"If-Match": renamed.headers["etag"]}, json={
        "notes": None, "cluster_name": None, "source_url": None,
    })
    assert cleared.status_code == 200
    reloaded = c.get(path).json()
    assert reloaded["title"] == "New title"
    assert reloaded["source_name"] == "fixture"
    assert reloaded["prompts"] == initial.json()["prompts"]
    assert reloaded["notes"] is None
    assert reloaded["cluster"] is None
    assert reloaded["source_url"] is None

    assert c.patch(path, json={"tags": ["legacy-client"]}).status_code == 200
    assert c.get(path).headers["etag"] != cleared.headers["etag"]


def test_concurrent_conditional_writes_have_one_winner(tmp_path):
    c = client(tmp_path)
    created = c.post("/api/items", json=create_payload())
    path = f"/api/items/{created.json()['id']}"
    version = created.headers["etag"]
    barrier = Barrier(2)

    def patch(title):
        barrier.wait(timeout=5)
        return c.patch(path, headers={"If-Match": version}, json={"title": title})

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(patch, ["Left", "Right"]))
    assert sorted(result.status_code for result in results) == [200, 412]
    winner = next(result for result in results if result.status_code == 200)
    reloaded = c.get(path)
    assert reloaded.json() == winner.json()
    assert reloaded.headers["etag"] == winner.headers["etag"]


def test_atomic_item_and_image_edits_notice_concurrent_attachments(tmp_path):
    c = client(tmp_path)
    created = c.post("/api/items", json=create_payload())
    path = f"/api/items/{created.json()['id']}"

    def attach(name, color):
        response = c.post(f"{path}/images", files={"file": (name, png_bytes(color=color), "image/png")})
        assert response.status_code == 200
        return response.json()

    first = attach("first.png", (0, 20, 50))
    before_upload = c.get(path).headers["etag"]
    second = attach("concurrent.png", (50, 20, 0))
    stale = c.patch(path, headers={"If-Match": before_upload}, json={
        "title": "Should not persist",
        "images": [{"id": first["id"]}],
    })
    assert stale.status_code == 412
    latest = c.get(path)
    assert latest.json()["title"] == created.json()["title"]
    assert [image["id"] for image in latest.json()["images"]] == [first["id"], second["id"]]

    invalid = c.patch(path, headers={"If-Match": latest.headers["etag"]}, json={
        "title": "Should not persist either",
        "images": [{"id": "unknown"}],
    })
    assert invalid.status_code == 400
    assert c.get(path).json() == latest.json()

    reordered = c.patch(path, headers={"If-Match": latest.headers["etag"]}, json={
        "title": "Atomic image edit",
        "images": [{"id": second["id"]}, {"id": first["id"], "role": "reference_image"}],
    })
    assert reordered.status_code == 200
    reloaded = c.get(path)
    assert reloaded.headers["etag"] == reordered.headers["etag"]
    assert reloaded.json()["title"] == "Atomic image edit"
    assert [(image["id"], image["role"]) for image in reloaded.json()["images"]] == [
        (second["id"], "result_image"), (first["id"], "reference_image"),
    ]

    assert c.delete(path).status_code == 200
    assert c.patch(path, headers={"If-Match": reordered.headers["etag"]}, json={"notes": "draft"}).status_code == 404


def test_conditional_delete_preserves_other_tab_and_allows_current_version(tmp_path):
    c = client(tmp_path)
    created = c.post("/api/items", json=create_payload())
    path = f"/api/items/{created.json()['id']}"
    first_view = created.headers["etag"]
    other_tab = c.patch(path, json={"notes": "keep this change"})
    assert other_tab.status_code == 200
    assert c.delete(path, headers={"If-Match": first_view}).status_code == 412
    assert c.get(path).json() == other_tab.json()
    assert c.delete(path, headers={"If-Match": other_tab.headers["etag"]}).status_code == 200
    assert c.get(path).status_code == 404

def test_delete_checks_the_same_strong_validators_as_patch(tmp_path):
    c = client(tmp_path)
    for template in ['  {}  ', '"older", {}', '*']:
        created = c.post("/api/items", json=create_payload())
        path = f"/api/items/{created.json()['id']}"
        version = created.headers["etag"]
        for rejected in [f"W/{version}", f"{version}, junk", '"old,tag"']:
            assert c.delete(path, headers={"If-Match": rejected}).status_code == 412
        assert c.get(path).headers["etag"] == version
        assert c.delete(path, headers={"If-Match": template.format(version)}).status_code == 200
        assert c.get(path).status_code == 404
