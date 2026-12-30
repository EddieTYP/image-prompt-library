import importlib.util
from pathlib import Path
import sys

import pytest

from backend import db


ROOT = Path(__file__).resolve().parents[1]
TOOL = ROOT / "scripts/release-smoke.py"
spec = importlib.util.spec_from_file_location("release_smoke", TOOL)
smoke = importlib.util.module_from_spec(spec)
spec.loader.exec_module(smoke)


def test_smoke_compares_the_archive_and_both_sidecars(tmp_path, monkeypatch):
    version = "v1.2.3"
    files = [tmp_path / f"image-prompt-library-{version}{suffix}"
             for suffix in (".tar.gz", ".manifest.json", ".tar.gz.sha256")]
    for path in files:
        path.write_bytes(path.name.encode())
    expected = smoke.asset_digest(tmp_path, version)
    monkeypatch.setattr(sys, "argv", [str(TOOL), "assets", str(tmp_path), version, expected])
    smoke.main()
    for path in files:
        original = path.read_bytes()
        path.write_bytes(original + b"changed")
        with pytest.raises(SystemExit, match="Installer downloads differ"):
            smoke.main()
        path.write_bytes(original)


def test_recovery_probe_reads_the_card_and_rejects_wrong_ledgers_before_opening(tmp_path, monkeypatch):
    monkeypatch.setenv("BASELINE_VERSION", "v0.12.0")
    library = tmp_path / "library"
    originals = library / "originals"
    originals.mkdir(parents=True)
    (originals / "release-smoke-sentinel.txt").write_text("release-smoke\n", encoding="utf-8-sig")

    def probe(stage):
        monkeypatch.setattr(sys, "argv", [str(TOOL), stage, str(ROOT), str(library)])
        smoke.main()

    monkeypatch.setattr(sys, "path", sys.path.copy())
    current = db.MIGRATIONS
    baseline = current[:current.index("013_item_write_receipts.sql")]
    monkeypatch.setattr(db, "MIGRATIONS", baseline)
    probe("seed")
    probe("recovered")
    with pytest.raises(SystemExit, match="fresh"):
        probe("seed")

    monkeypatch.setattr(db, "MIGRATIONS", current)
    with pytest.raises(SystemExit, match="database version"):
        probe("upgraded")
    assert smoke.read_ledger(library / "db.sqlite") == baseline
    db.init_db(library)
    probe("upgraded")

    monkeypatch.setattr(db, "MIGRATIONS", baseline)
    with pytest.raises(SystemExit, match="database version"):
        probe("recovered")
    assert smoke.read_ledger(library / "db.sqlite") == current
    monkeypatch.setattr(db, "MIGRATIONS", current)
    original, = originals.rglob("*.png")
    original.write_bytes(b"damaged")
    with pytest.raises(SystemExit, match="original file changed"):
        probe("upgraded")


def test_same_schema_probe_checks_batch_results_after_restore_and_rollback(tmp_path, monkeypatch):
    library = tmp_path / "library"
    originals = library / "originals"
    originals.mkdir(parents=True)
    (originals / "release-smoke-sentinel.txt").write_text("release-smoke\n", encoding="utf-8")
    monkeypatch.setenv("BASELINE_VERSION", "v0.13.1")
    monkeypatch.setattr(sys, "path", sys.path.copy())

    def probe(stage):
        monkeypatch.setattr(sys, "argv", [str(TOOL), stage, str(ROOT), str(library)])
        smoke.main()

    probe("seed")
    probe("upgraded")
    probe("recovered")
    results = list((library / "generation-results").rglob("*.png"))
    assert len(results) == 3
    results[1].write_bytes(results[0].read_bytes())
    with pytest.raises(SystemExit, match="batch result"):
        probe("recovered")
