from io import BytesIO
from pathlib import Path
from PIL import Image
from backend.services.image_store import store_image


def png_bytes(size=(320, 200), color=(120, 40, 220)):
    buf = BytesIO()
    Image.new("RGB", size, color).save(buf, format="PNG")
    return buf.getvalue()


def test_store_image_creates_original_thumb_and_preview(tmp_path: Path):
    record = store_image(tmp_path / "library", png_bytes(), "sample.png")
    assert record.width == 320
    assert record.height == 200
    assert len(record.file_sha256) == 64
    assert (tmp_path / "library" / record.original_path).exists()
    assert (tmp_path / "library" / record.thumb_path).exists()
    assert (tmp_path / "library" / record.preview_path).exists()
    with Image.open(tmp_path / "library" / record.thumb_path) as thumb:
        assert max(thumb.size) <= 420


def test_store_image_repairs_corrupt_existing_original_without_file_digest(tmp_path: Path, monkeypatch):
    library = tmp_path / "library"
    data = png_bytes()
    monkeypatch.delattr("hashlib.file_digest", raising=False)
    first = store_image(library, data, "sample.png")
    original = library / first.original_path
    original.write_bytes(b"truncated")

    second = store_image(library, data, "sample.png")

    assert second.original_path == first.original_path
    assert original.read_bytes() == data


def test_store_image_rejects_too_many_pixels(tmp_path: Path):
    data = png_bytes(size=(5000, 5000))
    try:
        store_image(tmp_path / "library", data, "huge.png")
    except ValueError as exc:
        assert "too large" in str(exc)
    else:
        raise AssertionError("expected oversized image to be rejected")


def test_duplicate_accept_preserves_open_renditions_and_repairs_only_corrupt_one(tmp_path, monkeypatch):
    from backend.services import image_store

    root = tmp_path / "library"
    source = png_bytes()
    first = store_image(root, source, "file.png")
    thumb, preview = root / first.thumb_path, root / first.preview_path
    expected = thumb.read_bytes()
    writes = []
    original_replace = image_store.os.replace

    def replace(src, dest):
        if dest == preview:
            raise PermissionError("Windows preview is open for reading")
        writes.append(dest)
        original_replace(src, dest)

    monkeypatch.setattr(image_store.os, "replace", replace)
    with preview.open("rb") as handle:
        assert store_image(root, source, "duplicate.png") == first
        assert writes == []
        thumb.write_bytes(b"broken")
        assert store_image(root, source, "duplicate.png") == first
        assert writes == [thumb]
        assert thumb.read_bytes() == expected
        assert handle.read() == preview.read_bytes()


def test_duplicate_renditions_are_verified_before_reuse_and_rechecked_before_commit(tmp_path, monkeypatch):
    from backend.services import image_store

    root = tmp_path / "library"
    data = png_bytes(size=(560, 500))
    record = store_image(root, data)
    preview = root / record.preview_path
    expected = preview.read_bytes()
    original_save = Image.Image.save
    encodes = []

    def save(image, fp, format=None, **kwargs):
        encodes.append(format)
        return original_save(image, fp, format, **kwargs)

    monkeypatch.setattr(Image.Image, "save", save)
    assert store_image(root, data) == record
    assert encodes == []
    # A stale file of exactly the expected length must not be trusted.
    preview.write_bytes(bytes(len(expected)))
    assert store_image(root, data) == record
    assert preview.read_bytes() == expected
    assert "WEBP" in encodes
    encodes.clear()
    prepared = image_store.prepare_image(root, data, "test.png")
    assert encodes == []
    preview.write_bytes(b"changed while waiting for the write lock")
    assert image_store.store_prepared_image(root, prepared) == record
    assert preview.read_bytes() == expected


