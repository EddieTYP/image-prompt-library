import json
import sqlite3

import pytest

from backend import db, repositories
from backend.db import connect
from backend.repositories import ItemRepository
from backend.schemas import GenerationJobCreate
from backend.services import generation_jobs


def _populate_library(library, count):
    repo = ItemRepository(library)
    with connect(library) as conn:
        conn.executemany(
            "INSERT INTO clusters(id,name,names,created_at,updated_at) VALUES(?,?,?,?,?)",
            [
                (f"collection-{n}", f"Collection {n}", '{"en":"Collection","zh_hant":"分類"}', "now", "now")
                for n in range(6)
            ],
        )
        conn.executemany(
            "INSERT INTO tags(id,name,kind,created_at) VALUES(?,?,?,?)",
            [(f"tag-{n}", f"Tag {n}", "general" if n % 2 else "topic", "now") for n in range(12)],
        )
        for n in range(count):
            item_id = f"item-{n:05d}"
            ts = f"2026-01-{n % 28 + 1:02d}T12:00:00+00:00"
            conn.execute(
                """INSERT INTO items(id,title,slug,model,source_name,source_url,cluster_id,rating,
                    favorite,archived,created_at,updated_at)
                    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)""",
                (
                    item_id, f"Scene {n % 60}", f"scene-{n}", f"Model {n % 5}",
                    None if n % 3 == 0 else f"Source {n % 7}", f"https://example.test/source/{n}",
                    None if n % 4 == 0 else f"collection-{n % 6}",
                    n % 5, int(n % 2 == 0), int(n % 17 == 0), ts, ts,
                ),
            )
            if n % 4:
                conn.executemany(
                    "INSERT INTO item_tags(item_id,tag_id) VALUES(?,?)",
                    [(item_id, f"tag-{number}") for number in (n % 6, n % 6 + 6, (n + 2) % 6)],
                )
            if n % 13:
                conn.executemany(
                    """INSERT INTO prompts(id,item_id,language,text,is_primary,is_original,provenance,created_at,updated_at)
                       VALUES(?,?,?,?,?,?,?,?,?)""",
                    [
                        (item_id + "-zh", item_id, "zh_hant", "山脈景觀 " * 50, 1, 0,
                         json.dumps({"kind": "translation", "detail": "access_token=private-fixture"}), ts, ts),
                        (item_id + "-en", item_id, "en", f"Detailed landscape {n}", 0, 1,
                         '{"kind":"manual","source_language":"en"}', ts, ts),
                        (item_id + "-fr", item_id, "fr", f"Paysage {n}", 0, 0, "{legacy invalid", ts, ts),
                    ],
                )
            if n % 9:
                images = (
                    ("reference", "reference_image", 0),
                    ("later", "result_image" if n % 8 else "reference_image", 3),
                    ("chosen", "result_image" if n % 8 else "reference_image", 1),
                    ("same-order", "result_image" if n % 8 else "reference_image", 1),
                )
                conn.executemany(
                    """INSERT INTO images(id,item_id,original_path,thumb_path,preview_path,remote_url,width,height,
                        file_sha256,generation_provider,generation_model,role,sort_order,created_at)
                        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                    [
                        (
                            f"{item_id}-{label}", item_id, f"originals/{item_id}-{label}.png",
                            f"thumbs/{item_id}-{label}.webp", f"previews/{item_id}-{label}.webp",
                            f"https://example.test/images/{item_id}-{label}.png", 1200, 800, f"{n:064x}",
                            "fixture-provider", "fixture-model", role, order, ts,
                        )
                        for label, role, order in images
                    ],
                )
    return repo


def test_list_items_matches_previous_per_item_summary(tmp_path):
    library = tmp_path / "library"
    repo = _populate_library(library, 28)
    page = repo.list_items(archived=None, limit=40)
    with connect(library) as conn:
        rows = conn.execute("""
            SELECT i.*, c.id cluster_id, c.name cluster_name, c.names cluster_names,
                   c.description cluster_description, c.sort_order cluster_sort_order
            FROM items i LEFT JOIN clusters c ON c.id=i.cluster_id
            ORDER BY i.updated_at DESC, i.id
        """)
        expected = [repo._summary_from_row(conn, row) for row in rows]
    assert page.items == expected
    assert page.total == 28
    mixed = next(item for item in page.items if item.id == "item-00001")
    assert [prompt.language for prompt in mixed.prompts] == ["zh_hant", "en", "fr"]
    assert mixed.prompts[0].provenance["detail"] == "[redacted credential data]"
    assert mixed.prompts[1].is_original is True
    assert mixed.prompts[2].provenance == {}
    assert len(mixed.prompt_snippet) == 220
    assert mixed.first_image.id == mixed.id + "-chosen"
    assert mixed.first_image.generation_provider == "fixture-provider"
    reference_only = next(item for item in page.items if item.id == "item-00008")
    assert reference_only.first_image.id == reference_only.id + "-reference"


def test_thousand_item_page_loads_with_bounded_queries(tmp_path, monkeypatch):
    repo = _populate_library(tmp_path / "library", 1000)
    statements = []

    def traced_connect(library):
        conn = connect(library)
        if hasattr(conn, "setlimit"):
            conn.setlimit(sqlite3.SQLITE_LIMIT_VARIABLE_NUMBER, 999)
        conn.set_trace_callback(statements.append)
        return conn

    monkeypatch.setattr(repositories, "connect", traced_connect)
    page = repo.list_items(archived=None, limit=1000)
    assert len(page.items) == page.total == 1000
    assert sum(statement.lstrip().upper().startswith("SELECT") for statement in statements) <= 8


def test_hot_read_paths_release_their_connections_and_preserve_borrowed_ones(tmp_path, monkeypatch):
    library = tmp_path / "library"
    _populate_library(library, 4)
    job = generation_jobs.GenerationJobRepository(library).create_job(GenerationJobCreate(prompt_text="read test"))
    connections = []

    def traced_connect(path):
        connection = connect(path)
        connections.append(connection)
        return connection

    for module in (db, repositories, generation_jobs):
        monkeypatch.setattr(module, "connect", traced_connect)
    jobs = generation_jobs.GenerationJobRepository(library)
    assert len(connections) == 1
    jobs.items.list_items()
    jobs.items.get_item("item-00001")
    jobs.list_jobs()
    jobs.get_job(job.id)
    assert len(connections) == 5  # One for initialization, one per read.
    for connection in connections:
        with pytest.raises(sqlite3.ProgrammingError, match="closed"):
            connection.execute("SELECT 1")
    with connect(library) as writer:
        writer.execute("BEGIN IMMEDIATE")
        assert jobs.get_job(job.id, _connection=writer).id == job.id
        assert writer.in_transaction


def test_list_uses_a_consistent_snapshot(tmp_path, monkeypatch):
    library = tmp_path / "library"
    repo = _populate_library(library, 3)
    mutated = False
    with connect(library) as conn:
        assert conn.execute("PRAGMA journal_mode=WAL").fetchone()[0] == "wal"

    def mutate_after_first_read(statement):
        nonlocal mutated
        if mutated or not statement.lstrip().upper().startswith("SELECT I.*"):
            return
        with connect(library) as writer:
            writer.execute("UPDATE items SET title='Changed during list' WHERE id='item-00001'")
            writer.execute("UPDATE prompts SET text='New prompt' WHERE id='item-00001-zh'")
        mutated = True

    def traced_connect(library):
        conn = connect(library)
        conn.set_trace_callback(mutate_after_first_read)
        return conn

    monkeypatch.setattr(repositories, "connect", traced_connect)
    page = repo.list_items(archived=None)
    assert mutated
    old = next(item for item in page.items if item.id == "item-00001")
    assert old.title == "Scene 1"
    assert old.prompts[0].text.startswith("山脈景觀")
    refreshed = next(item for item in repo.list_items(archived=None).items if item.id == old.id)
    assert refreshed.title == "Changed during list"
    assert refreshed.prompts[0].text == "New prompt"


def test_list_sort_ties_use_stable_page_boundaries(tmp_path):
    library = tmp_path / "library"
    repo = _populate_library(library, 8)
    with connect(library) as conn:
        conn.execute("UPDATE items SET title='Same',rating=0,created_at='now',updated_at='now',model='Model',source_name=NULL")
    for sort in ("updated_desc", "created_desc", "created_asc", "title_asc", "title_desc", "source_asc", "model_asc", "rating_desc"):
        page = repo.list_items(archived=None, sort=sort, limit=3, offset=2)
        assert [item.id for item in page.items] == ["item-00002", "item-00003", "item-00004"]


def test_keyword_search_combines_prefix_and_literal_matches_without_multiplying_rows(tmp_path):
    library = tmp_path / "library"
    repo = _populate_library(library, 12)
    with connect(library) as conn:
        conn.execute("UPDATE prompts SET text='山脈薄霧 !+? midnight' WHERE item_id='item-00001'")
        conn.execute("UPDATE tags SET name='霧中薄霧' WHERE id='tag-7'")
        conn.execute("UPDATE items SET notes='!+? moonlight' WHERE id='item-00002'")
        conn.execute("UPDATE items SET source_name='midnight' WHERE id='item-00003'")
        # One legacy entry is missing from the full-text index.
        for n in range(2, 12):
            repo.rebuild_search(conn, f"item-{n:05d}")

    def matches(q, **options):
        result = repo.list_items(q=q, sort="title_asc", **options)
        return result.total, [item.id for item in result.items]

    assert matches("midn") == (2, ["item-00001", "item-00003"])
    assert matches("dnight") == (1, ["item-00001"])
    assert matches("薄霧") == (2, ["item-00001", "item-00007"])
    assert matches("!+?", limit=1, offset=1) == (2, ["item-00002"])
    assert matches("!+?", limit=1, offset=2) == (2, [])
    assert matches("m_o%ght", favorite=True) == (1, ["item-00002"])
    assert matches("tag:薄霧 has:image 薄霧") == (2, ["item-00001", "item-00007"])
    assert matches("ollection 1", limit=1, offset=1) == (2, ["item-00007"])
    assert matches("missing") == (0, [])
    assert matches("Scene", limit=0) == (11, [])


def test_collections_read_during_write_and_retain_archived_only_clusters(tmp_path, monkeypatch):
    library = tmp_path / "library"
    repo = _populate_library(library, 24)
    with connect(library) as conn:
        conn.execute("UPDATE items SET archived=1 WHERE cluster_id='collection-3'")
        conn.execute("UPDATE items SET archived=1 WHERE id='item-00002'")

    def without_wait(path):
        reader = connect(path)
        reader.execute("PRAGMA busy_timeout=0")
        return reader

    monkeypatch.setattr(repositories, "connect", without_wait)
    with connect(library) as writer:
        writer.execute("BEGIN IMMEDIATE")
        writer.execute("UPDATE items SET cluster_id=NULL WHERE id='item-00001'")
        visible = {cluster.id: cluster for cluster in repo.list_clusters()}
        assert "collection-3" not in visible
        assert visible["collection-1"].count == 4
        assert "item-00001" in visible["collection-1"].preview_item_ids
        assert "item-00002" not in visible["collection-2"].preview_item_ids
        writer.rollback()

    repo.list_clusters()
    with connect(library) as conn:
        assert conn.execute("SELECT COUNT(*) FROM clusters").fetchone()[0] == 6
