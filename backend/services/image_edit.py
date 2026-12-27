"""Bounded, inward-feathered local edits; pixels outside the selection never change."""
from io import BytesIO
from collections import Counter
import math
import re

from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont, ImageOps, ImageStat
from .image_edit_pixels import checked_edit_frame, convert_rgb, open_edit_image, provider_grid, provider_png
from .image_edit_contour import is_recolor_only, paired_recolor, refine_contour
from .image_edit_instances import contrast_key, instance_recolor, recolor_instance


def validate_edit(parameters, provider):
    if "image_edit" not in parameters:
        return
    if provider not in {"openai_codex_oauth_native", "openai_images_api"}:
        raise ValueError("Image editor requires the native OpenAI provider")
    edit = parameters["image_edit"]
    images = parameters.get("input_images")
    if not isinstance(edit, dict) or edit.get("mode") not in ("whole", "selection", "notes", "erase", "resize", "cutout", "refine", "local_cutout"):
        raise ValueError("Invalid image edit mode")
    if edit["mode"] == "refine":
        if provider != "openai_codex_oauth_native":
            raise ValueError("Cutout refinement is local only")
        if (not isinstance(images, list) or len(images) != 2
                or not all(isinstance(spec, dict) and spec.get("source") == "generated"
                           and isinstance(spec.get("result_path"), str) and spec["result_path"]
                           and "data_url" not in spec and "image_id" not in spec for spec in images)):
            raise ValueError("Refinement requires a cutout and its own original snapshot")
    elif not isinstance(images, list) or len(images) != 1 or not isinstance(images[0], dict):
        raise ValueError("Image editor requires exactly one image")
    if images[0].get("data_url") or not (images[0].get("image_id") or images[0].get("result_path")):
        raise ValueError("Image editor requires a library image or generation result")
    if any(key in images[0] and not isinstance(images[0][key], str) for key in ("image_id", "result_path")):
        raise ValueError("Invalid editor image reference")
    if edit["mode"] == "cutout":
        if "method" in edit and edit != {"mode": "cutout", "method": "direct"}:
            raise ValueError("Unknown cloud cutout method")
        return
    if edit["mode"] == "refine" and "method" in edit:
        if edit != {"mode": "refine", "method": "overlay"}:
            raise ValueError("Unknown cutout refinement")
        return
    if edit["mode"] == "whole":
        if "protect" not in edit:
            return
        if any(parameters.get(key) not in (None, "", "auto") for key in ("requested_aspect_ratio", "aspect_ratio")):
            raise ValueError("Protected areas require the original aspect ratio")
    if edit["mode"] == "local_cutout":
        if provider != "openai_codex_oauth_native":
            raise ValueError("Local cutouts cannot use a paid provider")
        if edit.get("method") in ("solid", "subject") and "strokes" not in edit:
            return
        if edit.get("method") != "manual":
            raise ValueError("Unknown local cutout method")
    if edit["mode"] == "resize":
        from backend.services.image_edit_tools import validate_resize
        validate_resize(edit.get("width"), edit.get("height"))
        return
    is_notes = edit["mode"] == "notes"
    # A radius of zero is a one-pixel local repair. Preserve the AI mask limits.
    min_radius = 0 if edit["mode"] in ("refine", "local_cutout") else .001
    strokes = edit.get("notes" if is_notes else "protect" if edit["mode"] == "whole" else "strokes")
    if not isinstance(strokes, list) or not 1 <= len(strokes) <= (12 if is_notes else 200):
        raise ValueError("Select an area to edit")
    total = 0
    outlines = 0
    for stroke in strokes:
        if not isinstance(stroke, dict):
            raise ValueError("Invalid selection")
        if edit["mode"] in ("refine", "local_cutout") and stroke.get("action") not in ("hide", "restore", "keep"):
            raise ValueError("Unknown cutout brush")
        if edit["mode"] in ("whole", "erase") and "action" in stroke:
            if edit["mode"] != "erase" or stroke["action"] != "subtract" or total == 0:
                raise ValueError("Invalid selection operation")
        radius = stroke.get("radius")
        points = stroke.get("points")
        if is_notes:
            if stroke.get("kind") not in ("pin", "mark"):
                raise ValueError("Invalid note kind")
            if not isinstance(stroke.get("text"), str) or not stroke["text"].strip() or len(stroke["text"]) > 300:
                raise ValueError("Each note requires 1 to 300 characters")
        if is_notes and stroke["kind"] == "pin":
            if radius is not None and (type(radius) not in (int, float) or not math.isfinite(radius)):
                raise ValueError("Invalid pin radius")
        elif type(radius) not in (int, float) or not math.isfinite(radius) or not min_radius <= radius <= .25:
            raise ValueError("Invalid brush size")
        if not isinstance(points, list) or not points:
            raise ValueError("Invalid selection points")
        if is_notes and (len(points) > 1000 or (stroke["kind"] == "pin" and len(points) != 1)):
            raise ValueError("Invalid note points")
        total += len(points)
        if total > 10000:
            raise ValueError("Selection is too complex")
        for point in points:
            if not isinstance(point, list) or len(point) != 2 or any(type(v) not in (int, float) or not math.isfinite(v) or not 0 <= v <= 1 for v in point):
                raise ValueError("Selection is outside the image")
        if edit["mode"] == "whole" and "shape" in stroke:
            if (stroke["shape"] != "box" or len(points) != 2 or points[0][0] == points[1][0]
                    or points[0][1] == points[1][1]):
                raise ValueError("Draw a rectangle to protect")
        if edit["mode"] in ("refine", "local_cutout") and stroke["action"] == "keep":
            # A tap or an unfinished line must never wipe the image.
            area = sum(x * points[i-1][1] - y * points[i-1][0] for i, (x, y) in enumerate(points))
            if len(points) < 3 or abs(area) < 1e-8:
                raise ValueError("Draw around the area to keep")
            outlines += 1
            if outlines > 8:
                raise ValueError("Selection is too complex")


