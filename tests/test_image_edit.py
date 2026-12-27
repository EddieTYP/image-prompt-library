import base64
from io import BytesIO

from PIL import Image, ImageChops, ImageDraw, ImageFilter
import pytest

from backend.schemas import GenerationJobAcceptAsNewItemRequest, GenerationJobCreate
from backend.services.generation_jobs import GenerationJobConflict, GenerationJobRepository
from backend.services.image_edit import composite_notes, composite_selection, open_edit_image, prepare_erase, prepare_notes, prepare_pin_matte, prepare_selection, validate_edit
from backend.services.openai_codex_native import CodexNativeAuthError, OpenAICodexNativeProvider


def png(image):
    out = BytesIO()
    image.save(out, format="PNG")
    return out.getvalue()


def selection(x=.5, y=.5, radius=.1):
    return {"mode": "selection", "strokes": [{"radius": radius, "points": [[x, y]]}]}


@pytest.mark.parametrize("point", [(0, 0), (1, 1), (.5, .5)])
def test_selection_preserves_exact_outside_pixels_alpha_and_dimensions(point):
    base = Image.new("RGBA", (151, 93), (20, 45, 80, 75))
    edit = selection(*point)
    crop, context = prepare_selection(png(base), edit)
    assert Image.open(BytesIO(crop)).width < base.width
    output = Image.open(BytesIO(composite_selection(png(Image.new("RGBA", (31, 31), (240, 10, 20, 255))), context)))
    assert output.size == base.size and output.mode == "RGBA"
    radius = round(.1 * 93)
    x, y = round(point[0]*150), round(point[1]*92)
    mask = Image.new("L", base.size)
    ImageDraw.Draw(mask).ellipse((x-radius,y-radius,x+radius,y+radius), fill=255)
    for y in range(base.height):
        for x in range(base.width):
            if not mask.getpixel((x, y)):
                assert base.getpixel((x, y)) == output.getpixel((x, y))
    assert ImageChops.difference(base, output).getbbox()


def test_smallest_selection_is_not_erased():
    _, context = prepare_selection(png(Image.new("RGB", (20, 20))), selection(0, 0, .001))
    assert context[1].getbbox()


@pytest.mark.parametrize("points", [[[0, 0], [1, .03]], [[.5, 0], [.5, 1]], [[0, .9], [1, .9]]])
def test_elongated_and_edge_clipped_crops_preserve_geometry(points):
    base = Image.new("RGBA", (240, 70))
    for y in range(base.height):
        for x in range(base.width):
            base.putpixel((x, y), (x, y, 50, 90))
    edit = {"mode": "selection", "strokes": [{"radius": .06, "points": points}]}
    crop, context = prepare_selection(png(base), edit)
    square = Image.open(BytesIO(crop))
    assert square.width == square.height
    # Identity provider output must map back without stretching, shifting or losing alpha.
    output = Image.open(BytesIO(composite_selection(crop, context)))
    assert output.tobytes() == base.tobytes()


def test_incompatible_provider_aspect_fails_without_mutating_original():
    base = Image.new("RGBA", (240, 70), (10, 20, 30, 70))
    _, context = prepare_selection(png(base), selection(0, 0))
    before = context[0].tobytes()
    with pytest.raises(ValueError, match="incompatible crop aspect"):
        composite_selection(png(Image.new("RGB", (120, 80))), context)
    assert context[0].tobytes() == before
    # Small provider rounding differences use an aspect-preserving fit.
    assert Image.open(BytesIO(composite_selection(png(Image.new("RGB", (101, 100))), context))).size == base.size


def test_overlapping_selection_uses_latest_canonical_pixels():
    base = Image.new("RGBA", (200, 100), (10, 20, 30, 70))
    _, first_context = prepare_selection(png(base), selection(.4, .5, .2))
    first = composite_selection(png(Image.new("RGB", (100, 100), "red")), first_context)
    second_edit = selection(.5, .5, .2)
    _, context = prepare_selection(first, second_edit)
    second = Image.open(BytesIO(composite_selection(png(Image.new("RGB", (100, 100), "blue")), context)))
    canonical = Image.open(BytesIO(first))
    assert second.getpixel((65, 50)) == canonical.getpixel((65, 50)) != base.getpixel((65, 50))
    assert second.getpixel((90, 50)) != canonical.getpixel((90, 50))
    assert second.getpixel((0, 0)) == base.getpixel((0, 0))


def test_exif_orientation_matches_display_coordinates():
    im = Image.new("RGB", (30, 12), "red")
    exif = im.getexif()
    exif[274] = 6
    out = BytesIO()
    im.save(out, format="JPEG", exif=exif)
    assert open_edit_image(out.getvalue()).size == (12, 30)
    _, context = prepare_selection(out.getvalue(), selection())
    assert context[0].size == (12, 30)


@pytest.mark.parametrize("edit", [None, [], {"mode": []}, {"mode": {}}, {"mode": "selection", "strokes": []}, selection(-.1), selection(radius=float('nan')), selection(radius=True), {"mode": "selection", "strokes": [{"radius": .1, "points": [[.5, float('inf')]]}]}])
def test_invalid_selection_fails_closed(edit):
    with pytest.raises(ValueError):
        validate_edit({"image_edit": edit, "input_images": [{"image_id": "image"}]}, "openai_codex_oauth_native")


@pytest.mark.parametrize("provider", ["manual_upload", "xai_grok_oauth"])
def test_wrong_provider_and_sets_rejected_before_job_creation(tmp_path, provider):
    repo = GenerationJobRepository(tmp_path / "library")
    payload = GenerationJobCreate(provider=provider, prompt_text="change", parameters={"image_edit": selection(), "input_images": [{"image_id": "missing"}]})
    with pytest.raises(GenerationJobConflict, match="native OpenAI"):
        repo.create_job(payload)
    with pytest.raises(GenerationJobConflict, match="one job"):
        repo.create_job_set(payload, 1)