def test_prepare_images_bounds_parallel_decode_before_the_writer_lock(tmp_path, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier, Event, Lock
    from backend.services.image_store import prepare_image

    sources = [png_bytes((601 + i, 401)) for i in range(4)]
    start, two_decoding, third_decode, release = Barrier(4), Event(), Event(), Event()
    guard = Lock()
    active = peak = 0
    original = Image.open

    def blocked_open(*args, **kwargs):
        nonlocal active, peak
        with guard:
            active += 1
            peak = max(peak, active)
            if active == 2:
                two_decoding.set()
            if active > 2:
                third_decode.set()
        try:
            assert release.wait(5)
            return original(*args, **kwargs)
        finally:
            with guard:
                active -= 1

    def prepare(data):
        start.wait(5)
        return prepare_image(tmp_path, data, "sample.png")

    monkeypatch.setattr(Image, "open", blocked_open)
    with ThreadPoolExecutor(max_workers=4) as pool:
        futures = [pool.submit(prepare, data) for data in sources]
        try:
            assert two_decoding.wait(5)
            # Even with every caller ready, only two may enter Image.open.
            assert not third_decode.wait(0.15)
        finally:
            release.set()
        assert [f.result().width for f in futures] == [601, 602, 603, 604]
    assert peak == 2


def test_large_frames_share_one_decode_budget(tmp_path, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier, Event, Lock
    import backend.services.image_store as store
    from PIL import PngImagePlugin

    # Scale the pixel budget down so two tiny test images exceed it together.
    monkeypatch.setattr(store, "MAX_IMAGE_PIXELS", 10_000)
    sources = [png_bytes((92 + i, 90)) for i in range(2)]
    start, first, overlap, release = Barrier(2), Event(), Event(), Event()
    guard = Lock()
    original = PngImagePlugin.PngImageFile.load

    def observe(image, *args, **kwargs):
        with guard:
            if first.is_set() and not release.is_set():
                overlap.set()
            first.set()
        assert release.wait(5)
        return original(image, *args, **kwargs)

    def prepare(data):
        start.wait(5)
        return store.prepare_image(tmp_path, data, "large.png")

    monkeypatch.setattr(PngImagePlugin.PngImageFile, "load", observe)
    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(prepare, data) for data in sources]
        try:
            assert first.wait(5)
            assert not overlap.wait(0.2)
        finally:
            release.set()
        assert [f.result().width for f in futures] == [92, 93]


def test_waiting_large_frame_leaves_a_slot_for_small_saves(tmp_path, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event
    import backend.services.image_store as store

    monkeypatch.setattr(store, "MAX_IMAGE_PIXELS", 10_000)
    first, next_large, small = (png_bytes((w, 90)) for w in (91, 92, 28))
    encoding, release, queued, overlapped = Event(), Event(), Event(), Event()
    original_save, original_open = Image.Image.save, Image.open

    def opened(*args, **kwargs):
        im = original_open(*args, **kwargs)
        if im.width == 92:
            queued.set()
        return im

    def encode(image, *args, **kwargs):
        if image.width == 91:
            encoding.set()
            assert release.wait(8)
        if image.width == 92 and not release.is_set():
            overlapped.set()
        return original_save(image, *args, **kwargs)

    monkeypatch.setattr(Image, "open", opened)
    monkeypatch.setattr(Image.Image, "save", encode)
    with ThreadPoolExecutor(max_workers=3) as pool:
        active = pool.submit(store.prepare_image, tmp_path, first, "first.png")
        try:
            assert encoding.wait(5)
            pending = pool.submit(store.prepare_image, tmp_path, next_large, "next.png")
            assert queued.wait(5)
            quick = pool.submit(store.prepare_image, tmp_path, small, "small.png")
            assert quick.result(timeout=2).width == 28
            assert not pending.done()
        finally:
            release.set()
        assert (active.result().width, pending.result().width) == (91, 92)
    assert not overlapped.is_set()


def test_large_palette_image_keeps_transparency_and_matches_normal_renditions(tmp_path, monkeypatch):
    import backend.services.image_store as store

    source = Image.new("P", (720, 480), 0)
    source.putpalette([255, 25, 15, 30, 45, 55])
    source.paste(1, (360, 0, 720, 480))
    stream = BytesIO()
    source.save(stream, "PNG", transparency=0)
    data = stream.getvalue()

    expected = store.prepare_image(tmp_path, data, "palette.png")
    monkeypatch.setattr(store, "MAX_IMAGE_PIXELS", 400_000)
    actual = store.prepare_image(tmp_path, data, "palette.png")
    assert actual == expected
    for frame in (actual.thumb, actual.preview):
        with Image.open(BytesIO(frame)) as image:
            assert image.getchannel("A").getextrema() == (0, 255)