def _brush_mask(base, strokes, *, boxes=False, subtract=False):
    mask = Image.new("L", base.size)
    draw = ImageDraw.Draw(mask)
    for stroke in strokes:
        radius = max(1, round(stroke["radius"] * min(base.size)))
        points = [(round(x * (base.width - 1)), round(y * (base.height - 1))) for x, y in stroke["points"]]
        if boxes and stroke.get("shape") == "box":
            (x0, y0), (x1, y1) = points
            draw.rectangle((min(x0, x1), min(y0, y1), max(x0, x1), max(y0, y1)), fill=255)
            continue
        colour = 0 if subtract and stroke.get("action") == "subtract" else 255
        if len(points) > 1:
            draw.line(points, fill=colour, width=2 * radius + 1)
        for x, y in points:
            draw.ellipse((x-radius, y-radius, x+radius, y+radius), fill=colour)
    return mask


def prepare_whole(data, edit):
    base = open_edit_image(data)
    context = None
    if "protect" in edit:
        mask = _brush_mask(base, edit["protect"], boxes=True)
        if mask.getextrema() == (255, 255):
            raise ValueError("Whole image is protected. Leave some of the image editable.")
        context = (base, mask)
    return provider_png(base), context


def composite_whole(data, context):
    base, protected = context
    patch = checked_edit_frame(data, base).resize(base.size, Image.Resampling.LANCZOS)
    # Feather only into the editable side. Even the last painted pixel is exact.
    feather = protected.filter(ImageFilter.GaussianBlur(max(1, min(10, min(base.size)*.004))))
    protected = ImageChops.lighter(protected, feather)
    # A partly missing proposal cannot reveal hidden RGB by becoming opaque.
    coverage = base.getchannel("A")
    editable = ImageChops.multiply(ImageOps.invert(protected), patch.getchannel("A"))
    editable = ImageChops.multiply(editable, coverage.point([0] + [255] * 255))
    patch.putalpha(coverage)
    result = Image.composite(patch, base, editable)
    out = BytesIO()
    result.save(out, format="PNG")
    return out.getvalue()


