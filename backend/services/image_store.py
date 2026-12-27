from __future__ import annotations
import hashlib
import os
import tempfile
from collections import OrderedDict
from contextlib import contextmanager, suppress
from dataclasses import dataclass
from datetime import datetime, timezone
from io import BytesIO
from pathlib import Path
from threading import BoundedSemaphore, Lock, local
from PIL import Image

from backend.config import resolve_library_storage_path

MAX_IMAGE_PIXELS = 16_000_000

_media_locks = local()


@contextmanager
def media_write_lock(library_path: Path | str, *, wait_seconds: float = 10):
    # Import lazily because archive validation also uses the image services.
    from .library_archives import LibraryOperationLock

    library = Path(library_path).resolve()
    held = getattr(_media_locks, "held", None)
    if held is None:
        held = _media_locks.held = set()
    if library in held:
        yield
        return

    lock_path = library.parent / f".{library.name}.media-write.lock"
    with LibraryOperationLock(
        library,
        _lock_path=lock_path,
        _busy_message="Library media is busy. Retry shortly.",
        _wait_seconds=wait_seconds,
    ):
        held.add(library)
        try:
            yield
        finally:
            held.remove(library)


@dataclass
class StoredImage:
    original_path: str
    thumb_path: str
    preview_path: str
    width: int
    height: int
    file_sha256: str

def _rel(kind: str, sha: str, ext: str) -> Path:
    now = datetime.now(timezone.utc)
    return Path(kind) / f"{now.year:04d}" / f"{now.month:02d}" / f"{sha}{ext}"

def _atomic_write_bytes(path: Path, data: bytes) -> None:
    fd, temporary_name = tempfile.mkstemp(
        prefix=f".{path.name}.",
        suffix=".tmp",
        dir=str(path.parent),
    )
    temporary = Path(temporary_name)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        with suppress(OSError):
            directory_fd = os.open(path.parent, os.O_RDONLY)
            try:
                os.fsync(directory_fd)
            finally:
                os.close(directory_fd)
    finally:
        temporary.unlink(missing_ok=True)

def _file_sha256(path: Path) -> str | None:
    try:
        with path.open("rb") as stream:
            digest = hashlib.sha256()
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                digest.update(chunk)
            return digest.hexdigest()
    except FileNotFoundError:
        return None

def _store_derivative(path: Path, data: bytes) -> None:
    # A browser may have the matching preview open. Replacing identical
    # bytes can fail on Windows and would add a write and fsync everywhere.
    try:
        with path.open("rb") as current:
            if current.read(len(data) + 1) == data:
                return
    except FileNotFoundError:
        pass
    _atomic_write_bytes(path, data)


@dataclass(frozen=True)
class PreparedImage:
    data: bytes
    suffix: str
    file_sha256: str
    width: int
    height: int
    thumb: bytes
    preview: bytes


# A duplicate needs the exact WebPs from this encoder. Keep only bounded
# fingerprints, never image bytes, paths, or credentials. A miss (including
# after a restart) simply regenerates both renditions.
_RenditionStamp = tuple[int, bytes]
_recent: OrderedDict[str, tuple[_RenditionStamp, _RenditionStamp]] = OrderedDict()
_recent_lock = Lock()
# Pre-rendering no longer holds the library write lock. Bound simultaneous
# full-resolution buffers across requests, releasing before disk commit.
_render_slots = BoundedSemaphore(2)
_large_frame = Lock()


def queue_preview(path: Path) -> bytes | None:
    """Return a display-only rendition, never waiting for a save or writing a sidecar."""
    if not _render_slots.acquire(blocking=False):
        return None
    try:
        # Close the file before decoding so a concurrent discard can finish on Windows.
        with path.open("rb") as stream:
            size = os.fstat(stream.fileno()).st_size
            if not 64 * 1024 <= size <= 8 * 1024 * 1024:
                return None
            data = stream.read(size + 1)
        if len(data) != size or path.stem != "result-" + hashlib.sha256(data).hexdigest()[:12]:
            return None
        with Image.open(BytesIO(data), formats=("PNG",)) as image:
            # Only ordinary single-frame 8-bit RGB(A) outputs. Leave large frames,
            # animation, color profiles and orientation to the original file path.
            # Pillow also exposes 16-bit truecolor PNGs as RGB, so check the IHDR bit depth.
            passthrough = {"transparency", "icc_profile", "exif", "gamma", "chromaticity"}
            if (image.width * image.height > 4_000_000 or image.is_animated
                    or image.mode not in {"RGB", "RGBA"} or data[24] != 8
                    or not passthrough.isdisjoint(image.info)):
                return None
            image.load()
            # EXIF and other ancillary chunks may also follow the pixel data.
            if not passthrough.isdisjoint(image.info):
                return None
            image.thumbnail((960, 1440))
            out = BytesIO()
            image.save(out, format="WEBP", quality=92, method=0)
            preview = out.getvalue()
            return preview if len(preview) < size * 0.8 else None
    except (OSError, ValueError, SyntaxError, KeyError, EOFError, Image.DecompressionBombError):
        return None
    finally:
        _render_slots.release()