def test_native_editor_crops_composites_and_chains_results(tmp_path, monkeypatch):
    library = tmp_path / "library"
    repo = GenerationJobRepository(library)
    original = Image.new("RGBA", (180, 90), (10, 20, 30, 85))
    seed = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="source"))
    seed = repo.stage_result(seed.id, png(original), "source.png", {})
    calls = []

    def collect(self, prompt, **kwargs):
        data_url = kwargs["input_images"][0]["image_url"]
        received = Image.open(BytesIO(base64.b64decode(data_url.split(",", 1)[1])))
        calls.append(received.size)
        assert received.size != original.size
        return base64.b64encode(png(Image.new("RGB", (40, 40), "red"))).decode(), {}

    monkeypatch.setattr(OpenAICodexNativeProvider, "_collect_image", collect)
    job = repo.create_job(GenerationJobCreate(provider="openai_codex_oauth_native", prompt_text="red", parameters={"image_edit": selection(.3), "input_images": [{"source": "generated", "result_path": seed.result_path}]}))
    completed = OpenAICodexNativeProvider().run_job(library, job.id)
    result = Image.open(library / completed.result_path)
    assert result.size == original.size
    assert result.getpixel((179, 89)) == original.getpixel((179, 89))
    assert completed.status == "succeeded" and len(calls) == 1
    second = repo.create_job(GenerationJobCreate(provider="openai_codex_oauth_native", prompt_text="red", parameters={"image_edit": selection(.7), "input_images": [{"source": "generated", "result_path": completed.result_path}]}))
    chained = OpenAICodexNativeProvider().run_job(library, second.id)
    final = Image.open(library / chained.result_path)
    assert final.getpixel((54, 45)) == result.getpixel((54, 45))
    accepted = repo.accept_result_as_new_item(chained.id, GenerationJobAcceptAsNewItemRequest(notes=""))
    assert accepted.item.id
    assert not accepted.item.notes
    assert (library / seed.result_path).read_bytes() == png(original)


def notes():
    return {"mode": "notes", "notes": [
        {"kind": "pin", "points": [[0, 0]], "radius": .08, "text": "red corner"},
        {"kind": "mark", "points": [[.4, .4], [.8, .4], [.6, .8]], "radius": .02, "text": "blue triangle"},
    ]}


def test_notes_geometry_protection_and_repeatable_context():
    original = Image.new("RGBA", (101, 71), (20, 40, 70, 85))
    clean, guide, prompt, context = prepare_notes(png(original), notes())
    assert clean != guide
    assert "1. Pin 1" in prompt and "2. Region 2" in prompt
    assert context[1].getpixel((60, 40)) > 0  # Filled polygon, not only an outline.
    assert context[1].getpixel((0, 0)) == 0  # Pins have no brush extent.
    edited = png(Image.new("RGBA", original.size, (200, 50, 10, 255)))
    matte = Image.new("L", original.size)
    ImageDraw.Draw(matte).rectangle((0, 0, 12, 12), fill=255)
    first = composite_notes(edited, context, png(matte))
    assert first == composite_notes(edited, context, png(matte))
    result = Image.open(BytesIO(first))
    for y in range(original.height):
        for x in range(original.width):
            if context[1].getpixel((x, y)) == 0 and not matte.getpixel((x, y)):
                assert result.getpixel((x, y)) == original.getpixel((x, y))
    assert context[0].tobytes() == original.tobytes()
    with pytest.raises(ValueError, match="incompatible image aspect"):
        composite_notes(png(Image.new("RGB", (101, 101))), context)


@pytest.mark.parametrize("mutate", [
    lambda e: e.update(notes=[]),
    lambda e: e.update(notes=e["notes"] * 7),
    lambda e: e["notes"][0].update(text="x" * 301),
    lambda e: e["notes"][0].update(text=" "),
    lambda e: e["notes"][0].update(kind="unknown"),
    lambda e: e["notes"][0].update(points=[[-.01, 0]]),
    lambda e: e["notes"][0].update(radius=float("inf")),
    lambda e: e["notes"][1].update(points=[[.5, .5]] * 1001),
])
def test_invalid_notes_rejected(mutate):
    edit = notes()
    mutate(edit)
    with pytest.raises(ValueError):
        validate_edit({"image_edit": edit, "input_images": [{"image_id": "image"}]}, "openai_codex_oauth_native")


@pytest.mark.parametrize("retain_reference", [False, True])
def test_native_notes_two_calls_and_saved_result_is_protected(tmp_path, monkeypatch, retain_reference):
    library = tmp_path / "library"
    repo = GenerationJobRepository(library)
    original = Image.new("RGBA", (101, 71), (20, 40, 70, 85))
    source_bytes = png(original)
    seed = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="source"))
    seed = repo.stage_result(seed.id, source_bytes, "source.png", {})
    calls = []

    def collect(self, prompt, **kwargs):
        calls.append(kwargs)
        assert len(kwargs["input_images"]) == 2
        if len(calls) == 2:
            assert "red corner" in prompt and "blue triangle" not in prompt
            assert "original footprint AND requested changed footprint" in prompt
            matte = Image.new("L", original.size)
            ImageDraw.Draw(matte).rectangle((0, 0, 12, 12), fill=255)
            return base64.b64encode(png(matte)).decode(), {}
        assert "red corner" in prompt and "blue triangle" in prompt
        return base64.b64encode(png(Image.new("RGB", original.size, "red"))).decode(), {}

    monkeypatch.setattr(OpenAICodexNativeProvider, "_collect_image", collect)
    job = repo.create_job(GenerationJobCreate(provider="openai_codex_oauth_native", prompt_text="Apply notes", parameters={
        "image_edit": notes(), "input_images": [{"source": "generated", "result_path": seed.result_path}],
    }))
    completed = OpenAICodexNativeProvider().run_job(library, job.id)
    result_bytes = (library / completed.result_path).read_bytes()
    result = Image.open(BytesIO(result_bytes))
    assert result.size == original.size
    assert result.getpixel((100, 70)) == original.getpixel((100, 70))
    options = {"include_reference_images": True} if retain_reference else {}
    accepted = repo.accept_result_as_new_item(completed.id, GenerationJobAcceptAsNewItemRequest(notes="", **options))
    assert accepted.item.id and not accepted.item.notes
    assert len(accepted.item.images) == (2 if retain_reference else 1)
    references = [image for image in accepted.item.images if image.role == "reference_image"]
    assert len(references) == int(retain_reference)
    if retain_reference:
        assert Image.open(library / references[0].original_path).tobytes() == original.tobytes()
    saved = next(image for image in accepted.item.images if image.role != "reference_image")
    assert Image.open(library / saved.original_path).tobytes() == result.tobytes()
    assert len(calls) == 2
    assert (library / seed.result_path).read_bytes() == source_bytes
    assert (library / completed.result_path).read_bytes() == result_bytes


