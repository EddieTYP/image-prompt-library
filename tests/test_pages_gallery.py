import hashlib
import runpy
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
gallery = runpy.run_path(str(ROOT / "scripts/pages-gallery.py"))


def test_community_selection_has_complete_credits_and_comparisons():
    layout, rows, featured = gallery["selection"]()
    works = {row["slug"]: row for row in rows}
    assert len(works) == 735
    assert len(featured) == 22
    assert len({row["sha256"] for row in rows}) == 728
    assert {row["category"] for row in rows} == {group["zh_hant"] for group in layout["categories"]}
    for row in rows:
        assert row["links"] and row["author"].strip()
        assert all(row["titles"][lang].strip() for lang in ("en", "zh_hant", "zh_hans"))
        assert row["prompts"] and all(prompt["text"].strip() for prompt in row["prompts"])
    assert set(layout["stories"]) == {"generate", "stickers", "winter", "poster"}
    for example, pair in layout["stories"].items():
        left, right = [works[slug] for slug in pair]
        assert left["sha256"] != right["sha256"]
        if example in {"generate", "stickers"}:
            originals = [next(p["text"] for p in work["prompts"] if p["is_original"]) for work in (left, right)]
            assert originals[0] == originals[1]


def test_pinned_media_rejects_mismatched_or_unsafe_inputs(tmp_path):
    content = b"test gallery image"
    digest = hashlib.sha256(content).hexdigest()
    row = dict(edition="B2", slug="demo", image="data/images/case1.jpg", sha256=digest)
    cache = tmp_path / digest
    cache.write_bytes(content)
    assert gallery["original"](row, tmp_path) == content
    cache.write_bytes(b"corrupt")
    with pytest.raises(ValueError, match="mismatch"):
        gallery["original"](row, tmp_path)
    for path in ("../file", "docs/../private.jpg", "https://example.com/a.jpg", "docs/secret.txt"):
        with pytest.raises(ValueError, match="path"):
            gallery["source_url"]({**row, "image": path})


def test_pages_only_uses_the_reviewed_collection():
    workflow = (ROOT / ".github/workflows/pages.yml").read_text(encoding="utf-8")
    assert workflow.index("scripts/pages-gallery.py") < workflow.index("npm run build:demo")
    assert workflow.index("check-sample-distribution.py community") < workflow.index("actions/upload-pages-artifact")
    assert "path: frontend/dist" in workflow
    assert "IPL_PAGES_COLLECTION" not in (ROOT / ".github/workflows/release-assets.yml").read_text(encoding="utf-8")