def prepare_selection(data, edit):
    base = open_edit_image(data)
    mask = _brush_mask(base, edit["strokes"], subtract=edit.get("mode") == "erase")
    bounds = mask.getbbox()
    if bounds is None:
        raise ValueError("Select an area to edit")
    # Inpainting needs to see the pattern on both sides of the object.
    margin = .65 if edit.get("mode") == "erase" else .35
    padding = max(16, round(max(bounds[2]-bounds[0], bounds[3]-bounds[1]) * margin))
    box = (max(0, bounds[0]-padding), max(0, bounds[1]-padding), min(base.width, bounds[2]+padding), min(base.height, bounds[3]+padding))
    alpha = mask.crop(box)
    # Multiplication clamps the feather inside the exact binary selection.
    alpha = ImageChops.multiply(alpha, alpha.filter(ImageFilter.GaussianBlur(max(1, min(12, min(alpha.size)*.008)))))
    crop = base.crop(box)
    # A bounded square canvas preserves geometry even for clipped, elongated areas.
    side = min(4000, max(crop.size))
    scale = min(1, side / max(crop.size))
    content_size = (max(1, round(crop.width*scale)), max(1, round(crop.height*scale)))
    offset = ((side-content_size[0])//2, (side-content_size[1])//2)
    square = Image.new("RGBA", (side, side), (128, 128, 128, 255))
    square.paste(convert_rgb(crop.resize(content_size, Image.Resampling.LANCZOS)), offset)
    content_box = (*offset, offset[0]+content_size[0], offset[1]+content_size[1])
    return provider_png(square, grid=provider_grid(square.size)), (base, alpha, box, side, content_box)


def _align_erase_patch(patch, reference, alpha):
    """Correct small translations only when surrounding protected pixels agree."""
    scale = min(1., 320 / max(patch.size))
    size = tuple(max(1, round(n * scale)) for n in patch.size)
    limit = min(6, min(size) // 12)
    if not limit:
        return patch
    # Compare structure, not exposure. Ignore the brush and a guard band so
    # remnants of the old object cannot reward an incorrect alignment.
    def structure(im):
        lum = im.convert("L").resize(size, Image.Resampling.BILINEAR)
        return ImageChops.subtract(lum, lum.filter(ImageFilter.GaussianBlur(2)), offset=128)
    protected = ImageOps.invert(alpha.resize(size, Image.Resampling.BOX).point(
        lambda p: 255 if p else 0).filter(ImageFilter.MaxFilter(2 * limit + 1)))
    area = (limit, limit, size[0]-limit, size[1]-limit)
    valid = protected.crop(area)
    count = valid.histogram()[255]
    if count < 128:
        return patch
    orig = structure(reference).crop(area)
    model = structure(patch)
    bounds = alpha.getbbox()
    scores = []
    for dy in range(-limit, limit+1):
        for dx in range(-limit, limit+1):
            tx, ty = round(dx / scale), round(dy / scale)
            if (bounds[0]+tx < 0 or bounds[1]+ty < 0 or bounds[2]+tx > patch.width
                    or bounds[3]+ty > patch.height):
                continue
            sample = model.crop((area[0]+dx, area[1]+dy, area[2]+dx, area[3]+dy))
            hist = ImageChops.difference(orig, sample).histogram(valid)
            score = sum(min(delta, 32)*n for delta,n in enumerate(hist)) / count
            scores.append((score,tx,ty))
            if dx == dy == 0:
                baseline = score
    scores.sort()
    best, tx, ty = scores[0]
    if (len(scores) < 2 or best > baseline * .80 or baseline-best < 1
            or scores[1][0]-best < .15):
        return patch
    return patch.transform(patch.size, Image.Transform.AFFINE, (1,0,tx,0,1,ty))


def composite_selection(data, context, *, erase=False):
    base, alpha, box, side, content_box = context
    output = open_edit_image(data)
    if abs(output.width / output.height - 1) > .02:
        raise ValueError("Image editor received an incompatible crop aspect ratio; the previous image is unchanged")
    output = convert_rgb(output, base.info.get("icc_profile"))
    if not output.getchannel("A").getbbox():
        raise ValueError("Image editor received an empty result")
    square = ImageOps.fit(output, (side, side), method=Image.Resampling.LANCZOS)
    patch = square.crop(content_box).resize((box[2]-box[0], box[3]-box[1]), Image.Resampling.LANCZOS)
    if erase:
        reference = base.crop(box)
        patch = _align_erase_patch(patch, reference, alpha)
        # Erase fills the background, it never reveals transparent source pixels.
        coverage = reference.getchannel("A")
        alpha = ImageChops.multiply(alpha, patch.getchannel("A"))
        alpha = ImageChops.multiply(alpha, coverage.point([0] + [255] * 255))
        patch.putalpha(coverage)
    base = base.copy()
    base.paste(patch, box[:2], alpha)
    out = BytesIO()
    base.save(out, format="PNG")
    return out.getvalue()


def prepare_erase(data, edit):
    clean, context = prepare_selection(data, edit)
    _, alpha, _, side, content_box = context
    mask = Image.new("L", (side, side))
    mask.paste(alpha.point(lambda value: 255 if value else 0).resize(
        (content_box[2]-content_box[0], content_box[3]-content_box[1]), Image.Resampling.NEAREST), content_box[:2])
    out = BytesIO()
    grid = provider_grid(mask.size)
    if grid != mask.size:
        mask = mask.resize(grid, Image.Resampling.NEAREST)
    if not mask.getbbox():
        raise ValueError("Select an area to edit")
    mask.save(out, format="PNG")
    return clean, out.getvalue(), context


def _mark_box(base, notes):
    """Spend the model's resolution on a small edit, with context on every side."""
    full = (0, 0, *base.size)
    if min(base.size) < 384 or any(re.search(
            r"\b(?:match|same as|copy|refer to|elsewhere|like (?:the|that)|other side)\b|參照|参照|參考|参考|比照|另一|照住|一樣|一样|相同",
            note["text"], re.I) for note in notes):
        return full
    left, top, right, bottom = base.width, base.height, 0, 0
    for note in notes:
        radius = max(1, round(note["radius"] * min(base.size)))
        for x, y in note["points"]:
            px, py = round(x * (base.width-1)), round(y * (base.height-1))
            left, top = min(left, px-radius), min(top, py-radius)
            right, bottom = max(right, px+radius+1), max(bottom, py+radius+1)
    side = max(320, 3 * max(right-left, bottom-top))
    if side > min(base.size) * .8:
        return full
    x = max(0, min(base.width-side, (left + right - side)//2))
    y = max(0, min(base.height-side, (top + bottom - side)//2))
    return (x, y, x+side, y+side)


def prepare_marks(data, edit):
    original = open_edit_image(data)
    box = _mark_box(original, edit["notes"])
    focused = box != (0, 0, *original.size)
    frame = original.crop(box) if focused else original
    clean, guide, prompt, (_, mask, _) = _note_guide(frame, edit, original.size, box[:2])
    if focused:
        prompt = ("This is a detail crop. Position words can refer to the full picture. "
                  "Use the numbered outline in this crop to locate the exact target. " + prompt)
    return clean, guide, prompt, (original, box, mask)


def composite_marks(data, context):
    original, box, mask = context
    reference = original.crop(box)
    output = checked_edit_frame(data, reference)
    patch = output.resize(reference.size, Image.Resampling.LANCZOS)
    patch = _align_erase_patch(patch, reference, mask)
    # Only soften the inside edge. Never allow the model's surrounding
    # redraw, or a later alignment correction, to cross the drawn outline.
    softness = min(2, min(mask.size) / 640)
    if softness >= .5:
        mask = ImageChops.multiply(mask, mask.filter(ImageFilter.GaussianBlur(softness)))
    result = original.copy()
    result.paste(patch, box[:2], mask)
    out = BytesIO()
    result.save(out, format="PNG")
    return out.getvalue()


def prepare_notes(data, edit):
    base = open_edit_image(data)
    return _note_guide(base, edit, base.size, (0, 0))


def _note_guide(base, edit, source_size, offset):
    union = Image.new("L", base.size)
    guide = base.copy()
    guide_draw = ImageDraw.Draw(guide)
    font = ImageFont.load_default(size=max(12, min(96, round(min(base.size) / 35))))
    instructions = []
    pins = []
    for ordinal, note in enumerate(edit["notes"], 1):
        mask = Image.new("L", base.size)
        draw = ImageDraw.Draw(mask)
        radius = max(1, round(note.get("radius", .01) * min(source_size))) if note["kind"] == "mark" else 0
        # Round once on the original grid, then translate by integer pixels.
        points = [(round(x * (source_size[0]-1))-offset[0], round(y * (source_size[1]-1))-offset[1])
                  for x, y in note["points"]]
        if note["kind"] == "mark" and len(points) >= 3:
            draw.polygon(points, fill=255)
        if len(points) > 1:
            draw.line(points + (points[:1] if len(points) >= 3 else []), fill=255, width=2 * radius + 1)
        if note["kind"] == "mark":
            for x, y in points:
                draw.ellipse((x-radius, y-radius, x+radius, y+radius), fill=255)
        else:
            pins.append((ordinal, note))
        union = ImageChops.lighter(union, mask)
        bounds = mask.getbbox()
        if bounds:
            edge_width = max(1, min(4, round(min(base.size) / 500)))
            edge_box = (max(0, bounds[0]-edge_width), max(0, bounds[1]-edge_width), min(base.width, bounds[2]+edge_width), min(base.height, bounds[3]+edge_width))
            local_mask = mask.crop(edge_box)
            edge = ImageChops.subtract(local_mask, local_mask.filter(ImageFilter.MinFilter(2 * edge_width + 1)))
            guide.paste((255, 70, 40, 255), edge_box, edge)
        x, y = points[0]
        text_box = guide_draw.textbbox((0, 0), str(ordinal), font=font)
        badge_width, badge_height = text_box[2]+8, text_box[3]+8
        x, y = max(0, min(x, base.width-badge_width)), max(0, min(y, base.height-badge_height))
        guide_draw.rectangle((x, y, min(base.width-1, x+badge_width), min(base.height-1, y+badge_height)), fill=(255, 70, 40, 255))
        guide_draw.text((x+4, y+2), str(ordinal), fill="white", font=font)
        if note["kind"] == "pin":
            px, py = note["points"][0]
            instructions.append(f"{ordinal}. Pin {ordinal} at normalized XY ({px:.4f}, {py:.4f}): {note['text'].strip()}. Target only the named editable surfaces and parts, not a disk around the point. The point identifies the target; it does not limit its size. Do not default to a whole-object silhouette when only parts are named. Preserve excluded surfaces, interiors, contents and holes even inside the object's outer footprint. Edit the entire object only when the instruction requests it.")
        else:
            instructions.append(f"{ordinal}. Region {ordinal}, bounds ({bounds[0]/base.width:.4f}, {bounds[1]/base.height:.4f}) to ({bounds[2]/base.width:.4f}, {bounds[3]/base.height:.4f}), normalized from top-left: {note['text'].strip()}. Hard bound: change only the marked area.")
    alpha = union
    prompt = ("Edit the FIRST, clean image. The SECOND image is a numbered location guide only; never reproduce its labels, outlines or colors. "
              "Apply every numbered instruction to its matching region in one result. Preserve geometry, framing and all other pixels. "
              "Return only the edited clean image at the same aspect ratio.\n" + "\n".join(instructions))
    if instance_recolor((base,alpha,pins)):
        prompt += (" Perform a selective pigment replacement, not colour grading. Recolour every visible part of the one "
                   "pinned item including disconnected folds. Overlapping or underneath items are separate: keep their "
                   "prints, trim and pigments unchanged even if they share the source colour. Do not harmonise surrounding "
                   "colours, tint shadows on other objects, or move the original outlines.")
    grid = provider_grid(base.size)
    return provider_png(base, grid=grid), provider_png(guide, grid=grid), prompt, (base, alpha, pins)


def prepare_pin_matte(context):
    _, _, pins = context
    descriptions = [f"Pin {number} at normalized XY ({note['points'][0][0]:.4f}, {note['points'][0][1]:.4f}): {note['text'].strip()}" for number, note in pins]
    spec = instance_recolor(context)
    if spec:
        key, _ = contrast_key(spec)
        return (f"Return an edited photograph, not a mask. The first image is the original; the second is a locator only. "
                f"The numbered pin identifies this single object: {spec[2]}. Change its original-coloured material to vivid saturated {key}, "
                "including every visible piece behind occluders, edges and dark folds. Change only its pigment. Preserve texture, "
                "lighting, framing and every other object, even those of the same original colour. Do not reproduce the pointer. "
                f"Return the photograph of that object dyed {key}.")
    return ("Use the FIRST (original) image as the exact coordinate grid. The second is a proposed image, not a mask. "
            "For a change in appearance, trace only the editable surface on the original; do not union it with a slightly shifted edge or incidental changes in the proposal. "
            "Only include a new footprint when the instruction explicitly moves or reshapes the target. Fill the authorized surface solid white. "
            "Keep protected parts solid black right up to their boundary; do not outline them or add detached white strokes. "
            "Return only a grayscale object matte, exactly aligned with the supplied images. FIRST is the original, SECOND is the proposed edit. "
            "White means ONLY the named editable surfaces and parts authorized by each instruction, including their original footprint AND requested changed footprint and all boundaries. "
            "Do not default to a whole-object silhouette when only parts are named. Black means every protected or excluded surface, interior, contents, holes, unrelated object and background, even inside the target's outer footprint. "
            "A preservation instruction overrides inclusion in the surrounding object. Use flat pure white (#FFFFFF) for editable surfaces and pure black (#000000) for protected pixels, not their material color or luminance. Gray is only for authorized surface boundary coverage. "
            "Do not include unrelated marked regions, labels, guides, shadows or arbitrary patches. Do not redraw either image.\n" + "\n".join(descriptions))


def _flat_object(image, point, matte):
    """Refine only a contained uniform object already strongly supported by segmentation."""
    bounds = matte.getbbox()
    box = (max(0, bounds[0]-16), max(0, bounds[1]-16), min(image.width, bounds[2]+16), min(image.height, bounds[3]+16))
    # Optional refinement is bounded; larger/uncertain objects keep the semantic matte.
    if (box[2]-box[0]) * (box[3]-box[1]) > 1_000_000:
        return None
    local = _flat_object_local(image.crop(box), (point[0]-box[0], point[1]-box[1]), matte.crop(box))
    if local is None:
        return None
    result = Image.new("L", image.size)
    result.paste(local, box[:2])
    return result


def _flat_object_local(image, point, matte):
    color = image.getpixel(point)
    difference = Image.new("L", image.size)
    for channel, value in zip(image.split(), color):
        difference = ImageChops.lighter(difference, ImageChops.difference(channel, Image.new("L", image.size, value)))
    candidate = difference.point(lambda value: 255 if value <= 2 else 0)
    ImageDraw.floodfill(candidate, point, 128)
    component = candidate.point(lambda value: 255 if value == 128 else 0)
    box = component.getbbox()
    if not box or box[0] == 0 or box[1] == 0 or box[2] == image.width or box[3] == image.height:
        return None
    count = component.histogram()[255]
    overlap = ImageChops.multiply(component, matte).histogram()[255]
    matte_count = matte.histogram()[255]
    if count < 4 or overlap < count * .7 or overlap < matte_count * .7:
        return None
    # Recover antialiased edge pixels only when they blend this object with one flat background.
    padded = (max(0, box[0]-3), max(0, box[1]-3), min(image.width, box[2]+3), min(image.height, box[3]+3))
    background = image.getpixel(padded[:2])
    local = image.crop(padded)
    borders = ((0, 0, local.width, 1), (0, local.height-1, local.width, local.height),
               (0, 0, 1, local.height), (local.width-1, 0, local.width, local.height))
    flat_border = all(all(abs(lo-value) <= 2 and abs(hi-value) <= 2
                          for (lo, hi), value in zip(local.crop(edge).getextrema(), background)) for edge in borders)
    direction = [value-bg for value, bg in zip(color, background)]
    strongest = max(range(4), key=lambda index: abs(direction[index]))
    if flat_border and abs(direction[strongest]) >= 24:
        ring = ImageChops.subtract(component.filter(ImageFilter.MaxFilter(5)), component)
        for y in range(padded[1], padded[3]):
            for x in range(padded[0], padded[2]):
                if not ring.getpixel((x, y)):
                    continue
                pixel = image.getpixel((x, y))
                fraction = (pixel[strongest]-background[strongest]) / direction[strongest]
                if .01 < fraction <= 1 and all(abs(value-(bg+fraction*delta)) <= 3
                                               for value, bg, delta in zip(pixel, background, direction)):
                    component.putpixel((x, y), 255)
    return component


def _flat_recolor(base, patch, point, matte, text):
    """For explicit geometry-preserving recolors, transfer color, not model geometry."""
    clauses = [part.strip() for part in re.split(r"[.,;，。；\n]", text) if part.strip()]
    colors = r"red|blue|green|yellow|orange|purple|pink|black|white|gr[ae]y|cyan|magenta|brown"
    if not clauses or not (re.fullmatch(rf"(?:recolou?r|make|turn|change|paint)\b[^,;.\n]*\b(?:{colors})(?:\s+(?:entirely|completely|all over))?", clauses[0], re.I)
                           or re.fullmatch(r"[^，。；\n]*(?:改(?:為|成)?|變(?:為|成)?|变(?:为|成)?|轉(?:為|成)?|塗(?:成)?|染(?:成)?)[紅红藍蓝綠绿黃黄紫橙粉黑白灰](?:色)?", clauses[0])):
        return None
    if any(not re.match(r"keep\b|preserve\b|unchanged\b|same\b|保持|包括.*(?:邊緣|边缘)|including.*(?:edges|boundaries)|.*(?:不變|unchanged)$", clause, re.I) for clause in clauses[1:]):
        return None
    if re.search(r"enlarge|bigger|larger|smaller|grow|shrink|move|reshape|texture|pattern|gloss|gradient|shad|metal|detail|multicolou?r|新增|放大|縮小|移動|紋理|圖案|光澤|漸層|渐变|陰影|阴影|金屬|細節|多色", text, re.I):
        return None
    bounds = matte.getbbox()
    box = (max(0, bounds[0]-16), max(0, bounds[1]-16), min(base.width, bounds[2]+16), min(base.height, bounds[3]+16))
    if (box[2]-box[0]) * (box[3]-box[1]) > 1_000_000:
        return None
    local = _flat_recolor_local(base.crop(box), patch.crop(box), (point[0]-box[0], point[1]-box[1]), matte.crop(box))
    if local is None:
        return None
    color, alpha = local
    result, mask = patch.copy(), Image.new("L", base.size)
    result.paste(color, box[:2])
    mask.paste(alpha, box[:2])
    return result, mask


def _flat_recolor_local(base, patch, point, matte):
    component = _flat_object_local(base, point, matte)
    if component is None:
        return None
    foreground = base.getpixel(point)
    box = component.getbbox()
    padded = (max(0, box[0]-8), max(0, box[1]-8), min(base.width, box[2]+8), min(base.height, box[3]+8))
    exclusion = component.filter(ImageFilter.MaxFilter(9))
    palette = Counter(base.getpixel((x, y)) for y in range(padded[1], padded[3]) for x in range(padded[0], padded[2])
                      if not exclusion.getpixel((x, y)))
    if len(palette) > 32 or foreground in palette:
        return None
    x, y = point
    sample = patch.crop((max(0, x-3), max(0, y-3), min(base.width, x+4), min(base.height, y+4)))
    # Require a coherent proposed color, not detail/texture or background sampled by a moved object.
    if any(high-low > 24 for low, high in sample.getextrema()[:3]):
        return None
    target = tuple(round(value) for value in ImageStat.Stat(sample).median)
    if max(abs(a-b) for a, b in zip(target[:3], foreground[:3])) < 24:
        return None
    # Check the whole proposed object's interior: a flat center alone could hide gloss or a gradient.
    interior = component.filter(ImageFilter.MinFilter(15))
    if not interior.getbbox():
        interior = component.filter(ImageFilter.MinFilter(3))
    count = interior.histogram()[255]
    if not count:
        return None
    histogram = patch.histogram(mask=interior)
    for channel in range(3):
        values = histogram[channel*256:(channel+1)*256]
        total, low, high = 0, None, None
        for value, frequency in enumerate(values):
            total += frequency
            if low is None and total > count*.01:
                low = value
            if high is None and total >= count*.99:
                high = value
        if high-low > 8 or sum(frequency for value, frequency in enumerate(values) if abs(value-target[channel]) > 12) > count*.01:
            return None
    difference = Image.new("L", patch.size)
    for channel, value in zip(patch.split()[:3], target):
        difference = ImageChops.lighter(difference, ImageChops.difference(channel, Image.new("L", patch.size, value)))
    proposed = difference.point(lambda value: 255 if value <= 12 else 0)
    ImageDraw.floodfill(proposed, point, 128)
    proposed = proposed.point(lambda value: 255 if value == 128 else 0)
    overlap = ImageChops.multiply(component, proposed).histogram()[255]
    if overlap < component.histogram()[255]*.85 or overlap < proposed.histogram()[255]*.85:
        return None
    result = patch.copy()
    mask = Image.new("L", base.size)
    region = component.filter(ImageFilter.MaxFilter(5))
    bounds = region.getbbox()
    for y in range(bounds[1], bounds[3]):
        for x in range(bounds[0], bounds[2]):
            if not region.getpixel((x, y)):
                continue
            pixel = base.getpixel((x, y))
            if max(abs(value-color) for value, color in zip(pixel, foreground)) <= 2:
                result.putpixel((x, y), (*target[:3], pixel[3]))
                mask.putpixel((x, y), 255)
                continue
            if pixel in palette:
                continue
            best = None
            for background in palette:
                direction = [value-bg for value, bg in zip(foreground, background)]
                channel = max(range(3), key=lambda index: abs(direction[index]))
                if abs(direction[channel]) < 24:
                    continue
                coverage = (pixel[channel]-background[channel]) / direction[channel]
                residual = max(abs(value-(bg+coverage*delta)) for value, bg, delta in zip(pixel, background, direction))
                if .001 < coverage < 1 and residual <= 1.5 and (best is None or residual < best[0]):
                    best = (residual, coverage, background)
            if best is not None:
                _, coverage, background = best
                color = tuple(max(0, min(255, round(value+coverage*(new-old)))) for value, new, old in zip(pixel[:3], target[:3], foreground[:3]))
                result.putpixel((x, y), (*color, pixel[3]))
                mask.putpixel((x, y), 255)
    return result, mask


def _whole_target_recolor(text):
    """Only clear whole-target recolors may recover edges beyond the permission matte."""
    clauses = [part.strip() for part in re.split(r"[.,;，。；\n]", text) if part.strip()]
    if not clauses:
        return False
    colors = r"red|blue|green|yellow|orange|purple|pink|black|white|gr[ae]y|cyan|magenta|brown"
    if not (re.fullmatch(rf"(?:recolou?r|make|turn|change|paint)\s+(?:it|(?:the\s+)?(?:(?:entire|whole)\s+\w+|object))\s+(?:{colors})", clauses[0], re.I)
            or re.fullmatch(r"(?:成個|整个|整個|全部)\w*?(?:改|變|变|轉|塗|染)(?:為|为|成)?[紅红藍蓝綠绿黃黄紫橙粉黑白灰]色?", clauses[0])):
        return False
    # Explicit preservation is safe only for geometry, never another surface or part.
    return all(re.fullmatch(r"(?:keep|preserve)\s+(?:(?:its|the)\s+)?(?:shape|position|size|geometry)(?:\s+and\s+(?:shape|position|size|geometry))*(?:\s+(?:the\s+same|unchanged))?", clause, re.I)
               or re.fullmatch(r"(?:position|size|shape|geometry)(?:\s+and\s+(?:position|size|shape|geometry))*(?:\s+unchanged)?", clause, re.I)
               for clause in clauses[1:])


def _edge_coverage(pixel, backdrop, surface):
    """Estimate foreground coverage only when the pixel fits the measured colour line."""
    axis = [f-b for f,b in zip(surface,backdrop)]
    power = sum(v*v for v in axis)
    if power < 32**2:
        return None
    coverage = sum((p-b)*v for p,b,v in zip(pixel,backdrop,axis))/power
    if not .15 <= coverage <= 1.2 or max(abs(p-b-coverage*v) for p,b,v in zip(pixel,backdrop,axis)) > 18:
        return None
    return coverage


def _surface_confidence(base, patch, point, permission):
    """Keep uncertain boundaries inward unless a coherent recolor corroborates them."""
    left, top, right, bottom = permission.getbbox()
    margin = max(1, min(round(min(base.size) * .004), min(right-left, bottom-top) // 12))
    # Include a real guard band when available. At the image edge Pillow
    # replicates the last source pixel instead of inventing an exclusion.
    tile = (max(0, left-margin), max(0, top-margin), min(base.width, right+margin), min(base.height, bottom+margin))
    inner = permission.crop(tile).filter(ImageFilter.MinFilter(2*margin+1))
    safe = Image.new("L", base.size)
    safe.paste(inner, tile[:2])
    if not safe.getpixel(point) or safe.histogram()[255] < permission.histogram()[255] * .5:
        raise ValueError("Semantic surface boundary is uncertain; mark the editable region more precisely")
    def displacement(x, y):
        before, after = base.getpixel((x, y))[:3], patch.getpixel((x, y))[:3]
        return tuple(b/max(1, sum(after))-a/max(1, sum(before)) for a, b in zip(before, after))
    x, y = point
    samples = [displacement(px, py) for py in range(max(0, y-3), min(base.height, y+4))
               for px in range(max(0, x-3), min(base.width, x+4)) if safe.getpixel((px, py))]
    reference = tuple(sorted(sample[channel] for sample in samples)[len(samples)//2] for channel in range(3))
    norm = sum(value*value for value in reference)
    def agrees(delta):
        dot = sum(a*b for a, b in zip(reference, delta))
        magnitude = math.sqrt(norm * sum(value*value for value in delta))
        return dot >= norm*.5 and dot >= magnitude*.9
    if norm < .05**2 or sum(agrees(sample) for sample in samples) < len(samples)*.9:
        return safe
    ring = ImageChops.subtract(permission, safe)
    box = ring.getbbox()
    if box and (box[2]-box[0]) * (box[3]-box[1]) <= 1_000_000:
        interior = safe.copy()  # Never use a newly admitted edge pixel as evidence.
        def locally_supported(px, py, delta):
            signal = sum(v*v for v in delta)
            anchor_dot = sum(a*b for a,b in zip(reference, delta))
            if signal < .05**2 or anchor_dot < .8 * math.sqrt(norm*signal):
                return False
            rgb = base.getpixel((px, py))[:3]
            src = tuple(v/max(1,sum(rgb)) for v in rgb)
            matches = 0
            step = margin+1
            for dx,dy in ((-1,0),(1,0),(0,-1),(0,1),(-1,-1),(-1,1),(1,-1),(1,1)):
                qx,qy = px+step*dx, py+step*dy
                if not (0 <= qx < base.width and 0 <= qy < base.height and interior.getpixel((qx,qy))):
                    continue
                nearby = base.getpixel((qx,qy))[:3]
                # At an antialiased edge, the two observed pixels should be blends
                # of one measured background with the old/new interior colours.
                bx,by = px-step*dx, py-step*dy
                if (0 <= bx < base.width and 0 <= by < base.height and not permission.getpixel((bx,by))
                        and agrees(displacement(qx,qy))):
                    bg = base.getpixel((bx,by))[:3]
                    before = _edge_coverage(rgb,bg,nearby)
                    after = _edge_coverage(patch.getpixel((px,py))[:3],bg,patch.getpixel((qx,qy))[:3])
                    if before is not None and after is not None and abs(before-after) <= .22:
                        matches += 1
                        if matches >= 2:
                            return True
                        continue
                if anchor_dot < .95 * math.sqrt(norm*signal):
                    continue
                if max(abs(v/max(1,sum(nearby))-s) for v,s in zip(nearby,src)) > .045:
                    continue
                sample = displacement(qx,qy)
                local_norm = sum(v*v for v in sample)
                dot = sum(a*b for a,b in zip(delta,sample))
                if local_norm and dot >= .95*math.sqrt(signal*local_norm) and dot >= .5*local_norm:
                    matches += 1
                    if matches >= 2:
                        return True
            return False
        for py in range(box[1], box[3]):
            for px in range(box[0], box[2]):
                if ring.getpixel((px, py)):
                    delta = displacement(px,py)
                    if agrees(delta) or locally_supported(px,py,delta):
                        safe.putpixel((px, py), 255)
    return safe


def _pin_components(base, patch, matte, marks, pins, uncertain_edges):
    # Label each connected surface once, even if several pins point at it.
    labels = matte.copy()
    groups = {}
    for ordinal, note in pins:
        x, y = note["points"][0]
        point = (round(x * (base.width-1)), round(y * (base.height-1)))
        label = labels.getpixel(point)
        if not label:
            raise ValueError("Semantic pin is not covered by the object matte")
        if label == 255:
            label = ordinal
            ImageDraw.floodfill(labels, point, label)
        groups.setdefault(label, []).append((point, note))
    orphan = ImageChops.subtract(labels.point(lambda value: 255 if value == 255 else 0), marks)
    count = orphan.histogram()[255]
    if count <= max(4, base.width * base.height * .00001):
        return labels, groups, False
    if (uncertain_edges and count <= matte.histogram()[255] * .001
            and count <= base.width * base.height * .0001
            and not orphan.filter(ImageFilter.MinFilter(3)).getbbox()):
        return labels, groups, False
    if len(pins) == 1 and not marks.getbbox():
        label, note = pins[0]
        anchor = labels.point(lambda value: 255 if value == label else 0)
        if paired_recolor(note["text"], base, patch, anchor, orphan):
            labels.paste(label, (0, 0, *labels.size), orphan)
            return labels, groups, True
    raise ValueError("Semantic matte contains an unanchored region; mark a region covering both the original object and destination, then try again")


def composite_notes(data, context, matte_data=None):
    return composite_note_frame(checked_edit_frame(data, context[0]), context, matte_data)


def composite_note_frame(output, context, matte_data):
    """Composite a proposal already validated against this original by checked_edit_frame."""
    base, alpha, pins = context
    patch = output if output.size == base.size else output.resize(base.size, Image.Resampling.LANCZOS)
    if pins:
        if matte_data is None:
            raise ValueError("Semantic pins require an object matte; the previous image is unchanged")
        model = open_edit_image(matte_data)
        if abs((model.width / model.height) / (base.width / base.height) - 1) > .02:
            raise ValueError("Semantic pins received an incompatible matte aspect ratio")
        spec = instance_recolor(context)
        if spec:
            x,y = pins[0][1]["points"][0]
            point = round(x*(base.width-1)),round(y*(base.height-1))
            witness = convert_rgb(model, base.info.get("icc_profile"))
            result = recolor_instance(base, patch, witness.resize(base.size, Image.Resampling.LANCZOS), point, spec)
            out = BytesIO()
            result.save(out,format="PNG")
            return out.getvalue()
        r, g, b, a = model.split()
        chroma = ImageChops.subtract(ImageChops.lighter(ImageChops.lighter(r, g), b), ImageChops.darker(ImageChops.darker(r, g), b))
        chroma_histogram = chroma.histogram()
        if (sum(chroma_histogram[9:]) > model.width * model.height * .001
                or sum(chroma_histogram[17:]) or a.getextrema() != (255, 255)):
            raise ValueError("Semantic pins require an opaque grayscale object matte")
        matte = model.convert("L").resize(base.size, Image.Resampling.LANCZOS)
        histogram = matte.histogram()
        uncertain_edges = sum(histogram[1:255]) > base.width * base.height * .005
        # Accept underexposed two-tone masks, not continuous-tone grayscale images.
        threshold = 128
        if not sum(histogram[239:]):
            foreground_count = sum(histogram[96:])
            peak = max(range(96, 256), key=lambda value: histogram[value])
            plateau = sum(histogram[max(96, peak-24):min(256, peak+25)])
            if (not foreground_count or plateau < foreground_count * .9
                    or sum(histogram[17:96]) > foreground_count * .05):
                raise ValueError("Semantic pins received an ambiguous object matte")
            background_peak = max(range(17), key=lambda value: histogram[value])
            threshold = (background_peak + peak) // 2
            histogram = matte.point(lambda value: 255 if value >= threshold else 0).histogram()
        if not sum(histogram[:17]) or not sum(histogram[239:]) or sum(histogram[17:239]) > base.width * base.height * .35:
            raise ValueError("Semantic pins received an ambiguous object matte")
        tone = matte if threshold == 128 else None
        matte = matte.point(lambda value: 255 if value >= threshold else 0)
        if matte.histogram()[255] > base.width * base.height * .95:
            raise ValueError("Semantic pins received an ambiguous near-full object matte")
        if min(base.size) > 1:
            horizontal = ImageChops.difference(matte.crop((0, 0, base.width-1, base.height)), matte.crop((1, 0, base.width, base.height)))
            vertical = ImageChops.difference(matte.crop((0, 0, base.width, base.height-1)), matte.crop((0, 1, base.width, base.height)))
            if horizontal.histogram()[255] + vertical.histogram()[255] > base.width * base.height * .5:
                raise ValueError("Semantic pins received a noisy object matte")
        labels, groups, paired = _pin_components(base, patch, matte, alpha, pins, uncertain_edges)
        matte = labels.point(lambda value: 255 if 0 < value < 255 else 0)
        refined = Image.new("L", base.size)
        proposed_patch = patch
        for label, group in groups.items():
            point, note = group[0]
            shared = len(group) > 1
            permission = labels.point(lambda value: 255 if value == label else 0)
            local = permission
            flat_recovered = False
            if not shared and _whole_target_recolor(note["text"]):
                recolored = _flat_recolor(base, proposed_patch, point, local, note["text"])
                if recolored is not None:
                    _, local = recolored
                else:
                    before = _flat_object(base, point, local)
                    after = _flat_object(proposed_patch, point, local)
                    if before is not None and after is not None:
                        local = ImageChops.lighter(before, after)
                # Edge recovery must never fill an explicitly excluded enclosed surface.
                exterior = ImageOps.expand(permission, border=1, fill=0)
                ImageDraw.floodfill(exterior, (0, 0), 128)
                holes = exterior.point(lambda value: 255 if value == 0 else 0).crop((1, 1, base.width+1, base.height+1))
                local = ImageChops.subtract(local, holes)
                bounds = permission.getbbox()
                if ImageChops.subtract(local, permission).getbbox():
                    box = local.getbbox()
                    generic = re.match(r"(?:recolou?r|make|turn|change|paint)\s+(?:it\b|(?:the\s+)?(?:(?:entire|whole)\s+)?object\b)|(?:成個|整个|整個|全部)(?:改|變|变|轉|塗|染)", note["text"], re.I)
                    symmetric = box[0] < bounds[0] and box[1] < bounds[1] and box[2] > bounds[2] and box[3] > bounds[3]
                    added = ImageChops.subtract(local, permission).histogram()[255]
                    removed = ImageChops.subtract(permission, local).histogram()[255]
                    translated = removed*.5 <= added <= removed*2 and added+removed <= permission.histogram()[255]*.05
                    margin = max(1, min(4, math.ceil(min(bounds[2]-bounds[0], bounds[3]-bounds[1]) * .06)))
                    if (not generic and not symmetric and not translated) or (box[2]-box[0]) * (box[3]-box[1]) > 1_000_000:
                        local, recolored = permission, None
                    else:
                        allowed = ImageOps.expand(permission.crop(box), border=margin, fill=0).filter(ImageFilter.MaxFilter(2*margin+1))
                        allowed = allowed.crop((margin, margin, margin+box[2]-box[0], margin+box[3]-box[1]))
                        if ImageChops.subtract(local.crop(box), allowed).getbbox():
                            local, recolored = permission, None
                if recolored is not None:
                    patch = Image.composite(recolored[0], patch, ImageChops.subtract(local, alpha))
                    flat_recovered = True
                elif ImageChops.difference(local, permission).getbbox():
                    flat_recovered = True
            elif uncertain_edges:
                local = _surface_confidence(base, proposed_patch, point, permission)
            # Multiple pins may identify the same component. Respect their
            # combined edit, but keep source opacity for colour-only requests.
            if paired or all(is_recolor_only(member["text"]) for _, member in group):
                if not shared and uncertain_edges and not flat_recovered:
                    if _whole_target_recolor(note["text"]):
                        local = _surface_confidence(base, proposed_patch, point, permission)
                    local, tile = refine_contour(base, proposed_patch, point, permission, local, paired=paired, tone=tone)
                    # Never borrow another pinned component or overwrite an explicit mark.
                    local = ImageChops.subtract(local,ImageChops.subtract(matte,permission))
                    if tile is not None:
                        box,colours = tile
                        replace = ImageChops.subtract(local.crop(box),alpha.crop(box))
                        patch = patch.copy()
                        patch.paste(colours,box,replace)
                # Colour is not coverage. This also applies to weak shifts and flat colours.
                source_alpha = base.getchannel("A")
                local = ImageChops.multiply(local, source_alpha.point(lambda v: 255 if v else 0))
                local = ImageChops.multiply(local, proposed_patch.getchannel("A").point(lambda v: 255 if v else 0))
                retain_alpha = ImageChops.subtract(local.point(lambda v: 255 if v else 0), alpha)
                patch = patch.copy()
                patch.putalpha(Image.composite(source_alpha,patch.getchannel("A"),retain_alpha))
            refined = ImageChops.lighter(refined, local)
        matte = refined
        alpha = ImageChops.lighter(alpha, matte)
    result = Image.composite(patch, base, alpha)
    out = BytesIO()
    result.save(out, format="PNG")
    return out.getvalue()