@pytest.mark.parametrize("mode", ["erase", "resize", "cutout"])
def test_native_tool_dispatch(tmp_path, monkeypatch, mode):
    library = tmp_path / "library"
    repo = GenerationJobRepository(library)
    original = Image.new("RGBA", (100, 60), (30, 70, 120, 110))
    source = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="source"))
    source = repo.stage_result(source.id, png(original), "source.png", {})
    edit = {**selection(), "mode": "erase"} if mode == "erase" else {"mode": mode}
    if mode == "resize":
        edit.update(width=70, height=42)
        monkeypatch.setattr(
            "backend.services.openai_image_render._data_url_from_bytes",
            lambda *args, **kwargs: pytest.fail("A local resize must not serialize its snapshot for upload"),
        )
    calls = []

    def collect(self, prompt, **kwargs):
        assert mode != "resize", "Local resize must never call the provider"
        calls.append(prompt)
        if mode == "erase":
            assert "Remove" in prompt and "inpaint" in prompt
            assert len(kwargs["input_images"]) == 2
            output = Image.new("RGB", (50, 50), "red")
        else:
            assert "grayscale foreground alpha matte" in prompt and "Do not redraw" in prompt
            output = Image.new("L", original.size)
            ImageDraw.Draw(output).rectangle((25, 10, 75, 50), fill=255)
        return base64.b64encode(png(output)).decode(), {}

    monkeypatch.setattr(OpenAICodexNativeProvider, "_collect_image", collect)
    job = repo.create_job(GenerationJobCreate(provider="openai_codex_oauth_native", prompt_text="ignored tool instruction", parameters={
        "image_edit": edit, "input_images": [{"source": "generated", "result_path": source.result_path}],
    }))
    result_job = OpenAICodexNativeProvider().run_job(library, job.id)
    result = Image.open(library / result_job.result_path)
    assert len(calls) == (0 if mode == "resize" else 1)
    if mode == "resize":
        assert result.size == (70, 42)
    elif mode == "cutout":
        assert result.convert("RGB").tobytes() == original.convert("RGB").tobytes()
        assert result.getpixel((50, 30))[3] == 110
        assert result.getpixel((0, 0))[3] == 0
    else:
        assert result.size == original.size
        assert result.getpixel((0, 0)) == original.getpixel((0, 0))


def test_erase_mask_matches_square_crop_transform():
    base = Image.new("RGBA", (240, 70), (10, 20, 30, 90))
    clean, guide, context = prepare_erase(png(base), selection(0, 0))
    mask = Image.open(BytesIO(guide))
    assert mask.size == Image.open(BytesIO(clean)).size
    _, alpha, _, _, content_box = context
    restored = mask.crop(content_box)
    assert restored.size == alpha.size
    assert restored.tobytes() == alpha.point(lambda value: 255 if value else 0).tobytes()
    assert mask.getpixel((mask.width-1, mask.height-1)) == 0


@pytest.mark.parametrize("shift", [(0, 0), (3, -2), (-2, 4)])
def test_erase_continues_protected_texture_even_when_model_reframes(shift):
    import random
    rng = random.Random(81)
    clean = Image.frombytes("L", (157, 113), rng.randbytes(157*113)).convert("RGB")
    source = clean.copy()
    ImageDraw.Draw(source).ellipse((72, 50, 84, 62), fill="magenta")
    edit = {**selection(.5, .5, .17), "mode": "erase"}
    _, _, ctx = prepare_erase(png(source), edit)
    _, _, box, side, content = ctx
    expected = Image.new("RGB", (side, side), (128,128,128))
    expected.paste(clean.crop(box), content[:2])
    generated = ImageChops.offset(expected, *shift)
    restored = open_edit_image(composite_selection(png(generated), ctx, erase=True)).convert("RGB")
    assert restored.tobytes() == clean.tobytes()


def test_erase_does_not_align_using_ambiguous_flat_context():
    from backend.services.image_edit import _align_erase_patch
    patch = Image.new("RGB", (100, 80), "silver")
    ref = patch.copy()
    alpha = Image.new("L", patch.size)
    ImageDraw.Draw(alpha).rectangle((39, 28, 61, 52), fill=255)
    ImageDraw.Draw(patch).line((40, 30, 60, 50), fill="black")
    assert _align_erase_patch(patch, ref, alpha) is patch


def pin_edit(points=None):
    return {"mode": "notes", "notes": [{"kind": "pin", "points": [point], "text": "Make the entire moon red"}
                                         for point in (points or [[.35, .5]])]}


def test_pin_radius_optional_and_never_limits_extent():
    edit = pin_edit()
    validate_edit({"image_edit": edit, "input_images": [{"image_id": "source"}]}, "openai_codex_oauth_native")
    source = png(Image.new("RGB", (100, 60)))
    clean, guide, prompt, context = prepare_notes(source, edit)
    edit["notes"][0]["radius"] = 500
    legacy = prepare_notes(source, edit)
    assert (clean, guide, prompt) == legacy[:3]
    assert context[1].getbbox() is None
    assert "named editable surfaces" in prompt and "normalized XY" in prompt


def test_partial_pin_prompts_respect_excluded_surfaces_inside_object_footprint():
    edit = pin_edit()
    edit["notes"][0]["text"] = "Recolor the outer panel and grip red; preserve the inset."
    _, _, prompt, context = prepare_notes(png(Image.new("RGB", (100, 70))), edit)
    for instruction in (prompt, prepare_pin_matte(context)):
        assert "named editable surfaces" in instruction
        assert "whole-object silhouette" in instruction
        assert "holes" in instruction
        assert edit["notes"][0]["text"] in instruction
    # A model-proposed shift is not permission to edit the original background.
    matte_prompt = prepare_pin_matte(context)
    assert "FIRST (original) image as the exact coordinate grid" in matte_prompt
    assert "Only include a new footprint when the instruction explicitly moves or reshapes" in matte_prompt


@pytest.mark.parametrize("instruction", [
    "Recolor the outer panel and grip red; preserve the inset.",
    "Make the panel red",
    "Make the entire object red but preserve the inset",
    "Make it red; keep the inset unchanged",
    "Make it red but keep the inset unchanged",
    "Make the entire outer panel red except the inset",
    "Make it red while preserving the inner surface",
    "Make the object exterior red",
    "Make the whole exterior red",
    "Make the entire panel red",
])
def test_partial_pin_scope_never_expands_into_touching_same_color_parts_or_holes(instruction):
    original = Image.new("RGBA", (120, 80), "navy")
    ImageDraw.Draw(original).rectangle((20, 15, 80, 60), fill="yellow")
    # Same-color inset and adjacent part are deliberately indistinguishable by color.
    scope = Image.new("L", original.size)
    draw = ImageDraw.Draw(scope)
    draw.rectangle((20, 15, 70, 60), fill=255)
    draw.rectangle((40, 30, 50, 40), fill=0)
    proposed = original.copy()
    ImageDraw.Draw(proposed).rectangle((20, 15, 80, 60), fill="red")
    edit = pin_edit([[.25, .5]])
    edit["notes"][0]["text"] = instruction
    context = prepare_notes(png(original), edit)[3]
    before = context[0].tobytes()
    result = open_edit_image(composite_notes(png(proposed), context, png(scope)))
    for y in range(original.height):
        for x in range(original.width):
            expected = proposed if scope.getpixel((x, y)) else original
            assert result.getpixel((x, y)) == expected.getpixel((x, y))
    assert result.getpixel((30, 40)) != original.getpixel((30, 40))
    assert context[0].tobytes() == before


