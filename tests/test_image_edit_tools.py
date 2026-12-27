from io import BytesIO

from PIL import Image, ImageDraw
import pytest

from backend.services.image_edit_tools import apply_matte, resize, try_flat_cutout, validate_resize


def png(image):
    out = BytesIO()
    image.save(out, format="PNG")
    return out.getvalue()


def mask(size=(40, 20)):
    image = Image.new("L", size)
    ImageDraw.Draw(image).rectangle((size[0] // 4, 0, 3 * size[0] // 4, size[1]), fill=255)
    return image


@pytest.mark.parametrize("width,height", [(1, 1), (8192, 1), (4000, 4000), (1, 8192)])
def test_resize_bounds_accept(width, height):
    validate_resize(width, height)


@pytest.mark.parametrize("width,height", [(True, 1), (1, False), (1., 2), ("4", 2),
                                          (0, 2), (-1, 2), (8193, 1), (4001, 4000),
                                          (None, 2), (float("nan"), 2), (1, float("inf"))])
def test_resize_bounds_reject(width, height):
    with pytest.raises(ValueError):
        validate_resize(width, height)


def test_resize_exact_dimensions_png_and_rgba():
    source = Image.new("RGBA", (20, 10), (20, 40, 60, 128))
    data = resize(png(source), 31, 17)
    result = Image.open(BytesIO(data))
    assert result.format == "PNG" and result.mode == "RGBA"
    assert result.size == (31, 17)
    assert result.getchannel("A").getextrema() == (128, 128)
    assert Image.open(BytesIO(resize(png(source), 20, 10))).tobytes() == source.tobytes()


def test_resize_applies_exif_orientation():
    source = Image.new("RGB", (30, 12), "red")
    exif = source.getexif()
    exif[274] = 6
    data = BytesIO()
    source.save(data, format="JPEG", exif=exif)
    assert Image.open(BytesIO(resize(data.getvalue(), 12, 30))).size == (12, 30)


def test_matte_preserves_rgb_and_multiplies_existing_alpha():
    source = Image.new("RGBA", (40, 20), (25, 67, 123, 120))
    source.putpixel((20, 10), (251, 9, 76, 0))
    matte = mask()
    matte.putpixel((10, 10), 128)
    original_bytes = png(source)
    result = Image.open(BytesIO(apply_matte(original_bytes, png(matte))))
    assert result.format == "PNG" and result.mode == "RGBA" and result.size == source.size
    assert result.convert("RGB").tobytes() == source.convert("RGB").tobytes()
    assert result.getpixel((0, 10))[3] == 0
    assert result.getpixel((15, 10))[3] == 120
    assert result.getpixel((10, 10))[3] == 60
    assert result.getpixel((20, 10))[3] == 0
    assert png(source) == original_bytes


def test_matte_snaps_background_and_foreground_but_keeps_soft_edges():
    source = Image.new("RGBA", (40, 20), (25, 67, 123, 120))
    matte = mask()
    matte.putpixel((0, 10), 12)
    matte.putpixel((15, 10), 242)
    matte.putpixel((10, 10), 128)
    result = Image.open(BytesIO(apply_matte(png(source), png(matte))))
    assert result.getpixel((0, 10))[3] == 0
    assert result.getpixel((15, 10))[3] == 120
    assert result.getpixel((10, 10))[3] == 60
    assert result.convert("RGB").tobytes() == source.convert("RGB").tobytes()


def test_meaningful_provider_alpha_is_used_instead_of_its_rgb():
    source = Image.new("RGBA", (40, 20), (25, 67, 123, 120))
    model = Image.new("RGBA", source.size, (255, 100, 20, 255))
    alpha = mask()
    alpha.putpixel((10, 10), 128)
    model.putalpha(alpha)
    result = Image.open(BytesIO(apply_matte(png(source), png(model))))
    assert result.getpixel((0, 10))[3] == 0
    assert result.getpixel((15, 10))[3] == 120
    assert result.getpixel((10, 10))[3] == 60
    assert result.convert("RGB").tobytes() == source.convert("RGB").tobytes()


@pytest.mark.parametrize("background,foreground", [((240, 235, 220), (35, 25, 15)),
                                                  ((20, 170, 70), (170, 40, 110)),
                                                  ((15, 20, 30), (215, 220, 225))])
def test_matte_unmixes_supported_fringe_without_eroding_strands(background, foreground):
    source = Image.new("RGB", (48, 32), background)
    matte = Image.new("L", source.size)
    ImageDraw.Draw(source).rectangle((24, 0, 47, 31), fill=foreground)
    ImageDraw.Draw(matte).rectangle((24, 0, 47, 31), fill=255)
    for x, alpha in ((20, 64), (21, 128), (22, 192), (23, 224)):
        color = tuple(round((alpha * fg + (255 - alpha) * bg) / 255)
                      for fg, bg in zip(foreground, background))
        ImageDraw.Draw(source).line((x, 0, x, 31), fill=color)
        ImageDraw.Draw(matte).line((x, 0, x, 31), fill=alpha)
    before = png(source)
    result = Image.open(BytesIO(apply_matte(before, png(matte))))
    assert result.getchannel("A").tobytes() == matte.tobytes()
    for x in (20, 21, 22, 23):
        old = source.getpixel((x, 16))
        corrected = result.getpixel((x, 16))[:3]
        assert sum(abs(c - fg) for c, fg in zip(corrected, foreground)) < sum(abs(c - fg) for c, fg in zip(old, foreground))
        assert max(abs(c - old_c) for c, old_c in zip(corrected, old)) <= 64
    assert result.getpixel((26, 16)) == foreground + (255,)
    assert result.getpixel((0, 16)) == background + (0,)
    assert png(source) == before
    assert apply_matte(before, png(matte)) == apply_matte(before, png(matte))


@pytest.mark.parametrize("hair", [(235, 235, 235), (180, 180, 180), (230, 220, 195)])
def test_matte_does_not_recolor_true_light_or_neutral_hair(hair):
    source = Image.new("RGB", (48, 32), (240, 235, 220))
    matte = Image.new("L", source.size)
    ImageDraw.Draw(source).rectangle((24, 0, 47, 31), fill=(30, 20, 10))
    ImageDraw.Draw(matte).rectangle((24, 0, 47, 31), fill=255)
    ImageDraw.Draw(source).line((22, 0, 22, 31), fill=hair)
    ImageDraw.Draw(matte).line((22, 0, 22, 31), fill=192)
    result = Image.open(BytesIO(apply_matte(png(source), png(matte))))
    assert result.getpixel((22, 16)) == hair + (192,)


def test_matte_preserves_light_strand_when_dark_neighbour_cannot_explain_its_colour():
    background, strand, alpha = (240, 235, 220), (165, 160, 145), 160
    observed = tuple(round((alpha * f + (255 - alpha) * b) / 255)
                     for f, b in zip(strand, background))
    source = Image.new("RGB", (48, 32), background)
    source.paste((30, 20, 10), (24, 0, 48, 32))
    source.paste(observed, (22, 0, 23, 32))
    matte = Image.new("L", source.size)
    matte.paste(255, (24, 0, 48, 32))
    matte.paste(alpha, (22, 0, 23, 32))

    result = Image.open(BytesIO(apply_matte(png(source), png(matte))))
    assert result.getpixel((22, 16)) == (193, 188, 173, 160)


def test_cutout_keeps_light_strand_next_to_supported_spill_at_photo_resolution():
    source = Image.new("RGB", (1600, 38), (240, 235, 220))
    matte = Image.new("L", source.size)
    source.paste((30, 20, 10), (812, 0, 1600, 38))
    matte.paste(255, (812, 0, 1600, 38))
    source.paste((108, 100, 88), (788, 0, 812, 38))  # Dark hair mixed with the background.
    matte.paste(160, (788, 0, 812, 38))
    source.paste((193, 188, 173), (800, 0, 802, 38))  # Light hair at the same coverage.

    result = Image.open(BytesIO(apply_matte(png(source), png(matte))))
    for x in (800, 801):
        assert result.getpixel((x, 19)) == (193, 188, 173, 160)
    assert result.getpixel((795, 19))[0] < 108


def test_matte_declines_distant_foreground():
    source = Image.new("RGB", (80, 40), (230, 230, 230))
    matte = Image.new("L", source.size)
    ImageDraw.Draw(source).rectangle((60, 0, 79, 39), fill=(30, 30, 30))
    ImageDraw.Draw(matte).rectangle((60, 0, 79, 39), fill=255)
    source.putpixel((20, 20), (130, 130, 130))
    matte.putpixel((20, 20), 128)
    result = Image.open(BytesIO(apply_matte(png(source), png(matte))))
    assert result.getpixel((20, 20)) == (130, 130, 130, 128)


def gap_fixture(strand, strand_alpha):
    # The source background continues through the gap. Only the horizontal
    # pale strand and the two darker strands really occupy this area.
    size = (96, 80)
    background = (174, 199, 217)
    source = Image.new("RGB", size, background)
    matte = Image.new("L", size)
    matte.paste(100, (37, 20, 59, 57))
    for left in (31, 59):
        source.paste((69, 57, 48), (left, 17, left + 6, 60))
        matte.paste(255, (left, 17, left + 6, 60))
    source.paste(strand, (39, 41, 59, 43))
    matte.paste(strand_alpha, (39, 41, 59, 43))
    return source, matte


def cutout_with_gap_and_pale_strand(strand, strand_alpha):
    source, matte = gap_fixture(strand, strand_alpha)
    return Image.open(BytesIO(apply_matte(png(source), png(matte))))


@pytest.mark.parametrize("strand,alpha", [
    ((218, 207, 181), 154),
    ((170, 195, 213), 100),  # Faint in the source, no ridge in the supplied matte.
])
def test_cutout_preserves_light_strand_crossing_mismasked_gap(strand, alpha):
    result = cutout_with_gap_and_pale_strand(strand, alpha)
    assert all(result.getpixel((x, y)) == strand + (alpha,)
               for x in range(39, 59) for y in (41, 42))
    assert result.getpixel((33, 30)) == (69, 57, 48, 255)
    assert result.getpixel((48, 4))[3] == 0


@pytest.mark.parametrize("rotation", [0, 90, 180, 270])
def test_cutout_reduces_false_coverage_in_photographed_gap(rotation):
    # A non-uniform outer edge means the flat-colour shortcut cannot be used.
    source, matte = gap_fixture((173, 199, 217), 100)
    source.paste((149, 180, 200), (15, 0, 85, 8))
    result = Image.open(BytesIO(apply_matte(png(source.rotate(rotation, expand=True)),
                                            png(matte.rotate(rotation, expand=True)))))
    result = result.rotate(-rotation, expand=True)
    assert result.getpixel((48, 30))[3] == 0
    assert result.getpixel((48, 49))[3] == 0
    assert result.getpixel((48, 41)) == (173, 199, 217, 100)


@pytest.mark.parametrize("case", ["provider-alpha", "source-alpha", "different-background", "one-sided",
                                  "strong-coverage", "closed", "low-contrast", "no-colour-evidence"])
def test_cutout_keeps_ambiguous_gaps(case):
    source, matte = gap_fixture((218, 207, 181), 154)
    expected = 100
    if case == "provider-alpha":
        model = Image.new("RGBA", source.size)
        model.putalpha(matte)
        matte = model
    if case == "source-alpha":
        source.putalpha(255)
        source.putpixel((0, 0), (0, 0, 0, 0))
    if case == "different-background":
        source.paste((183, 204, 206), (37, 57, 59, 80))
    if case == "one-sided":
        matte.paste(0, (59, 17, 65, 60))
    if case == "strong-coverage":
        expected = 164
        matte.paste(expected, (37, 20, 59, 57))
    if case == "closed":
        matte.paste(255, (37, 17, 59, 20))
    if case == "low-contrast":
        source.paste((170, 202, 212), (31, 17, 37, 60))
    if case == "no-colour-evidence":
        source.paste((173, 199, 217), (37, 20, 59, 57))
    result = Image.open(BytesIO(apply_matte(png(source), png(matte))))
    assert result.getpixel((48, 30))[3] == expected


def test_bright_strand_is_not_tinted_by_downsampled_neighbours():
    source = Image.new("RGB", (1600, 100), (235, 225, 205))
    matte = Image.new("L", source.size)
    source.paste((118, 99, 82), (795, 0, 805, 100))
    matte.paste(128, (795, 0, 805, 100))
    source.paste((35, 24, 15), (805, 0, 1600, 100))
    matte.paste(255, (805, 0, 1600, 100))
    source.putpixel((799, 50), (242, 244, 247))
    result = Image.open(BytesIO(apply_matte(png(source), png(matte))))
    assert result.getpixel((799, 50)) == (242, 244, 247, 128)
    assert result.getpixel((799, 30))[0] < source.getpixel((799, 30))[0]


def test_matte_declines_inconsistent_local_background():
    source = Image.new("RGB", (48, 32))
    for y in range(0, 32, 2):
        ImageDraw.Draw(source).line((0, y, 47, y), fill=(230, 230, 230))
    matte = Image.new("L", source.size)
    ImageDraw.Draw(source).rectangle((24, 0, 47, 31), fill=(30, 30, 30))
    ImageDraw.Draw(matte).rectangle((24, 0, 47, 31), fill=255)
    ImageDraw.Draw(source).line((22, 0, 22, 31), fill=(130, 130, 130))
    ImageDraw.Draw(matte).line((22, 0, 22, 31), fill=128)
    result = Image.open(BytesIO(apply_matte(png(source), png(matte))))
    assert result.getpixel((22, 16)) == (130, 130, 130, 128)


def test_near_grayscale_and_sparse_mild_tint_are_accepted():
    source = Image.new("RGB", (40, 20), (25, 67, 123))
    model = mask().convert("RGB")
    model.paste((1, 4, 6), (0, 0, 10, 20))
    model.putpixel((20, 10), (235, 252, 255))
    result = Image.open(BytesIO(apply_matte(png(source), png(model))))
    assert result.getpixel((0, 10))[3] == 0
    assert result.getpixel((15, 10))[3] == 255


@pytest.mark.parametrize("kind", ["photo", "widespread_tint", "strong_speck", "flat_alpha", "mostly_gray_alpha", "noisy_alpha"])
def test_ambiguous_provider_outputs_still_fail_closed(kind):
    source = Image.new("RGB", (40, 20), (25, 67, 123))
    model = mask().convert("RGBA")
    if kind == "photo":
        ImageDraw.Draw(model).rectangle((5, 5, 35, 15), fill=(220, 80, 40, 255))
    elif kind == "widespread_tint":
        ImageDraw.Draw(model).rectangle((10, 0, 30, 19), fill=(235, 250, 255, 255))
    elif kind == "strong_speck":
        model.putpixel((20, 10), (255, 0, 0, 255))
    elif kind == "flat_alpha":
        model.putalpha(128)
    elif kind == "mostly_gray_alpha":
        alpha = Image.new("L", model.size, 128)
        alpha.putpixel((0, 0), 0)
        alpha.putpixel((1, 0), 255)
        model.putalpha(alpha)
    else:
        alpha = Image.new("L", model.size)
        for y in range(model.height):
            for x in range(model.width):
                alpha.putpixel((x, y), 255 * ((x+y) % 2))
        model.putalpha(alpha)
    with pytest.raises(ValueError):
        apply_matte(png(source), png(model))


def test_flat_cutout_preserves_rgb_and_existing_alpha():
    source = Image.new("RGBA", (80, 60), (20, 60, 190, 255))
    draw = ImageDraw.Draw(source)
    draw.ellipse((15, 10, 65, 50), fill=(240, 100, 30, 160))
    original = png(source)
    output = try_flat_cutout(original)
    assert output is not None and output == try_flat_cutout(original)
    result = Image.open(BytesIO(output))
    assert result.size == source.size and result.mode == "RGBA"
    assert result.convert("RGB").tobytes() == source.convert("RGB").tobytes()
    assert result.getpixel((0, 0))[3] == 0
    assert result.getpixel((20, 30))[3] == 160
    assert result.getpixel((40, 30))[3] == 160
    assert png(source) == original


def test_flat_cutout_defers_ambiguous_handle_openings():
    from backend.services.image_edit_tools import try_flat_cutout
    source = Image.new("RGB", (100, 100), "blue")
    draw = ImageDraw.Draw(source)
    draw.ellipse((12, 12, 88, 88), fill="red")
    draw.ellipse((32, 32, 68, 68), fill="blue")
    assert try_flat_cutout(png(source)) is None


def test_flat_cutout_follows_winding_spans_but_not_diagonal_contact():
    background = (208, 210, 212, 255)
    source = Image.new("RGBA", (64, 60), background)
    draw = ImageDraw.Draw(source)
    draw.rectangle((5, 5, 58, 54), fill=(123, 107, 89, 180))
    draw.line([(5, 11), (55, 11), (55, 23), (13, 23), (13, 35), (50, 35)], fill=background)
    draw.line([(43, 23), (43, 30)], fill=background)
    result = Image.open(BytesIO(try_flat_cutout(png(source))))
    for point in ((50, 35), (43, 30), (13, 28), (63, 59)):
        assert result.getpixel(point) == background[:3] + (0,)
    assert result.getpixel((51, 35)) == (123, 107, 89, 180)
    source.putpixel((51, 36), background)
    assert try_flat_cutout(png(source)) is None


@pytest.mark.parametrize("opacity", [0, 1, 160, 255])
def test_flat_cutout_uses_only_visible_subject_pixels(opacity):
    source = Image.new("RGBA", (20, 20), "white")
    source.paste((132, 131, 130, opacity), (8, 7, 10, 9))
    output = try_flat_cutout(png(source))
    if opacity:
        assert Image.open(BytesIO(output)).getpixel((8, 7)) == (132, 131, 130, opacity)
    else:
        assert output is None


def test_flat_cutout_tolerates_only_near_uniform_background():
    source = Image.new("RGB", (40, 20), (20, 60, 190))
    ImageDraw.Draw(source).rectangle((10, 5, 30, 15), fill=(240, 100, 30))
    source.putpixel((0, 10), (22, 61, 189))
    source.putpixel((5, 10), (19, 58, 191))
    result = Image.open(BytesIO(try_flat_cutout(png(source))))
    assert result.getpixel((0, 10))[3] == result.getpixel((5, 10))[3] == 0


@pytest.mark.parametrize("kind", ["flat", "low_contrast", "busy_border", "single_edge_outlier", "transparent_border", "touching_subject", "tiny_speck", "thin_border"])
def test_flat_cutout_declines_ambiguous_or_complex_inputs(kind):
    source = Image.new("RGBA", (80, 60), (20, 60, 190, 255))
    draw = ImageDraw.Draw(source)
    if kind == "low_contrast":
        draw.rectangle((15, 10, 65, 50), fill=(25, 65, 195, 255))
    elif kind != "flat":
        draw.rectangle((15, 10, 65, 50), fill=(240, 100, 30, 255))
    if kind == "busy_border":
        for x in range(source.width):
            source.putpixel((x, 0), (x * 3, 20, 50, 255))
    elif kind == "single_edge_outlier":
        source.putpixel((0, 30), (23, 60, 190, 255))
    elif kind == "transparent_border":
        source.putpixel((0, 30), (20, 60, 190, 120))
    elif kind == "touching_subject":
        draw.rectangle((0, 20, 25, 30), fill=(240, 100, 30, 255))
    elif kind == "tiny_speck":
        source = Image.new("RGBA", source.size, (20, 60, 190, 255))
        source.putpixel((40, 30), (240, 100, 30, 255))
    elif kind == "thin_border":
        draw.rectangle((1, 1, 78, 58), fill=(240, 100, 30, 255))
    assert try_flat_cutout(png(source)) is None


def test_matte_resampling_keeps_antialiased_edges_and_original_size():
    source = Image.new("RGB", (100, 50), (25, 67, 123))
    result = Image.open(BytesIO(apply_matte(png(source), png(mask()))))
    assert result.size == source.size
    assert sum(result.getchannel("A").histogram()[1:255]) > 0
    assert result.convert("RGB").tobytes() == source.tobytes()


@pytest.mark.parametrize("value", [0, 128, 255])
def test_flat_mattes_fail(value):
    with pytest.raises(ValueError, match="foreground/background matte"):
        apply_matte(png(Image.new("RGB", (40, 20))), png(Image.new("L", (40, 20), value)))


def test_matte_aspect_drift_rejected():
    with pytest.raises(ValueError, match="aspect ratio"):
        apply_matte(png(Image.new("RGB", (40, 20))), png(mask((40, 30))))


def test_minor_provider_rounding_accepted():
    source = Image.new("RGB", (101, 50))
    result = apply_matte(png(source), png(mask((100, 50))))
    assert Image.open(BytesIO(result)).size == source.size


@pytest.mark.parametrize("kind", ["colored", "transparent", "gradient", "noise"])
def test_obviously_invalid_mattes_fail(kind):
    matte = mask().convert("RGBA")
    if kind == "colored":
        matte.putpixel((20, 10), (255, 0, 0, 255))
    elif kind == "transparent":
        matte.putalpha(128)
    elif kind == "gradient":
        for x in range(matte.width):
            for y in range(matte.height):
                value = round(x * 255 / (matte.width - 1))
                matte.putpixel((x, y), (value, value, value, 255))
    else:
        for x in range(matte.width):
            for y in range(matte.height):
                value = 255 * ((x + y) % 2)
                matte.putpixel((x, y), (value, value, value, 255))
    with pytest.raises(ValueError):
        apply_matte(png(Image.new("RGB", matte.size)), png(matte))


@pytest.mark.parametrize("operation", [lambda: resize(b"not an image", 10, 10),
                                       lambda: apply_matte(b"not an image", b"bad"),
                                       lambda: apply_matte(png(Image.new("RGB", (40, 20))), b"bad")])
def test_invalid_images_fail(operation):
    with pytest.raises((OSError, ValueError)):
        operation()
