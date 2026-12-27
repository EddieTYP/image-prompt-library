"""Exact local resizing and source-preserving foreground matte application."""
import re
from statistics import median_low
from array import array
from io import BytesIO

from PIL import Image, ImageChops, ImageDraw, ImageFilter

from backend.services.image_edit import open_edit_image


def validate_resize(width, height):
    if (type(width) is not int or type(height) is not int
            or not 1 <= width <= 8192 or not 1 <= height <= 8192
            or width * height > 16_000_000):
        raise ValueError("Resize requires integer dimensions up to 16 megapixels and 8192 pixels per side")


def resize(data, width, height):
    validate_resize(width, height)
    # An opaque photo needs no full-resolution premultiplied alpha buffer.
    image = open_edit_image(data, keep_opaque_rgb=True)
    if image.size != (width, height):
        image = image.resize((width, height), Image.Resampling.LANCZOS)
    if image.mode == "RGB":
        image.putalpha(255)
    out = BytesIO()
    image.save(out, format="PNG")
    return out.getvalue()


def refine_cutout(current_data, source_data, strokes):
    """Apply the most recent brush at each pixel. Never invent missing alpha."""
    current = open_edit_image(current_data)
    original = current if source_data is current_data else open_edit_image(source_data)
    if current.size != original.size:
        raise ValueError("Cutout size differs from the original snapshot")
    # Batch brush marks. Each outline clips the result so far, while a
    # subsequent Restore can still reach the unmodified reference.
    start = 0
    for i, stroke in enumerate(strokes):
        if stroke["action"] != "keep":
            continue
        if original is current:
            original = current.copy()
        if start < i:
            _apply_brushes(current, original, strokes[start:i])
        _clip_outline(current, stroke["points"])
        start = i + 1
    if start < len(strokes):
        _apply_brushes(current, original, strokes[start:])
    out = BytesIO()
    current.save(out, format="PNG")
    return out.getvalue()


def _clip_outline(current, points):
    # Two samples per axis smooth sloped edges without changing the
    # subject's colors or filling transparent holes in the original.
    w, h = current.size
    mask = Image.new("L", (2 * w, 2 * h))
    vertices = [(round(x * (2 * w - 1)), round(y * (2 * h - 1))) for x, y in points]
    ImageDraw.Draw(mask).polygon(vertices, fill=255)
    coverage = mask.resize(current.size, Image.Resampling.BOX)
    current.putalpha(ImageChops.multiply(current.getchannel("A"), coverage))


def _apply_brushes(current, original, strokes):
    actions = Image.new("L", current.size)
    draw = ImageDraw.Draw(actions)
    for stroke in strokes:
        value = 255 if stroke["action"] == "restore" else 128
        radius = max(1, round(stroke["radius"] * min(current.size))) if stroke["radius"] else 0
        points = [(round(x * (current.width - 1)), round(y * (current.height - 1))) for x, y in stroke["points"]]
        if len(points) > 1:
            draw.line(points, fill=value, width=2 * radius + 1, joint="curve")
        if radius == 0:
            draw.point(points, fill=value)
            continue
        for x, y in (points[0], points[-1]):
            draw.ellipse((x-radius, y-radius, x+radius, y+radius), fill=value)
    # Hiding affects alpha only. Restoring replaces all four channels from
    # the pre-cutout file, including soft or already transparent pixels.
    alpha = current.getchannel("A")
    alpha.paste(0, mask=actions.point(lambda v: 255 if v == 128 else 0))
    current.putalpha(alpha)
    if original is not current:
        current.paste(original, mask=actions.point(lambda v: 255 if v == 255 else 0))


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


# A narrow band between solid foreground and a crossing strip open to
# background at both ends. Search pixels in one scanline at a time in C.
_BETWEEN_EDGES = re.compile(rb"\xff\xff([\x11-\x7f]{4,64})(?=\xff\xff)")
_OPEN_STRIP = re.compile(rb"\x00\x00([\x11-\xee]{4,128})(?=\x00\x00)")