def test_broader_authorized_surface_matte_changes_more_without_filling_holes():
    original = Image.new("RGBA", (120, 80), "yellow")
    proposed = Image.new("RGBA", original.size, "red")
    edit = pin_edit([[.25, .5]])
    edit["notes"][0]["text"] = "Recolor the panel and grip red; preserve the inset."
    narrow = Image.new("L", original.size)
    ImageDraw.Draw(narrow).rectangle((20, 15, 55, 60), fill=255)
    broad = narrow.copy()
    ImageDraw.Draw(broad).rectangle((55, 30, 80, 45), fill=255)
    for scope in (narrow, broad):
        ImageDraw.Draw(scope).rectangle((35, 30, 45, 40), fill=0)
    context = prepare_notes(png(original), edit)[3]
    results = [open_edit_image(composite_notes(png(proposed), context, png(scope))) for scope in (narrow, broad)]
    assert results[0].getpixel((70, 35)) == original.getpixel((70, 35))
    assert results[1].getpixel((70, 35)) == proposed.getpixel((70, 35))
    for result in results:
        assert result.getpixel((40, 35)) == original.getpixel((40, 35))
        assert result.getpixel((30, 35)) == proposed.getpixel((30, 35))


def test_named_surface_recovery_never_borrows_a_thin_one_sided_same_color_strip():
    original = Image.new("RGBA", (120, 80), "navy")
    ImageDraw.Draw(original).rectangle((20, 15, 80, 60), fill="yellow")
    proposed = original.copy()
    ImageDraw.Draw(proposed).rectangle((20, 15, 80, 60), fill="red")
    scope = Image.new("L", original.size)
    ImageDraw.Draw(scope).rectangle((20, 15, 78, 60), fill=255)
    edit = pin_edit([[.25, .5]])
    edit["notes"][0]["text"] = "Make the entire panel red"
    result = open_edit_image(composite_notes(png(proposed), prepare_notes(png(original), edit)[3], png(scope)))
    assert result.getpixel((78, 35)) == proposed.getpixel((78, 35))
    assert result.getpixel((79, 35)) == original.getpixel((79, 35))
    assert result.getpixel((80, 35)) == original.getpixel((80, 35))


def test_named_whole_target_recovers_a_near_congruent_translated_uniform_silhouette():
    original = Image.new("RGBA", (100, 80), "navy")
    ImageDraw.Draw(original).rectangle((20, 15, 60, 55), fill="yellow")
    proposed = original.copy()
    ImageDraw.Draw(proposed).rectangle((20, 15, 60, 55), fill="red")
    scope = Image.new("L", original.size)
    ImageDraw.Draw(scope).rectangle((21, 15, 61, 55), fill=255)
    edit = pin_edit([[.4, .4]])
    result = open_edit_image(composite_notes(png(proposed), prepare_notes(png(original), edit)[3], png(scope)))
    assert result.tobytes() == proposed.tobytes()


def test_whole_target_edge_recovery_never_fills_matte_holes():
    original = Image.new("RGBA", (120, 80), "navy")
    ImageDraw.Draw(original).rectangle((20, 15, 80, 60), fill="yellow")
    proposed = original.copy()
    ImageDraw.Draw(proposed).rectangle((20, 15, 80, 60), fill="red")
    scope = Image.new("L", original.size)
    ImageDraw.Draw(scope).rectangle((21, 16, 79, 59), fill=255)
    ImageDraw.Draw(scope).rectangle((40, 30, 50, 40), fill=0)
    context = prepare_notes(png(original), pin_edit([[.25, .5]]))[3]
    result = open_edit_image(composite_notes(png(proposed), context, png(scope)))
    assert result.getpixel((20, 15)) == proposed.getpixel((20, 15))
    for y in range(30, 41):
        for x in range(40, 51):
            assert result.getpixel((x, y)) == original.getpixel((x, y))


@pytest.mark.parametrize("instruction", ["Make it red", "Recolor the panel red; preserve the inset."])
def test_pin_refinement_never_overwrites_separately_marked_provider_edit(instruction):
    original = Image.new("RGBA", (120, 80), "navy")
    ImageDraw.Draw(original).rectangle((20, 15, 80, 60), fill="yellow")
    proposed = original.copy()
    ImageDraw.Draw(proposed).rectangle((20, 15, 80, 60), fill="red")
    proposed.putpixel((45, 35), (0, 0, 255, 255))
    scope = Image.new("L", original.size)
    ImageDraw.Draw(scope).rectangle((21, 16, 79, 59), fill=255)
    scope.putpixel((45, 35), 0)
    edit = pin_edit([[.25, .5]])
    edit["notes"][0]["text"] = instruction
    edit["notes"].append({"kind": "mark", "points": [[45/119, 35/79]], "radius": .001, "text": "Make the inset blue"})
    context = prepare_notes(png(original), edit)[3]
    result = open_edit_image(composite_notes(png(proposed), context, png(scope)))
    assert result.getpixel((45, 35)) == proposed.getpixel((45, 35))
    assert result.getpixel((30, 35)) == proposed.getpixel((30, 35))
    assert result.getpixel((0, 0)) == original.getpixel((0, 0))


@pytest.mark.parametrize("instruction", ["Make the entire moon red", "成個月亮改紅色"])
@pytest.mark.parametrize("antialiased", [False, True])
def test_semantic_flat_object_refinement_covers_whole_moon_without_rim_or_other_object_drift(antialiased, instruction):
    original = Image.new("RGBA", (140, 90), (12, 30, 60, 255))
    draw = ImageDraw.Draw(original)
    draw.ellipse((20, 15, 78, 75), fill="yellow")
    draw.ellipse((105, 20, 130, 45), fill="yellow")
    edited = original.copy()
    ImageDraw.Draw(edited).ellipse((20, 15, 78, 75), fill="red")
    if antialiased:
        original.putpixel((19, 45), (134, 142, 30, 255))
        edited.putpixel((19, 45), (134, 15, 30, 255))
    edited.putpixel((0, 0), (1, 2, 3, 255))  # Provider background drift is discarded.
    matte = Image.new("L", original.size)
    ImageDraw.Draw(matte).ellipse((22, 17, 76, 73), fill=255)  # Slightly undersized model matte.
    edit = pin_edit()
    edit["notes"][0]["text"] = instruction
    _, _, _, context = prepare_notes(png(original), edit)
    result = open_edit_image(composite_notes(png(edited), context, png(matte)))
    for y in range(original.height):
        for x in range(original.width):
            selected = (original.getpixel((x, y))[:3] == (255, 255, 0) and x < 90) or (antialiased and (x, y) == (19, 45))
            expected = edited.getpixel((x, y)) if selected else original.getpixel((x, y))
            if antialiased and (x, y) == (19, 45):
                assert max(abs(a-b) for a,b in zip(result.getpixel((x,y)), expected)) <= 1
            else:
                assert result.getpixel((x, y)) == expected


