"""Exact local resizing and source-preserving foreground matte application."""
from io import BytesIO

from PIL import Image, ImageChops, ImageFilter

from backend.services.image_edit import open_edit_image


def validate_resize(width, height):
    if (type(width) is not int or type(height) is not int
            or not 1 <= width <= 8192 or not 1 <= height <= 8192
            or width * height > 16_000_000):
        raise ValueError("Resize requires integer dimensions up to 16 megapixels and 8192 pixels per side")


def resize(data, width, height):
    validate_resize(width, height)
    image = open_edit_image(data).resize((width, height), Image.Resampling.LANCZOS)
    out = BytesIO()
    image.save(out, format="PNG")
    return out.getvalue()


def _decontaminate_edges(original, matte):
    """Estimate local foreground/background colours; never erode the alpha matte."""
    if original.getchannel("A").getextrema() != (255, 255) or not sum(matte.histogram()[17:239]):
        return
    rgb = original.convert("RGB")
    scale = min(1, 768 / max(rgb.size))
    size = tuple(max(1, round(n * scale)) for n in rgb.size)
    coverage = matte.resize(size, Image.Resampling.BOX)
    # Average only known samples. Filtering premultiplied colour together with
    # weight avoids treating missing samples as black (particularly on thin hair).
    def priors(known):
        weighted = rgb.copy()
        weighted.putalpha(known)
        premult = weighted.convert("RGBa").resize(size, Image.Resampling.BOX)
        # BoxBlur supports RGBA; retain premultiplied values until after blurring.
        weighted = Image.merge("RGBA", premult.split())
        maps = []
        for radius in sorted({max(2, min(r, max(size) // 12)) for r in (4, 16, 48)}):
            blurred = weighted.filter(ImageFilter.BoxBlur(radius))
            normal = Image.merge("RGBa", blurred.split()).convert("RGBA")
            maps.append(normal.load())
        return maps
    fg_maps = priors(matte.point(lambda v: 255 if v == 255 else 0))
    bg_maps = priors(matte.point(lambda v: 255 if v == 0 else 0))
    sample = rgb.resize(size, Image.Resampling.BOX).load()
    delta = Image.new("RGB", size, (128, 128, 128))
    # Store evidence only for cells where a correction is supported. A zero
    # tolerance prevents neighbouring corrections bleeding into rejected cells.
    if size != rgb.size:
        edge_fg, edge_bg = Image.new("RGB", size), Image.new("RGB", size)
        tolerance = Image.new("L", size)
    changes, cov = delta.load(), coverage.load()
    for y in range(size[1]):
        for x in range(size[0]):
            alpha = cov[x, y] / 255
            if not 0 < alpha < 1:
                continue
            fg = next((v for m in fg_maps if (v := m[x, y])[3] >= 16), None)
            bg = next((v for m in bg_maps if (v := m[x, y])[3] >= 16), None)
            if fg is None or bg is None:
                continue
            color = sample[x, y]
            axis = [fg[i]-bg[i] for i in range(3)]
            power = sum(v*v for v in axis)
            if power < 3*32**2:
                continue
            # At the matte's actual coverage, the neighbouring colours must
            # explain the observed RGB. A lighter strand can lie on the same
            # colour line as a dark strand without being spill from its background.
            t = sum((color[i]-bg[i])*axis[i] for i in range(3)) / power
            if not .03 < t < .97 or abs(t-alpha) > .30*alpha:
                continue
            residual = max(abs(color[i]-bg[i]-t*axis[i]) for i in range(3))
            if residual > 18:
                continue
            confidence = min(1, t/.20) * (1-residual/24)
            changes[x, y] = tuple(128 + round(max(-64, min(64, (color[i]-bg[i])*(1-alpha)/alpha*confidence)))
                                  for i in range(3))
            if size != rgb.size:
                edge_fg.putpixel((x, y), fg[:3])
                edge_bg.putpixel((x, y), bg[:3])
                tolerance.putpixel((x, y), round(.30 * max(abs(v) for v in axis)))
    delta = delta.resize(original.size, Image.Resampling.BILINEAR)
    adjusted = ImageChops.add(rgb, delta, offset=-128)
    soft = matte.point(lambda v: 255 if 16 < v < 239 else 0)
    if size != rgb.size:
        # Recheck each output pixel using its own colour and matte coverage,
        # not the averaged sample. Interpolate corrections, never eligibility.
        nearest = Image.Resampling.NEAREST
        predicted = Image.composite(edge_fg.resize(rgb.size, nearest),
                                    edge_bg.resize(rgb.size, nearest), matte)
        r, g, b = ImageChops.difference(rgb, predicted).split()
        error = ImageChops.lighter(r, ImageChops.lighter(g, b))
        allowed = ImageChops.multiply(tolerance.resize(rgb.size, nearest), matte)
        eligible = ImageChops.subtract(allowed, error).point(lambda v: 255 if v else 0)
        soft = ImageChops.multiply(soft, eligible)
    original.paste(adjusted, mask=soft)


def apply_matte(original_bytes, model_matte_bytes):
    original = open_edit_image(original_bytes)
    model = open_edit_image(model_matte_bytes)
    if abs((model.width * original.height) / (model.height * original.width) - 1) > .02:
        raise ValueError("Background removal received an incompatible matte aspect ratio")
    red, green, blue, alpha = model.split()
    pixels = model.width * model.height
    if alpha.getextrema() != (255, 255):
        # A meaningful provider alpha channel is authoritative, regardless of RGB.
        matte = alpha
    else:
        chroma = ImageChops.subtract(ImageChops.lighter(ImageChops.lighter(red, green), blue),
                                     ImageChops.darker(ImageChops.darker(red, green), blue))
        histogram = chroma.histogram()
        # At least 99% within 8 levels of gray; sparse tint may reach 32, never full color.
        if sum(histogram[9:]) > pixels * .01 or sum(histogram[33:]):
            raise ValueError("Background removal requires a grayscale foreground matte or meaningful alpha")
        matte = model.convert("L")
    histogram = matte.histogram()
    # Reject flat masks, photos and smooth gradients rather than corrupting source alpha.
    if (sum(histogram[:17]) < max(1, pixels * .001)
            or sum(histogram[239:]) < max(1, pixels * .001)
            or sum(histogram[17:239]) > pixels * .35):
        raise ValueError("Background removal did not return a foreground/background matte")
    if min(model.size) >= 16:
        horizontal = ImageChops.difference(matte.crop((0, 0, model.width - 1, model.height)),
                                          matte.crop((1, 0, model.width, model.height)))
        vertical = ImageChops.difference(matte.crop((0, 0, model.width, model.height - 1)),
                                        matte.crop((0, 1, model.width, model.height)))
        transitions = sum(horizontal.histogram()[128:]) + sum(vertical.histogram()[128:])
        if transitions > pixels * .5:
            raise ValueError("Background removal returned a noisy foreground matte")
    if matte.size != original.size:
        matte = matte.resize(original.size, Image.Resampling.LANCZOS)
    matte = matte.point(lambda value: 0 if value <= 16 else 255 if value >= 239 else value)
    _decontaminate_edges(original, matte)
    original.putalpha(ImageChops.multiply(original.getchannel("A"), matte))
    out = BytesIO()
    original.save(out, format="PNG")
    return out.getvalue()


def try_flat_cutout(data):
    """Remove only border-connected flat color; decline any uncertain perimeter.

    Every border pixel must be opaque and within 2 RGB levels of the corner.
    At least 0.1% (and four pixels) must be visible interior content differing
    by 24 levels; at least 10% must be connected background. No color guessing
    or edge feathering: retained pixels keep their original RGB and alpha.
    """
    original = open_edit_image(data)
    width, height = original.size
    if min(original.size) < 3:
        return None
    red, green, blue, alpha = original.split()
    background = original.getpixel((0, 0))[:3]
    difference = Image.new("L", original.size)
    for channel, value in zip((red, green, blue), background):
        difference = ImageChops.lighter(difference, ImageChops.difference(channel, Image.new("L", original.size, value)))
    borders = ((0, 0, width, 1), (0, height-1, width, height), (0, 0, 1, height), (width-1, 0, width, height))
    if any(difference.crop(box).getextrema()[1] > 2 or alpha.crop(box).getextrema() != (255, 255) for box in borders):
        return None
    distinct = ImageChops.multiply(difference.point(lambda value: 255 if value >= 24 else 0), alpha.point(lambda value: 255 if value else 0))
    if distinct.histogram()[255] < max(4, width * height * .001):
        return None
    candidates = bytearray(difference.point(lambda value: 255 if value <= 2 else 0).tobytes())
    # Scanline flood fill bounds memory by spans rather than storing every pixel as a tuple.
    pending = [(0, 0)]
    removed = 0
    while pending:
        x, y = pending.pop()
        start = y * width
        if candidates[start+x] != 255:
            continue
        left, right = x, x
        while left > 0 and candidates[start+left-1] == 255:
            left -= 1
        while right+1 < width and candidates[start+right+1] == 255:
            right += 1
        candidates[start+left:start+right+1] = b"\x80" * (right-left+1)
        removed += right-left+1
        for neighbor in (y-1, y+1):
            if not 0 <= neighbor < height:
                continue
            position = left
            while position <= right:
                if candidates[neighbor*width+position] == 255:
                    pending.append((position, neighbor))
                    while position <= right and candidates[neighbor*width+position] == 255:
                        position += 1
                position += 1
    # An enclosed patch could be a handle opening or part of the subject.
    # A color test cannot distinguish them; defer this image to segmentation.
    if removed < width * height * .1 or 255 in candidates:
        return None
    keep = Image.frombytes("L", original.size, bytes(candidates)).point(lambda value: 0 if value == 128 else 255)
    original.putalpha(ImageChops.multiply(alpha, keep))
    out = BytesIO()
    original.save(out, format="PNG")
    return out.getvalue()