def _clear_flat_gaps(original, matte):
    """Correct only low-confidence grayscale coverage over verified flat gaps."""
    if min(matte.size) < 8 or original.getchannel("A").getextrema() != (255, 255):
        return
    colors, output = original.load(), matte.load()
    rows = matte.tobytes()
    columns = matte.transpose(Image.Transpose.TRANSPOSE).tobytes()
    for horizontal in (True, False):
        width, height = matte.size if horizontal else matte.size[::-1]
        across, along = (rows, columns) if horizontal else (columns, rows)

        def pixel(x, y):
            return (x, y) if horizontal else (y, x)

        # Mark spans supported by two contrasting foreground edges. Never
        # infer the colour of a strand from alpha alone.
        candidates = None
        for y in range(height):
            start = y * width
            for match in _BETWEEN_EDGES.finditer(across, start, start + width):
                left, right = match.span(1)
                color = colors[pixel(left - start, y)]
                edges = (colors[pixel(x - start, y)] for x in (left - 1, right))
                if any(max(abs(a - b) for a, b in zip(edge, color)) < 32 for edge in edges):
                    continue
                if any(colors[pixel(x - start, y)] != color for x in range(left + 1, right)):
                    continue
                if candidates is None:
                    candidates = bytearray(len(across))
                candidates[left:right] = b"\x01" * (right - left)
        if candidates is None:
            continue
        # Trace inward from both ends, stopping even at a one-level colour
        # change. A pale strand can have exactly the same coverage as the gap.
        for x in range(width):
            start = x * height
            for match in _OPEN_STRIP.finditer(along, start, start + height):
                top, bottom = (i - start for i in match.span(1))
                bg = colors[pixel(x, top - 1)]
                if any(colors[pixel(x, y)] != bg for y in (top - 2, bottom, bottom + 1)):
                    continue
                for scan in (range(top, bottom), range(bottom - 1, top - 1, -1)):
                    for y in scan:
                        point = pixel(x, y)
                        if colors[point] != bg:
                            break
                        if candidates[y * width + x]:
                            output[point] = 0


def apply_matte(original_bytes, model_matte_bytes):
    original = open_edit_image(original_bytes)
    model = open_edit_image(model_matte_bytes)
    if abs((model.width * original.height) / (model.height * original.width) - 1) > .02:
        raise ValueError("Background removal received an incompatible matte aspect ratio")
    red, green, blue, alpha = model.split()
    provider_alpha = alpha.getextrema() != (255, 255)
    if provider_alpha:
        # A meaningful provider alpha channel is authoritative, regardless of RGB.
        matte = alpha
    else:
        chroma = ImageChops.subtract(ImageChops.lighter(ImageChops.lighter(red, green), blue),
                                     ImageChops.darker(ImageChops.darker(red, green), blue))
        histogram = chroma.histogram()
        # At least 99% within 8 levels of gray; sparse tint may reach 32, never full color.
        if sum(histogram[9:]) > model.width * model.height * .01 or sum(histogram[33:]):
            raise ValueError("Background removal requires a grayscale foreground matte or meaningful alpha")
        matte = model.convert("L")
    return composite_matte(original, matte, check_gaps=not provider_alpha)


def composite_matte(original, matte, *, check_gaps=False):
    """Validate an L mask and apply it without replacing the subject's pixels."""
    pixels = matte.width * matte.height
    histogram = matte.histogram()
    # Reject flat masks, photos and smooth gradients rather than corrupting source alpha.
    if (sum(histogram[:17]) < max(1, pixels * .001)
            or sum(histogram[239:]) < max(1, pixels * .001)
            or sum(histogram[17:239]) > pixels * .35):
        raise ValueError("Background removal did not return a foreground/background matte")
    if min(matte.size) >= 16:
        w, h = matte.size
        horizontal = ImageChops.difference(matte.crop((0, 0, w - 1, h)), matte.crop((1, 0, w, h)))
        vertical = ImageChops.difference(matte.crop((0, 0, w, h - 1)), matte.crop((0, 1, w, h)))
        transitions = sum(horizontal.histogram()[128:]) + sum(vertical.histogram()[128:])
        if transitions > pixels * .5:
            raise ValueError("Background removal returned a noisy foreground matte")
    if matte.size != original.size:
        check_gaps = False
        matte = matte.resize(original.size, Image.Resampling.LANCZOS)
    matte = matte.point(lambda value: 0 if value <= 16 else 255 if value >= 239 else value)
    if check_gaps and sum(histogram[17:128]):
        _clear_flat_gaps(original, matte)
    _decontaminate_edges(original, matte)
    original.putalpha(ImageChops.multiply(original.getchannel("A"), matte))
    out = BytesIO()
    original.save(out, format="PNG")
    return out.getvalue()