@pytest.mark.parametrize("instruction,pin_alpha", [
    ("Replace the moon with an opaque disk",255),
    ("Make the entire moon red",90),
    ("Make the moon slightly greener",90),
    ("Turn the moon translucent red",255),
    ("把月亮改成半透明紅色",255),
    ("Recolor the moon red; keep the shape but remove the handle",255),
])
def test_pins_and_marks_union_preserves_hard_mark_bounds_and_changed_footprint(instruction, pin_alpha):
    original = Image.new("RGBA", (100, 70), (20, 40, 70, 90))
    edit = pin_edit([[.25, .5]])
    edit["notes"][0]["text"] = instruction
    edit["notes"].append({"kind": "mark", "radius": .02, "points": [[.8, .5]], "text": "Blue spot"})
    _, _, _, context = prepare_notes(png(original), edit)
    matte = Image.new("L", original.size)
    ImageDraw.Draw(matte).rectangle((10, 20, 40, 50), fill=255)
    output = open_edit_image(composite_notes(png(Image.new("RGBA", original.size, "red")), context, png(matte)))
    for y in range(original.height):
        for x in range(original.width):
            if context[1].getpixel((x,y)):
                expected = (255,0,0,255)
            elif matte.getpixel((x,y)):
                expected = (255,0,0,pin_alpha)
            else:
                expected = original.getpixel((x,y))
            assert output.getpixel((x,y)) == expected


@pytest.mark.parametrize("kind", ["missing", "empty", "full", "color", "aspect", "uncovered"])
def test_ambiguous_semantic_matte_fails_closed(kind):
    original = Image.new("RGBA", (100, 70), "navy")
    _, _, _, context = prepare_notes(png(original), pin_edit())
    matte = Image.new("L", original.size)
    if kind == "full":
        matte.paste(255, (0, 0, 100, 70))
    elif kind == "color":
        matte = Image.new("RGB", original.size, "red")
    elif kind == "aspect":
        matte = Image.new("L", (100, 100))
    elif kind == "uncovered":
        ImageDraw.Draw(matte).rectangle((70, 20, 90, 50), fill=255)
    with pytest.raises(ValueError):
        composite_notes(png(Image.new("RGB", original.size, "red")), context, None if kind == "missing" else png(matte))
    assert context[0].tobytes() == original.tobytes()


def test_mark_only_native_notes_needs_one_request(tmp_path, monkeypatch):
    library = tmp_path / "library"
    repo = GenerationJobRepository(library)
    source = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="source"))
    source = repo.stage_result(source.id, png(Image.new("RGB", (100, 70), "navy")), "source.png", {})
    calls = []
    def collect(self, prompt, **kwargs):
        calls.append(prompt)
        return base64.b64encode(png(Image.new("RGB", (100, 70), "red"))).decode(), {}
    monkeypatch.setattr(OpenAICodexNativeProvider, "_collect_image", collect)
    job = repo.create_job(GenerationJobCreate(provider="openai_codex_oauth_native", prompt_text="notes", parameters={
        "image_edit": {"mode": "notes", "notes": [notes()["notes"][1]]},
        "input_images": [{"source": "generated", "result_path": source.result_path}],
    }))
    assert OpenAICodexNativeProvider().run_job(library, job.id).status == "succeeded"
    assert len(calls) == 1


def test_multiple_pins_keep_original_and_changed_footprints_without_exposing_background():
    original = Image.new("RGBA", (100, 70), "navy")
    edited = Image.new("RGBA", original.size, "red")
    matte = Image.new("L", original.size)
    draw = ImageDraw.Draw(matte)
    draw.rectangle((10, 20, 30, 50), fill=255)
    draw.rectangle((60, 10, 90, 50), fill=255)  # Includes the requested enlarged footprint.
    _, _, _, context = prepare_notes(png(original), pin_edit([[.2, .5], [.7, .5]]))
    result = open_edit_image(composite_notes(png(edited), context, png(matte)))
    assert result.getpixel((85, 20)) == edited.getpixel((85, 20))
    assert result.getpixel((20, 35)) == edited.getpixel((20, 35))
    assert result.getpixel((50, 35)) == original.getpixel((50, 35))


def test_native_invalid_semantic_matte_fails_without_retry_or_result(tmp_path, monkeypatch):
    library = tmp_path / "library"
    repo = GenerationJobRepository(library)
    source = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="source"))
    source_bytes = png(Image.new("RGB", (100, 70), "navy"))
    source = repo.stage_result(source.id, source_bytes, "source.png", {})
    calls = []
    def collect(self, prompt, **kwargs):
        calls.append(prompt)
        return base64.b64encode(png(Image.new("RGB", (100, 70), "red" if len(calls) == 1 else "white"))).decode(), {}
    monkeypatch.setattr(OpenAICodexNativeProvider, "_collect_image", collect)
    job = repo.create_job(GenerationJobCreate(provider="openai_codex_oauth_native", prompt_text="notes", parameters={
        "image_edit": pin_edit(), "input_images": [{"source": "generated", "result_path": source.result_path}],
    }))
    with pytest.raises(CodexNativeAuthError, match="ambiguous"):
        OpenAICodexNativeProvider().run_job(library, job.id)
    assert len(calls) == 2
    assert repo.get_job(job.id).status == "failed"
    assert not repo.get_job(job.id).result_path
    assert (library / source.result_path).read_bytes() == source_bytes