def _stamp(data: bytes) -> _RenditionStamp:
    return len(data), hashlib.sha256(data).digest()


def _verified_rendition(library: Path, kind: str, sha: str, expected: _RenditionStamp) -> bytes | None:
    path = resolve_library_storage_path(library, _rel(kind, sha, ".webp"))
    try:
        with path.open("rb") as stream:
            data = stream.read(expected[0] + 1)
    except OSError:
        return None
    return data if _stamp(data) == expected else None


def prepare_image(library_path: Path | str, data: bytes, filename: str) -> PreparedImage:
    """Decode and render from immutable bytes before taking the library writer lock."""
    sha = hashlib.sha256(data).hexdigest()
    suffix = Path(filename).suffix.lower()
    if suffix not in {".png", ".jpg", ".jpeg", ".webp", ".gif"}:
        suffix = ".png"
    with _render_slots, Image.open(BytesIO(data)) as im:
        width, height = im.size
        if width * height > MAX_IMAGE_PIXELS:
            raise ValueError(f"image too large: {width}x{height}")
        with _recent_lock:
            stamps = _recent.get(sha)
        if stamps:
            thumb_data = _verified_rendition(Path(library_path), "thumbs", sha, stamps[0])
            if thumb_data is not None:
                preview_data = _verified_rendition(Path(library_path), "previews", sha, stamps[1])
                if preview_data is not None:
                    return PreparedImage(data, suffix, sha, width, height, thumb_data, preview_data)
        if width * height <= MAX_IMAGE_PIXELS // 2:
            return _render_image(im, data, suffix, sha)

    # Drop the probe (including WebP's decoder) before queuing. Only the
    # immutable bytes wait here, leaving the other slot for smaller saves.
    del im
    with _large_frame, _render_slots, Image.open(BytesIO(data)) as im:
        return _render_image(im, data, suffix, sha)


def _render_image(im: Image.Image, data: bytes, suffix: str, sha: str) -> PreparedImage:
    width, height = im.size
    # Keep the cutout visible on the gallery's own background. Dropping
    # alpha here would also expose RGB from transparent working pixels.
    has_alpha = "A" in im.getbands() or "transparency" in im.info
    mode = "RGBA" if has_alpha else "RGB"
    im.load()
    image = im if im.mode == mode else im.convert(mode)
    profile = image.info.get("icc_profile") if im.mode in ("RGBA", "RGB") else None
    if image is not im:
        im.close()
    # Both sizes start from the full frame. Reuse it for the second size.
    thumb = image.copy()
    thumb.thumbnail((420, 420))
    thumb_bytes = BytesIO()
    thumb.save(thumb_bytes, "WEBP", quality=82, icc_profile=profile or b"")
    image.thumbnail((1400, 1400))
    preview_bytes = BytesIO()
    image.save(preview_bytes, "WEBP", quality=88, icc_profile=profile or b"")
    return PreparedImage(data, suffix, sha, width, height, thumb_bytes.getvalue(), preview_bytes.getvalue())


def store_prepared_image(library_path: Path | str, prepared: PreparedImage) -> StoredImage:
    library = Path(library_path)
    sha = prepared.file_sha256
    original_rel = _rel("originals", sha, prepared.suffix)
    thumb_rel = _rel("thumbs", sha, ".webp")
    preview_rel = _rel("previews", sha, ".webp")
    original_path = resolve_library_storage_path(library, original_rel)
    thumb_path = resolve_library_storage_path(library, thumb_rel)
    preview_path = resolve_library_storage_path(library, preview_rel)
    with media_write_lock(library):
        original_path.parent.mkdir(parents=True, exist_ok=True)
        thumb_path.parent.mkdir(parents=True, exist_ok=True)
        preview_path.parent.mkdir(parents=True, exist_ok=True)
        if _file_sha256(original_path) != sha:
            _atomic_write_bytes(original_path, prepared.data)
        _store_derivative(thumb_path, prepared.thumb)
        _store_derivative(preview_path, prepared.preview)
    stamps = _stamp(prepared.thumb), _stamp(prepared.preview)
    with _recent_lock:
        _recent[sha] = stamps
        _recent.move_to_end(sha)
        if len(_recent) > 128:
            _recent.popitem(last=False)
    return StoredImage(original_rel.as_posix(), thumb_rel.as_posix(), preview_rel.as_posix(),
                       prepared.width, prepared.height, sha)


def store_image(library_path: Path | str, data: bytes, filename: str = "image.png") -> StoredImage:
    return store_prepared_image(library_path, prepare_image(library_path, data, filename))