def _color_distance(original, background):
    difference = Image.new("L", original.size)
    for channel, value in zip("RGB", background):
        distance = original.getchannel(channel).point([abs(i - value) for i in range(256)])
        difference = ImageChops.lighter(difference, distance)
    return difference


def remove_solid_background(data):
    """Explicit color removal for artwork, including counters inside letters."""
    image = open_edit_image(data)
    w, h = image.size
    pixels = image.load()
    border = [pixels[x, y] for x in range(w) for y in (0, h-1) if pixels[x, y][3] == 255]
    border += [pixels[x, y] for y in range(h) for x in (0, w-1) if pixels[x, y][3] == 255]
    message = "No solid background found. Choose a different cutout tool."
    if min(w, h) < 3 or len(border) < .9 * (2*w + 2*h):
        raise ValueError(message)
    bg = tuple(median_low(p[c] for p in border) for c in range(3))
    if sum(max(abs(p[c]-bg[c]) for c in range(3)) <= 6 for p in border) < .9 * len(border):
        raise ValueError(message)
    distance = _color_distance(image, bg)
    alpha = image.getchannel("A")
    hist = distance.histogram(mask=alpha)
    if sum(hist[:5]) < .05 * w*h or sum(hist[24:]) < max(4, w*h*.001):
        raise ValueError(message)
    clear = distance.point(lambda v: 255 if v <= 4 else 0)
    # Only unmix a single pixel of antialiasing next to the background. Do
    # not erode interior colors or reinterpret an existing soft alpha.
    alpha.paste(0, mask=clear)
    edge = ImageChops.subtract(clear.filter(ImageFilter.MaxFilter(3)), clear)
    image.putalpha(alpha)
    if edge.histogram()[255] <= 500_000:
        colors = image.load()
        for match in re.finditer(rb"\xff+", edge.tobytes()):
            for index in range(*match.span()):
                y, x = divmod(index, w)
                rgb = colors[x, y]
                delta = distance.getpixel((x, y))
                if rgb[3] != 255 or delta >= 240:
                    continue
                peak = max(distance.getpixel((i, j))
                           for i in range(max(0, x-1), min(w, x+2))
                           for j in range(max(0, y-1), min(h, y+2)))
                if peak >= 32 and delta < .97 * peak:
                    coverage = delta / peak
                    recovered = tuple(round(b + (v-b)/coverage) for v, b in zip(rgb, bg))
                    if all(-2 <= v <= 257 for v in recovered):
                        colors[x, y] = (*recovered, round(255*coverage))
    out = BytesIO()
    image.save(out, format="PNG")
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
    background = original.getpixel((0, 0))[:3]
    # Most photographs can be declined with only perimeter samples, before
    # allocating any extra full-frame channels.
    borders = ((0, 0, width, 1), (0, height-1, width, height), (0, 0, 1, height), (width-1, 0, width, height))
    for box in borders:
        ranges = original.crop(box).getextrema()
        if ranges[3] != (255, 255) or any(low < value-2 or high > value+2
                                         for (low, high), value in zip(ranges, background)):
            return None
    alpha = original.getchannel("A")
    difference = _color_distance(original, background)
    if sum(difference.histogram(mask=alpha)[24:]) < max(4, width * height * .001):
        return None
    candidates = bytearray(difference.point(lambda value: 255 if value <= 2 else 0).tobytes())
    # Work on whole spans. A zero is either a barrier or an already visited
    # pixel. The original difference map is retained to distinguish the two.
    pending = array("I", [0])
    spans = re.compile(rb"\xff+")
    removed = 0
    while pending:
        pos = pending.pop()
        if not candidates[pos]:
            continue
        row = pos - pos % width
        left = max(row, candidates.rfind(b"\0", row, pos) + 1)
        right = candidates.find(b"\0", pos, row + width)
        if right < 0:
            right = row + width
        candidates[left:right] = bytes(right - left)
        removed += right - left
        for offset in (-width, width):
            if 0 <= left + offset < len(candidates):
                for run in spans.finditer(candidates, left + offset, right + offset):
                    pending.append(run.start())
    # An enclosed patch could be a handle opening or part of the subject.
    # A color test cannot distinguish them; defer this image to segmentation.
    if removed < width * height * .1 or 255 in candidates:
        return None
    keep = difference.point(lambda value: 0 if value <= 2 else 255)
    original.putalpha(ImageChops.multiply(alpha, keep))
    out = BytesIO()
    original.save(out, format="PNG")
    return out.getvalue()