@pytest.mark.parametrize("instruction", ["Recolor the object red; keep its shape, position and size unchanged.", "成個改紅", "make it red"])
def test_preserved_geometry_recolor_transfers_aa_on_patterned_background_not_shifted_model_pixels(instruction):
    original = Image.new("RGBA", (100, 70))
    for y in range(70):
        for x in range(100):
            original.putpixel((x, y), (20+(x % 3)*5, 40+(y % 4)*3, 80, 255))
    foreground, target = (220, 190, 130), (240, 5, 10)
    draw = ImageDraw.Draw(original)
    draw.rectangle((20, 15, 50, 50), fill=(*foreground, 255))
    draw.rectangle((80, 30, 90, 40), fill=(*foreground, 255))
    expected = original.copy()
    ImageDraw.Draw(expected).rectangle((20, 15, 50, 50), fill=(*target, 255))
    for y, coverage in [(20, .25), (30, .5), (40, .75)]:
        background = original.getpixel((19, y))[:3]
        pixel = tuple(round(bg+coverage*(color-bg)) for bg, color in zip(background, foreground))
        original.putpixel((19, y), (*pixel, 255))
        # Quantization is retained while only the object's color contribution changes.
        expected.putpixel((19, y), (*tuple(round(value+coverage*(new-old)) for value,new,old in zip(pixel,target,foreground)), 255))
    proposed = Image.new("RGBA", original.size, (70, 90, 120, 255))
    ImageDraw.Draw(proposed).rectangle((22, 17, 52, 52), fill=(*target, 255))
    edit = pin_edit([[.35, .45]])
    edit["notes"][0]["text"] = instruction
    context = prepare_notes(png(original), edit)[3]
    matte = Image.new("L", original.size)
    ImageDraw.Draw(matte).rectangle((21, 16, 51, 51), fill=255)
    result = open_edit_image(composite_notes(png(proposed), context, png(matte)))
    # Integer color quantization can change the inferred fractional coverage by one level.
    for y in range(70):
        for x in range(100):
            got, want = result.getpixel((x,y)), expected.getpixel((x,y))
            assert max(abs(a-b) for a,b in zip(got,want)) <= (1 if x == 19 and y in (20,30,40) else 0)


@pytest.mark.parametrize("textured", [False, True])
def test_per_pin_component_refinement_handles_flat_and_textured_objects(textured):
    original = Image.new("RGBA", (120, 80), "navy")
    ImageDraw.Draw(original).rectangle((10, 20, 40, 60), fill="yellow")
    ImageDraw.Draw(original).rectangle((70, 20, 100, 60), fill="yellow")
    if textured:
        for y in range(25, 55):
            original.putpixel((80,y), (100,y,30,255))
    edited = Image.new("RGBA", original.size, "green")
    ImageDraw.Draw(edited).rectangle((10, 20, 40, 60), fill="red")
    ImageDraw.Draw(edited).rectangle((70, 20, 100, 60), fill="red")
    matte = Image.new("L", original.size)
    draw = ImageDraw.Draw(matte)
    draw.rectangle((11, 21, 39, 59), fill=255)
    draw.rectangle((71, 21, 99, 59), fill=255)
    context = prepare_notes(png(original), pin_edit([[.2,.5],[.75,.5]]))[3]
    result = open_edit_image(composite_notes(png(edited), context, png(matte)))
    assert result.getpixel((10,20)) == (255,0,0,255)  # Flat object's full boundary is recovered.
    assert result.getpixel((110,2)) == original.getpixel((110,2))
    assert result.getpixel((75,35)) == (255,0,0,255)  # Textured object's matte fallback still works.
    assert result.getpixel((50,35)) == original.getpixel((50,35))


def test_near_full_and_noisy_semantic_mattes_fail_closed():
    original = Image.new("RGBA", (100, 70), "navy")
    context = prepare_notes(png(original), pin_edit())[3]
    matte = Image.new("L", original.size, 255)
    matte.putpixel((0,0),0)
    with pytest.raises(ValueError, match="near-full"):
        composite_notes(png(original), context, png(matte))
    for y in range(70):
        for x in range(100):
            matte.putpixel((x,y),255 if (x+y)%2 else 0)
    with pytest.raises(ValueError, match="noisy"):
        composite_notes(png(original), context, png(matte))


def test_sparse_near_neutral_provider_matte_noise_is_accepted_but_color_photo_is_not():
    original = Image.new("RGBA", (100,70),"navy")
    context = prepare_notes(png(original),pin_edit())[3]
    matte = Image.new("RGB",original.size)
    ImageDraw.Draw(matte).rectangle((10,20,50,50),fill="white")
    matte.putpixel((0,0),(12,0,0))
    composite_notes(png(original),context,png(matte))
    ImageDraw.Draw(matte).rectangle((0,0,5,5),fill=(30,0,0))
    with pytest.raises(ValueError,match="grayscale"):
        composite_notes(png(original),context,png(matte))


def test_underexposed_bimodal_matte_is_normalized_without_exposing_protected_surfaces():
    original = Image.new("RGBA", (120, 80), "navy")
    proposed = Image.new("RGBA", original.size, "red")
    matte = Image.new("L", original.size, 1)
    ImageDraw.Draw(matte).rectangle((20, 15, 80, 60), fill=145)
    ImageDraw.Draw(matte).rectangle((40, 30, 50, 40), fill=1)
    edit = pin_edit([[.25, .5]])
    edit["notes"][0]["text"] = "Recolor only the outer panel red; preserve the inset."
    context = prepare_notes(png(original), edit)[3]
    result = open_edit_image(composite_notes(png(proposed), context, png(matte)))
    assert result.getpixel((30, 40)) == proposed.getpixel((30, 40))
    assert result.getpixel((45, 35)) == original.getpixel((45, 35))
    assert result.getpixel((0, 0)) == original.getpixel((0, 0))


@pytest.mark.parametrize("kind", ["constant", "low", "continuous", "noisy"])
def test_uncertain_underexposed_mattes_fail_closed(kind):
    original = Image.new("RGBA", (120, 80), "navy")
    matte = Image.new("L", original.size, 1)
    if kind == "constant":
        matte.paste(145, (0, 0, 120, 80))
    elif kind == "low":
        ImageDraw.Draw(matte).rectangle((20, 15, 80, 60), fill=60)
    elif kind == "continuous":
        for x in range(20, 81):
            ImageDraw.Draw(matte).line((x, 15, x, 60), fill=96+(x-20)*2)
    else:
        for y in range(80):
            for x in range(120):
                matte.putpixel((x, y), 145 if (x+y)%2 else 1)
    context = prepare_notes(png(original), pin_edit([[.25, .5]]))[3]
    with pytest.raises(ValueError):
        composite_notes(png(original), context, png(matte))
    assert context[0].tobytes() == original.tobytes()


@pytest.mark.parametrize("level", [145, 255])
def test_uncertain_surface_boundary_recovers_recolor_but_not_brightness_only_drift(level):
    original = Image.new("RGBA", (120, 80), (180, 180, 180, 255))
    proposed = original.copy()
    ImageDraw.Draw(proposed).rectangle((20, 15, 79, 60), fill=(180, 60, 60, 255))
    ImageDraw.Draw(proposed).line((80, 15, 80, 60), fill=(190, 190, 190, 255))
    matte = Image.new("L", original.size, 1)
    ImageDraw.Draw(matte).rectangle((20, 15, 80, 60), fill=level)
    edit = pin_edit([[.25, .5]])
    edit["notes"][0]["text"] = "Recolor the panel red; preserve the inner surface."
    result = open_edit_image(composite_notes(png(proposed), prepare_notes(png(original), edit)[3], png(matte)))
    assert result.getpixel((20, 35)) == proposed.getpixel((20, 35))
    assert result.getpixel((30, 35)) == proposed.getpixel((30, 35))
    assert result.getpixel((80, 35)) == original.getpixel((80, 35))


