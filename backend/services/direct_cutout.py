"""Transparent image edits and the optional local source overlay."""
from io import BytesIO
from math import sqrt

from PIL import Image, ImageChops, ImageFilter, ImageStat

from backend.services.generation_jobs import MAX_API_UPLOAD_BYTES
from backend.services.image_edit_pixels import convert_rgb as _convert_rgb, open_edit_image, visible_png as _png


class DirectCutoutError(ValueError):
    """A response arrived but cannot be used as a transparent cutout."""


def _visible(alpha, *, require_clear):
    # Some real foregrounds peak at 254. Do not insist on opaque pixels.
    histogram = alpha.histogram()
    minimum = max(1, min(128, alpha.width * alpha.height // 1000))
    return (not require_clear or histogram[0] >= minimum) and sum(histogram[17:]) >= minimum


def direct_input(data: bytes) -> bytes:
    """Send one oriented visible frame. Keep EXIF and reversible brush data local."""
    image = open_edit_image(data)
    # A result's coverage is capped by the source. This test is necessary
    # before asking a provider to process a potentially empty edit.
    if not _visible(image.getchannel("A"), require_clear=False):
        raise ValueError("Direct input has no visible subject")
    try:
        image = _convert_rgb(image)
    except ValueError as exc:
        raise ValueError("Direct input has an unsupported color profile") from exc
    raw = _png(image, compress_level=3)
    if len(raw) <= MAX_API_UPLOAD_BYTES:
        return raw

    # A small, noisy JPEG can expand beyond the app's upload limit when
    # stripped and re-encoded. Bound only the outgoing copy, before base64.
    del raw
    scale = sqrt(.95 * MAX_API_UPLOAD_BYTES / (4 * image.width * image.height))
    size = tuple(max(1, int(v * scale)) for v in image.size)
    smaller = image.resize(size, Image.Resampling.LANCZOS)
    raw = _png(smaller, compress_level=3)
    if len(raw) > MAX_API_UPLOAD_BYTES or not _visible(smaller.getchannel("A"), require_clear=False):
        raise ValueError("Direct input could not fit the upload limit")
    return raw


def _check_coverage(alpha):
    if not _visible(alpha, require_clear=True):
        raise DirectCutoutError("Direct did not return a usable transparent background")


def prepare_direct(original_bytes: bytes, generated_bytes: bytes) -> tuple[bytes, str]:
    """Keep the edited colors. Match the snapshot grid for subsequent brushes."""
    original = open_edit_image(original_bytes)
    try:
        with Image.open(BytesIO(generated_bytes)) as decoded:
            if decoded.format != "PNG" or decoded.is_animated:
                raise DirectCutoutError("Direct requires a single transparent PNG")
        # Use the original's color space for this and subsequent brush edits.
        edited = _convert_rgb(open_edit_image(generated_bytes), original.info.get("icc_profile"))
    except DirectCutoutError:
        raise
    except (OSError, ValueError, SyntaxError, Image.DecompressionBombError) as exc:
        raise DirectCutoutError("Direct did not return a readable transparent PNG") from exc
    native_size = f"{edited.width}x{edited.height}"
    if abs(edited.width * original.height / (edited.height * original.width) - 1) > .01:
        raise DirectCutoutError("Direct returned a different aspect ratio")
    _check_coverage(edited.getchannel("A"))
    if edited.size != original.size:
        edited = edited.resize(original.size, Image.Resampling.LANCZOS)
    # The provider returned final coverage, not a second mask. Don't multiply
    # partial opacity a second time or reveal transparent areas of the source.
    alpha = ImageChops.darker(edited.getchannel("A"), original.getchannel("A"))
    _check_coverage(alpha)
    edited.putalpha(alpha)
    return _png(edited), native_size


def overlay_original(current_data: bytes, original_data: bytes) -> bytes:
    """Reinstate opaque interior colors, retaining the Direct edges and alpha."""
    current = open_edit_image(current_data)
    original = open_edit_image(original_data)
    if current.size != original.size:
        raise ValueError("Direct overlay size differs from the original snapshot")
    if current.info.get("icc_profile") != original.info.get("icc_profile"):
        current = _convert_rgb(current, original.info.get("icc_profile"))
    alpha = current.getchannel("A")
    radius = max(1, round(min(current.size) * .009))
    # The rolling box filter keeps work linear in image size even at 16 MP.
    solid = alpha.point(lambda v: 255 if v >= 239 else 0)
    solid = ImageChops.multiply(solid, original.getchannel("A").point([0] * 255 + [255]))
    core = solid.filter(ImageFilter.BoxBlur(radius)).point(lambda v: 255 if v == 255 else 0)
    if not core.getbbox():
        raise ValueError("Direct overlay found no solid interior")
    # Reject gross changes of position/content. This is not an alignment
    # guarantee: the user can compare the separate result before saving.
    scale = min(1, 512 / max(current.size))
    size = tuple(max(1, round(v * scale)) for v in current.size)

    def sample(image):
        return image.resize(size, Image.Resampling.BOX).convert("RGB")

    mask = core.resize(size, Image.Resampling.NEAREST)
    diff = ImageChops.difference(sample(current), sample(original))
    if not mask.getbbox() or sum(ImageStat.Stat(diff, mask).mean) / 3 > 40:
        raise ValueError("Direct overlay cannot align the main subject")
    blend = ImageChops.multiply(solid, core.filter(ImageFilter.GaussianBlur(radius / 3)))
    current.paste(original, mask=blend)
    current.putalpha(alpha)
    return _png(current)
