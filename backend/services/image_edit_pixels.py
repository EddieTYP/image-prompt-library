"""Oriented editor frames. Keep a lossless working grid separate from provider copies."""
from io import BytesIO
from math import sqrt

from PIL import Image, ImageOps


def open_edit_image(data, *, keep_opaque_rgb=False):
    with Image.open(BytesIO(data)) as source:
        if source.width * source.height > 16_000_000 or max(source.size) > 8192:
            raise ValueError("Image editor supports up to 16 megapixels and 8192 pixels per side")
        # exif_transpose copies even unrotated images. Load first because
        # PNG EXIF may follow the pixels, then create only one working copy.
        source.load()
        oriented = source if source.getexif().get(274, 1) == 1 else ImageOps.exif_transpose(source)
        opaque_rgb = oriented.mode == "RGB" and "transparency" not in oriented.info
        frame = oriented.convert("RGB" if keep_opaque_rgb and opaque_rgb else "RGBA")
    frame.info = {k: v for k, v in frame.info.items() if k == "icc_profile"}
    return frame


def convert_rgb(image, target=None):
    """Treat untagged image data as sRGB. Keep coverage outside color management."""
    profile = image.info.get("icc_profile")
    if not profile and not target:
        return image
    from PIL import ImageCms

    def space(data):
        return ImageCms.ImageCmsProfile(BytesIO(data)) if data else ImageCms.createProfile("sRGB")

    try:
        converted = ImageCms.profileToProfile(image.convert("RGB"), space(profile), space(target), outputMode="RGB")
    except (ImageCms.PyCMSError, OSError, TypeError, ValueError) as exc:
        raise ValueError("Unsupported RGB color profile") from exc
    converted.putalpha(image.getchannel("A"))
    converted.info = {"icc_profile": target} if target else {}
    return converted


def visible_png(image, *, compress_level=6):
    # The original is recoverable only from the verified job snapshot.
    image.paste((0, 0, 0, 0), mask=image.getchannel("A").point([255] + [0] * 255))
    image.info = {k: v for k, v in image.info.items() if k == "icc_profile"}
    out = BytesIO()
    image.save(out, format="PNG", compress_level=compress_level)
    return out.getvalue()


def provider_grid(size):
    """One conservative pixel grid for all aligned frames, including the matte call."""
    from .generation_jobs import MAX_API_UPLOAD_BYTES

    scale = min(1, sqrt(.95 * MAX_API_UPLOAD_BYTES / (4 * size[0] * size[1])))
    return tuple(max(1, int(n * scale)) for n in size)


def provider_png(image, *, grid=None):
    """Never publish hidden colour, EXIF or a working ICC profile."""
    from .generation_jobs import MAX_API_UPLOAD_BYTES

    if grid and image.size != grid:
        image = image.resize(grid, Image.Resampling.LANCZOS)
    frame = convert_rgb(image)
    if frame.getchannel("A").getextrema()[0] == 255:
        # Opaque source copies do not need an alpha channel on the wire.
        out = BytesIO()
        rgb = frame.convert("RGB")
        rgb.info.clear()
        rgb.save(out, format="PNG", compress_level=3 if frame.width * frame.height > 262144 else 6)
        raw = out.getvalue()
        del rgb, out
    else:
        raw = visible_png(frame.copy() if frame is image else frame, compress_level=3)
    if len(raw) <= MAX_API_UPLOAD_BYTES:
        return raw
    if grid:
        raise ValueError("Image editor could not fit the upload limit")
    del raw
    reduced = visible_png(frame.resize(provider_grid(image.size), Image.Resampling.LANCZOS), compress_level=3)
    if len(reduced) > MAX_API_UPLOAD_BYTES:
        raise ValueError("Image editor could not fit the upload limit")
    return reduced


def checked_edit_frame(data, reference):
    """Reject unusable proposals before charging for an object matte."""
    try:
        output = open_edit_image(data)
    except (OSError, SyntaxError, Image.DecompressionBombError) as exc:
        raise ValueError("Image editor received an unreadable result") from exc
    if abs(output.width * reference.height / (output.height * reference.width) - 1) > .02:
        raise ValueError("Image editor received an incompatible image aspect ratio; the previous image is unchanged")
    if not output.getchannel("A").getbbox():
        raise ValueError("Image editor received an empty result")
    return convert_rgb(output, reference.info.get("icc_profile"))