def test_light_edge_recolor_requires_local_surface_evidence_inside_permission():
    original = Image.new("RGBA", (160, 110), (34, 50, 90, 255))
    proposed = original.copy()
    matte = Image.new("L", original.size, 1)
    ImageDraw.Draw(matte).rectangle((20, 15, 120, 90), fill=250)
    # A printed panel with a saturated centre and a lighter band of the same ink.
    for x in range(20, 121):
        pale = x < 35
        before, after = ((174, 128, 127), (125, 156, 127)) if pale else ((205, 70, 68), (66, 180, 74))
        ImageDraw.Draw(original).line((x, 15, x, 90), fill=before)
        ImageDraw.Draw(proposed).line((x, 15, x, 90), fill=after)
    # Unrelated neutral material with a mild colour cast at the boundary.
    ImageDraw.Draw(original).line((120, 15, 120, 90), fill=(152, 153, 154))
    ImageDraw.Draw(proposed).line((120, 15, 120, 90), fill=(139, 166, 154))
    ImageDraw.Draw(proposed).line((19, 15, 19, 90), fill=(95, 140, 110))
    edit = pin_edit([[.55, .5]])
    edit["notes"][0]["text"] = "Change the panel colour, keeping the inset unchanged."
    result = open_edit_image(composite_notes(png(proposed), prepare_notes(png(original),edit)[3],png(matte)))
    assert result.getpixel((20,50)) == proposed.getpixel((20,50))
    assert result.getpixel((120,50)) == original.getpixel((120,50))
    assert result.getpixel((19,50)) == original.getpixel((19,50))


def test_antialiased_boundary_is_a_mix_of_the_same_backdrop_and_edited_surface():
    old, new, backdrop = (45,76,209), (199,135,38), (179,177,175)
    original = Image.new("RGB",(180,120),backdrop)
    proposed = original.copy()
    matte = Image.new("L",original.size,1)
    ImageDraw.Draw(matte).rectangle((30,20,139,90),fill=252)
    for x in range(30,140):
        coverage = .32 if x == 30 else 1.
        for img,paint in [(original,old),(proposed,new)]:
            col=tuple(round(a*coverage+b*(1-coverage)) for a,b in zip(paint,backdrop))
            ImageDraw.Draw(img).line((x,20,x,90),fill=col)
    # Same candidate colour in an explicitly excluded gap cannot authorize a change.
    ImageDraw.Draw(matte).rectangle((80,42,89,58),fill=0)
    edit = pin_edit([[.35,.5]])
    edit["notes"][0]["text"] = "Recolour the surface but keep the opening."
    result = open_edit_image(composite_notes(png(proposed),prepare_notes(png(original),edit)[3],png(matte))).convert("RGB")
    assert result.getpixel((30,50)) == proposed.getpixel((30,50))
    assert result.getpixel((84,50)) == original.getpixel((84,50))
    assert result.getpixel((29,50)) == original.getpixel((29,50))


def test_uncertain_surface_too_thin_for_safe_interior_fails_closed():
    original = Image.new("RGBA", (120, 80), "navy")
    matte = Image.new("L", original.size, 1)
    ImageDraw.Draw(matte).line((20, 40, 80, 40), fill=145)
    edit = pin_edit([[.25, .5]])
    edit["notes"][0]["text"] = "Recolor the thin panel red"
    with pytest.raises(ValueError, match="boundary is uncertain"):
        composite_notes(png(original), prepare_notes(png(original), edit)[3], png(matte))


@pytest.mark.parametrize("target,matte_shift,edit_shift", [
    ((185, 57, 69), 3, 2), ((50, 95, 180), 1, 1),
])
def test_recolour_preserves_background_hole_and_neighbour_when_provider_edges_shift(target, matte_shift, edit_shift):
    size, scale = (360, 280), 4
    background, enamel = (212, 203, 188), (35, 145, 155)
    silhouette = Image.new("L", tuple(n*scale for n in size))
    draw = ImageDraw.Draw(silhouette)
    for bbox, value in [((54,34,270,248),255), ((188,84,294,194),255), ((219,107,274,171),0)]:
        draw.ellipse(tuple(n*scale for n in bbox), fill=value)
    coverage = silhouette.resize(size, Image.Resampling.LANCZOS)
    neighbour = (285, 50, 327, 236)
    def render(tint, alpha):
        return Image.composite(Image.new("RGB",size,tint), Image.new("RGB",size,background), alpha)
    source = render(enamel,coverage)
    source.paste(enamel,neighbour)
    proposal = render(target,ImageChops.offset(coverage,edit_shift,0))
    proposal.paste(tuple(v+3 for v in enamel),neighbour)  # incidental provider lighting shift
    matte = ImageChops.offset(coverage.point(lambda v:255 if v>=128 else 0),matte_shift,0)
    edit = pin_edit([[140/359,170/279]])
    edit["notes"][0]["text"] = "Recolor the enamel blue." if target[2]>target[0] else "Recolor the enamel red."
    result = open_edit_image(composite_notes(png(proposal),prepare_notes(png(source),edit)[3],
                                              png(matte.filter(ImageFilter.GaussianBlur(.65))))).convert("RGB")
    protected = coverage.point(lambda v:255 if v==0 else 0)
    protected.paste(255,neighbour)
    assert Image.composite(ImageChops.difference(source,result),Image.new("RGB",size),protected).getbbox() is None
    assert result.getpixel((140,170)) == target


@pytest.mark.parametrize("target",[(185,57,69),(45,145,155)])
def test_recolour_changes_rgb_not_alpha_even_when_provider_shifts_transparent_edges(target):
    size = (150,110)
    alpha = Image.new("L",size)
    ImageDraw.Draw(alpha).ellipse((20,16,125,95),fill=220)
    alpha = alpha.filter(ImageFilter.GaussianBlur(1.2))
    source = Image.new("RGBA",size,(35,145,155,0))
    source.putalpha(alpha)
    proposal = Image.new("RGBA",size,target+(255,))
    proposal.putalpha(ImageChops.offset(alpha,1,0))
    matte = ImageChops.offset(alpha.point(lambda v:255 if v>=100 else 0),1,0).filter(ImageFilter.GaussianBlur(.8))
    edit = pin_edit([[.45,.5]])
    edit["notes"][0]["text"] = "Make the cup slightly greener" if target[0]==45 else "Make the cup red"
    result = open_edit_image(composite_notes(png(proposal),prepare_notes(png(source),edit)[3],png(matte)))
    assert result.getchannel("A").tobytes() == alpha.tobytes()
    diff = ImageChops.difference(source.convert("RGB"),result.convert("RGB"))
    hidden = alpha.point(lambda v:0 if v else 255)
    assert Image.composite(diff,Image.new("RGB",size),hidden).getbbox() is None
    assert result.getpixel((68,55))[:3] == target


def test_recolor_with_a_resize_clause_retains_provider_geometry_in_both_languages():
    source = Image.new("RGB",(100,80),"navy")
    ImageDraw.Draw(source).rectangle((30,20,70,60),fill="yellow")
    proposal = source.copy()
    ImageDraw.Draw(proposal).rectangle((25,15,75,65),fill="red")
    matte = Image.new("L",source.size)
    ImageDraw.Draw(matte).rectangle((25,15,75,65),fill=255)
    matte_bytes = png(matte.filter(ImageFilter.GaussianBlur(.65)))
    for instruction in ("Make the moon bigger and red","把月亮變大後改成紅色","先把月亮变小再改成红色"):
        edit = pin_edit([[.5,.5]])
        edit["notes"][0]["text"] = instruction
        out = open_edit_image(composite_notes(png(proposal),prepare_notes(png(source),edit)[3],matte_bytes))
        assert out.getpixel((26,40))[:3] == (255,0,0), instruction


@pytest.mark.parametrize("soft,thick,accepted", [(True, False, True), (False, False, False), (True, True, False)])
def test_only_tiny_soft_boundary_orphans_without_confident_interior_are_discarded(soft, thick, accepted):
    original = Image.new("RGBA", (600, 400), "navy")
    matte = Image.new("L", original.size, 1 if soft else 0)
    draw = ImageDraw.Draw(matte)
    draw.rectangle((100, 80, 400, 300), fill=145 if soft else 255)
    draw.rectangle((450, 50, 464, 52 if thick else 50), fill=145 if soft else 255)
    edit = pin_edit([[.4, .5]])
    edit["notes"][0]["text"] = "Recolor the panel red"
    context = prepare_notes(png(original), edit)[3]
    if accepted:
        result = open_edit_image(composite_notes(png(original), context, png(matte)))
        assert result.tobytes() == original.tobytes()
    else:
        with pytest.raises(ValueError, match="unanchored"):
            composite_notes(png(original), context, png(matte))


@pytest.mark.parametrize("instruction", ["make it red", "Recolor with a glossy gradient", "成個改紅，增加光澤和紋理"])
def test_proposed_gradient_or_gloss_is_never_flattened(instruction):
    original = Image.new("RGBA", (100,70),"navy")
    ImageDraw.Draw(original).rectangle((20,15,60,55),fill="yellow")
    proposed = original.copy()
    for y in range(15,56):
        for x in range(20,61):
            proposed.putpixel((x,y),(240,(y-15)*3,20,255))
    matte = Image.new("L",original.size)
    ImageDraw.Draw(matte).rectangle((20,15,60,55),fill=255)
    edit = pin_edit([[.4,.5]])
    edit["notes"][0]["text"] = instruction
    result = open_edit_image(composite_notes(png(proposed),prepare_notes(png(original),edit)[3],png(matte)))
    assert result.getpixel((40,20)) == proposed.getpixel((40,20))
    assert result.getpixel((40,50)) == proposed.getpixel((40,50))
    assert result.getpixel((40,20)) != result.getpixel((40,50))


def test_recolor_and_enlargement_preserves_requested_changed_footprint():
    original = Image.new("RGBA", (100,70),"navy")
    ImageDraw.Draw(original).rectangle((20,20,50,50),fill="yellow")
    proposed = Image.new("RGBA",original.size,"navy")
    ImageDraw.Draw(proposed).rectangle((18,18,52,52),fill="red")
    matte = Image.new("L",original.size)
    ImageDraw.Draw(matte).rectangle((18,18,52,52),fill=255)
    edit = pin_edit([[.35,.5]])
    edit["notes"][0]["text"] = "Make the moon red and a little bigger"
    result = open_edit_image(composite_notes(png(proposed),prepare_notes(png(original),edit)[3],png(matte)))
    assert result.tobytes() == proposed.tobytes()


@pytest.mark.parametrize("instruction", ["Move this object to the right and make it red", "Shift the yellow object to the right", "Make it red"])
def test_disconnected_matte_region_fails_closed_without_language_gating(instruction):
    original = Image.new("RGBA",(100,70),"navy")
    ImageDraw.Draw(original).rectangle((10,20,30,50),fill="yellow")
    proposed = Image.new("RGBA",original.size,"navy")
    ImageDraw.Draw(proposed).rectangle((70,20,90,50),fill="red")
    matte = Image.new("L",original.size)
    ImageDraw.Draw(matte).rectangle((10,20,30,50),fill=255)
    ImageDraw.Draw(matte).rectangle((70,20,90,50),fill=255)
    edit = pin_edit([[.2,.5]])
    edit["notes"][0]["text"] = instruction
    context = prepare_notes(png(original),edit)[3]
    before = context[0].tobytes()
    with pytest.raises(ValueError,match="mark a region covering both"):
        composite_notes(png(proposed),context,png(matte))
    assert context[0].tobytes() == before


def test_negligible_orphan_noise_is_removed_and_mark_covered_region_is_permitted():
    original = Image.new("RGBA",(100,70),"navy")
    proposed = Image.new("RGBA",original.size,"red")
    matte = Image.new("L",original.size)
    draw = ImageDraw.Draw(matte)
    draw.rectangle((10,20,30,50),fill=255)
    draw.point((90,5),fill=255)
    edit = pin_edit([[.2,.5]])
    result = open_edit_image(composite_notes(png(proposed),prepare_notes(png(original),edit)[3],png(matte)))
    assert result.getpixel((90,5)) == original.getpixel((90,5))
    draw.rectangle((70,20,90,50),fill=255)
    edit["notes"].append({"kind":"mark","points":[[.69,.27],[.92,.27],[.92,.75],[.69,.75]],"radius":.01,"text":"Edit this region"})
    result = open_edit_image(composite_notes(png(proposed),prepare_notes(png(original),edit)[3],png(matte)))
    assert result.getpixel((80,35)) == proposed.getpixel((80,35))
    assert result.getpixel((90,5)) == original.getpixel((90,5))
