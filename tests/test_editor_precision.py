"""Editor regressions using synthetic frames and an offline image provider."""
import base64
from io import BytesIO

import pytest
from PIL import Image, ImageChops, ImageDraw, ImageFilter

from backend.schemas import GenerationJobCreate
from backend.services.generation_jobs import GenerationJobConflict, GenerationJobRepository
from backend.services.image_edit import (
    composite_notes, composite_selection, open_edit_image, prepare_erase, prepare_notes, validate_edit,
)
from backend.services.openai_image_render import render_image

NATIVE = "openai_codex_oauth_native"


def encode(image, fmt="PNG", **options):
    data = BytesIO()
    image.save(data, format=fmt, **options)
    return data.getvalue()


def pin(x=.45, y=.5, text="Repaint the panel red"):
    return {"kind": "pin", "text": text, "points": [[x, y]]}


def notes(*parts):
    return {"mode": "notes", "notes": list(parts)}


def create_job(repo, data, edit):
    source = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="source"))
    source = repo.stage_result(source.id, data, "test.jpg" if data.startswith(b"\xff") else "test.png")
    return repo.create_job(GenerationJobCreate(provider=NATIVE, mode="image_edit", prompt_text="Change the light", parameters={
        "image_edit": edit, "input_images": [{"source": "generated", "result_path": source.result_path}],
    }))


def render(root, job, outputs, calls):
    def collect(prompt, **options):
        frames = []
        for src in options["input_images"]:
            header, data = src["image_url"].split(",")
            frame = Image.open(BytesIO(base64.b64decode(data)))
            frame.load()
            frames.append((header, frame))
        calls.append((prompt, frames))
        raw = outputs[len(calls)-1]
        if callable(raw):
            raw = raw(frames[0][1])
        return base64.b64encode(raw).decode(), {}
    return render_image(job, root, auth_mode="test", image_model="test", quality="auto",
                        sizes={}, collect_image=collect)


def test_pin_uses_same_oriented_metadata_free_frame_in_both_calls(tmp_path):
    exif = Image.Exif()
    exif[274] = 6
    exif[270] = "private caption"
    source = encode(Image.new("RGB", (80, 120), "orange"), "JPEG", exif=exif)
    proposal = encode(Image.new("RGB", (120, 80), "red"), "JPEG", exif=Image.Exif())
    matte = Image.new("L", (120, 80))
    ImageDraw.Draw(matte).rectangle((20, 20, 80, 60), fill=255)
    job = create_job(GenerationJobRepository(tmp_path), source, notes(pin()))
    calls = []
    result, _ = render(tmp_path, job, [proposal, encode(matte)], calls)
    assert len(calls) == 2
    for _, inputs in calls:
        for mime, frame in inputs:
            assert mime == "data:image/png;base64" and frame.format == "PNG"
            assert not frame.getexif() and not frame.info.get("exif")
            assert frame.size == (120, 80)
    assert calls[0][1][0][1].tobytes() == calls[1][1][0][1].tobytes()
    assert not Image.open(BytesIO(result)).getexif()


@pytest.mark.parametrize("bad", [b"no pixels", encode(Image.new("RGB", (70, 140))), encode(Image.new("RGBA", (140, 70)))],
                         ids=["unreadable", "reframed", "invisible"])
def test_unusable_pin_proposal_never_triggers_a_second_request(tmp_path, bad):
    calls = []
    job = create_job(GenerationJobRepository(tmp_path), encode(Image.new("RGB", (140, 70), "cyan")), notes(pin()))
    with pytest.raises(ValueError):
        render(tmp_path, job, [bad], calls)
    assert len(calls) == 1


@pytest.mark.parametrize("edge", [0, .54, .98])
def test_small_mark_sends_detail_and_preserves_the_exact_source_mask(tmp_path, edge):
    image = Image.new("RGBA", (1250, 810), "navy")
    mark = {"kind": "mark", "points": [[edge, .20], [edge+.02, .22], [edge, .26]],
            "text": "Paint a red symbol", "radius": .006}
    edit = notes(mark)
    mask = prepare_notes(encode(image), edit)[3][1]
    calls = []
    job = create_job(GenerationJobRepository(tmp_path), encode(image), edit)
    output, _ = render(tmp_path, job, [lambda crop: encode(Image.new("RGB", crop.size, "red"))], calls)
    assert len(calls) == 1
    (_, clean), (_, guide) = calls[0][1]
    assert clean.size == guide.size and clean.width == clean.height < 700
    assert ImageChops.difference(clean.convert("RGB"), guide.convert("RGB")).getbbox()
    result = open_edit_image(output)
    assert result.size == image.size
    changed = ImageChops.difference(result, image).getchannel("R").point(lambda v: 255 if v else 0)
    assert changed.tobytes() == mask.tobytes()


def test_erasing_preserves_coverage_and_skips_hidden_rgb():
    base = Image.new("RGBA", (160, 128), (76, 200, 33, 90))
    base.putpixel((80, 60), (255, 0, 255, 0))
    edit = {"mode": "erase", "strokes": [{"radius": .15, "points": [[.5, .5]]}]}
    raw, _, ctx = prepare_erase(encode(base), edit)
    assert (255, 0, 255, 0) not in {color for _, color in open_edit_image(raw).getcolors()}
    result = open_edit_image(composite_selection(encode(Image.new("RGB", (256, 256), "red")), ctx, erase=True))
    assert result.getchannel("A").tobytes() == base.getchannel("A").tobytes()
    assert result.getpixel((81, 61)) == (255, 0, 0, 90)


def test_two_pins_on_one_recolored_surface_keep_original_opacity():
    base = Image.new("RGBA", (120, 100), (2, 10, 250, 101))
    base.putpixel((58, 51), (255, 0, 255, 0))
    matte = Image.new("L", base.size)
    ImageDraw.Draw(matte).rectangle((20, 25, 100, 75), fill=255)
    _, _, _, ctx = prepare_notes(encode(base), notes(pin(.42, text="Make it red"), pin(.6, text="Change the panel red")))
    result = open_edit_image(composite_notes(encode(Image.new("RGB", base.size, "red")), ctx, encode(matte)))
    assert result.getchannel("A").tobytes() == base.getchannel("A").tobytes()
    assert result.getpixel((58, 51)) == base.getpixel((58, 51))
    assert result.getpixel((50, 50)) == (255, 0, 0, 101)


def test_whole_protection_locks_pixels_without_an_extra_request(tmp_path):
    base = Image.new("RGBA", (180, 100), (30, 60, 210, 220))
    base.putpixel((79, 50), (42, 12, 99, 0))
    edit = {"mode": "whole", "protect": [{"radius": .1, "points": [[.3, .5], [.6, .5]]}]}
    repo = GenerationJobRepository(tmp_path)
    job = create_job(repo, encode(base), edit)
    calls = []
    output, metadata = render(tmp_path, job, [encode(Image.new("RGB", (360, 200), "orange"))], calls)
    assert len(calls) == 1 and metadata["pixel_size"] == "180x100"
    assert calls[0][1][0][1].getpixel((79, 50)) == (0, 0, 0, 0)
    result = open_edit_image(output)
    assert result.crop((53, 41, 107, 60)).tobytes() == base.crop((53, 41, 107, 60)).tobytes()
    assert result.getpixel((10, 10)) == (255, 165, 0, 220)
    with pytest.raises(ValueError, match="aspect"):
        render(tmp_path, job, [encode(Image.new("RGB", (180, 180), "red"))], [])


@pytest.mark.parametrize("fields,ratio", [
    ({"protect": []}, "auto"),
    ({"protect": [{"radius": .2, "points": [[.5, 1.1]]}]}, "auto"),
    ({"protect": [{"radius": .1, "points": [[.5, .5]]}]}, "1:1"),
    ({"protect": True}, "auto"),
])
def test_invalid_protection_never_falls_back_to_an_unbounded_edit(fields, ratio):
    with pytest.raises(ValueError):
        validate_edit({"image_edit": {"mode": "whole", **fields}, "requested_aspect_ratio": ratio,
                       "input_images": [{"image_id": "i"}]}, NATIVE)


@pytest.mark.parametrize("edit", [
    {"mode": "whole"}, notes(pin()), {"mode": "erase", "strokes": [{"radius": .04, "points": [[.1, .8]]}]},
])
def test_edit_detects_changed_snapshot_before_upload(tmp_path, edit):
    job = create_job(GenerationJobRepository(tmp_path), encode(Image.new("RGB", (150, 120), "olive")), edit)
    ref = job.parameters["input_images"][0]
    (tmp_path / ref["result_path"]).write_bytes(encode(Image.new("RGB", (150, 120), "navy")))
    calls = []
    with pytest.raises(GenerationJobConflict):
        render(tmp_path, job, [], calls)
    assert not calls


@pytest.mark.parametrize("case", [
    "pair", "soft_pair", "bilingual", "singular", "unrelated", "wide_gap", "extra", "no_change", "different_finish", "negated", "exclusion",
])
def test_split_surface_requires_explicit_paired_recolor_and_matching_evidence(case):
    base = Image.new("RGB", (210, 140), "navy")
    proposed = base.copy()
    target = Image.new("L", base.size, 1 if case == "soft_pair" else 0)
    start = 112 if case == "wide_gap" else 102
    for i, box in enumerate([(63, 16, 99, 124), (start, 16, start+36, 124)]):
        before = "purple" if case == "unrelated" and i else "gold"
        after = "purple" if case == "different_finish" and i else before if case == "no_change" else "red"
        ImageDraw.Draw(base).rectangle(box, fill=before)
        ImageDraw.Draw(proposed).rectangle(box, fill=after)
        ImageDraw.Draw(target).rectangle(box, fill=255)
    ImageDraw.Draw(target).ellipse((84, 38, 92, 46), fill=0)
    if case == "extra":
        ImageDraw.Draw(target).rectangle((10, 25, 17, 40), fill=255)
    text = {
        "exclusion": "Repaint both panels red. Preserve the right panel.",
        "singular": "Repaint the left panel red",
        "negated": "Repaint only the left panel red. Leave both panels in place.",
        "bilingual": "將兩塊門板改成紅色。保留門柄和中縫。",
    }.get(case, "Repaint both panels red. Preserve the handles and frame.")
    ctx = prepare_notes(encode(base), notes(pin(.39, text=text)))[3]
    if case not in ("pair", "soft_pair", "bilingual"):
        with pytest.raises(ValueError, match="unanchored"):
            composite_notes(encode(proposed), ctx, encode(target))
        return
    result = open_edit_image(composite_notes(encode(proposed), ctx, encode(target)))
    assert result.getpixel((80, 55)) == result.getpixel((115, 77)) == (255, 0, 0, 255)
    for x in range(84, 93):
        for y in range(38, 47):
            if not target.getpixel((x, y)):
                assert result.getpixel((x, y))[:3] == base.getpixel((x, y))
    assert result.getpixel((101, 55))[:3] == base.getpixel((101, 55))
    assert result.getpixel((5, 5))[:3] == base.getpixel((5, 5))


def test_guide_crop_and_matte_use_the_same_downscaled_grid(monkeypatch, tmp_path):
    from backend.services import generation_jobs
    monkeypatch.setattr(generation_jobs, "MAX_API_UPLOAD_BYTES", 128 * 1024)
    image = Image.effect_noise((630, 420), 100).convert("RGB")
    erase = {"mode": "erase", "strokes": [{"radius": .18, "points": [[.5, .5]]}]}
    crop, mask, ctx = prepare_erase(encode(image), erase)
    assert open_edit_image(crop).size == open_edit_image(mask).size
    assert open_edit_image(mask).width < ctx[3]
    calls = []
    job = create_job(GenerationJobRepository(tmp_path), encode(image), notes(pin(.5)))
    matte = Image.new("L", (315, 210))
    ImageDraw.Draw(matte).rectangle((90, 60, 230, 150), fill=255)
    render(tmp_path, job, [encode(Image.new("RGB", matte.size, "red")), encode(matte)], calls)
    grids = {frame.size for _, frames in calls for _, frame in frames}
    assert len(calls) == 2 and len(grids) == 1 and grids.pop()[0] < 630


def test_protection_rectangle_is_bidirectional_and_does_not_reveal_hidden_proposal(tmp_path):
    source = Image.new("RGB", (201, 101), "navy")
    edit = {"mode": "whole", "protect": [{"shape": "box", "radius": .01, "points": [[.8, .65], [.65, .2]]}]}
    job = create_job(GenerationJobRepository(tmp_path), encode(source), edit)
    proposal = Image.new("RGBA", source.size, "orange")
    proposal.putpixel((65, 60), (200, 0, 242, 0))
    out, _ = render(tmp_path, job, [encode(proposal)], [])
    result = open_edit_image(out)
    for point in [(130, 20), (160, 65), (65, 60)]:
        assert result.getpixel(point) == (0, 0, 128, 255)
    assert result.getpixel((110, 60)) == (255, 165, 0, 255)
    edit["protect"][0]["points"] = [[.3, .5]]
    with pytest.raises(ValueError):
        create_job(GenerationJobRepository(tmp_path), encode(source), edit)


def test_partial_erase_proposal_does_not_overwrite_with_invisible_rgb():
    source = Image.new("RGB", (201, 101), "green")
    edit = {"mode": "erase", "strokes": [{"radius": .2, "points": [[.5, .5]]}]}
    clean, _, ctx = prepare_erase(encode(source), edit)
    proposal = Image.new("RGBA", open_edit_image(clean).size, "orange")
    ImageDraw.Draw(proposal).rectangle((42, 42, 53, 53), fill=(230, 35, 250, 0))
    out = open_edit_image(composite_selection(encode(proposal), ctx, erase=True))
    assert out.getpixel((100, 50)) == (0, 128, 0, 255)
    assert out.getpixel((88, 50)) == (255, 165, 0, 255)


def test_soft_pin_on_image_boundary_keeps_the_true_edge():
    base = Image.new("RGB", (156, 92), "yellow")
    target = Image.new("L", base.size, 1)
    ImageDraw.Draw(target).rectangle((0, 0, 80, 59), fill=253)
    ctx = prepare_notes(encode(base), notes(pin(0, 0, "Recolor the surface red")))[3]
    result = open_edit_image(composite_notes(encode(Image.new("RGB", base.size, "red")), ctx, encode(target)))
    assert result.getpixel((0, 0)) == (255, 0, 0, 255)


@pytest.mark.parametrize("text", ["Match the lamp on the right", "請參照圖片右邊的招牌", "跟最右邊一樣顏色"])
def test_mark_keeps_whole_frame_for_relative_instructions(text):
    from backend.services.image_edit import prepare_marks
    base = Image.new("RGB", (768, 540), "yellow")
    edit = notes({"kind": "mark", "points": [[.1, .9]], "radius": .01, "text": text})
    assert open_edit_image(prepare_marks(encode(base), edit)[0]).size == base.size


def test_whole_working_shapes_are_not_exported():
    from backend.services.generation_jobs import _generation_provenance_parameters
    params = {"image_edit": {"mode": "whole", "protect": [{"shape": "box", "points": [[0, 0], [.3, .2]], "radius": .01}]}}
    assert _generation_provenance_parameters(params)["image_edit"] == {"mode": "whole"}
    assert "protect" in params["image_edit"]


@pytest.mark.parametrize("edit", [
    notes(pin()), {"mode": "whole", "protect": [{"points": [[.3, .5]], "radius": .1}]},
    {"mode": "erase", "strokes": [{"points": [[.3, .5]], "radius": .1}]},
])
def test_editor_cannot_be_bypassed_by_result_upload(tmp_path, monkeypatch, edit):
    from fastapi.testclient import TestClient
    from backend.main import create_app
    monkeypatch.setenv("BACKEND_HOST", "127.0.0.1")
    monkeypatch.setenv("IMAGE_PROMPT_LIBRARY_AUTH_PATH", str(tmp_path / "no-user"))
    root = tmp_path / "library"
    url = "http://127.0.0.1:8000"
    with TestClient(create_app(root), base_url=url, client=("127.0.0.1", 46001), headers={"Origin": url}) as client:
        repo = GenerationJobRepository(root)
        data = encode(Image.new("RGB", (240, 160), "navy"))
        job = create_job(repo, data, edit)
        response = client.post(f"/api/generation-jobs/{job.id}/result", files={"file": ("other.png", data, "image/png")})
        assert response.status_code == 409
        assert repo.get_job(job.id).result_path is None


@pytest.mark.parametrize("action", ["discard", "failed"])
@pytest.mark.parametrize("source", ["new", "legacy_generated", "legacy_gallery"])
@pytest.mark.parametrize("changed", [False, True])
def test_canvas_retry_owns_a_verified_copy_or_keeps_previous_result(tmp_path, action, source, changed):
    from backend.db import connect
    from backend.schemas import GenerationJobAcceptAsNewItemRequest
    from contextlib import closing
    import json

    repo = GenerationJobRepository(tmp_path)
    original = encode(Image.new("RGB", (180, 140), "olive"))
    output = encode(Image.new("RGB", (180, 140), "orange"))
    edit = {"mode": "whole", "protect": [{"points": [[.3, .3], [.5, .5]], "shape": "box", "radius": .01}]}
    if source == "legacy_gallery":
        gallery = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="Original"))
        repo.stage_result(gallery.id, original, "source.png")
        item = repo.accept_result_as_new_item(gallery.id, GenerationJobAcceptAsNewItemRequest(title="Gallery")).item
        job = repo.create_job(GenerationJobCreate(provider=NATIVE, mode="image_edit", prompt_text="Test", parameters={
            "image_edit": edit, "input_images": [{"source": "library", "image_id": item.images[0].id}],
        }))
    else:
        job = create_job(repo, original, edit)
    spec = job.parameters["input_images"][0]
    first_path = spec["result_path"]
    expected = spec["source_sha256"]
    if source != "new":
        del spec["source_sha256"]
        with closing(connect(tmp_path)) as conn:
            conn.execute("UPDATE generation_jobs SET parameters=? WHERE id=?", (json.dumps(job.parameters), job.id))
            conn.commit()
        job = repo.get_job(job.id)
    if action == "discard":
        job = repo.stage_result(job.id, output, "changed.png")
    else:
        job = repo.mark_failed(job.id, "offline")
    if changed:
        (tmp_path / first_path).write_bytes(output)
    calls = []
    draft = GenerationJobCreate(provider=NATIVE, mode="image_edit", prompt_text="Again", parameters={
        "image_edit": edit, "input_images": [{"source": "generated", "result_path": first_path}],
    })

    def retry():
        if action == "discard":
            return repo.discard_and_retry_job(job.id).retry_job
        return repo.retry_failed_job(job.id)

    if changed:
        with pytest.raises(GenerationJobConflict):
            render(tmp_path, job, [output], calls)
        assert calls == []
        with pytest.raises(GenerationJobConflict):
            retry()
        with pytest.raises(GenerationJobConflict):
            repo.create_job(draft)
        kept = repo.get_job(job.id)
        assert kept.status == job.status and not kept.metadata.get("retried_by_generation_job_id")
        if action == "discard":
            assert (tmp_path / kept.result_path).read_bytes() == output
        return
    for replacement in (repo.create_job(draft), retry()):
        new = replacement.parameters["input_images"][0]
        assert new["source_sha256"] == expected
        assert new["result_path"].startswith(f"generation-references/{replacement.id}/")
        assert (tmp_path / new["result_path"]).read_bytes() == original
        assert replacement.metadata["reference_image_copies"][0]["sha256"] == expected
        render(tmp_path, replacement, [output], [])


def test_subtract_can_protect_a_detail_then_paint_part_of_it_back(tmp_path):
    base = Image.new("RGBA", (200, 150), "ivory")
    hole = {"radius": .085, "points": [[.5, .5]], "action": "subtract"}
    strokes = [
        {"radius": .17, "points": [[.25, .5], [.75, .5]]}, hole,
        {"radius": .018, "points": [[.5, .5]]},
    ]
    job = create_job(GenerationJobRepository(tmp_path), encode(base), {"mode": "erase", "strokes": strokes})
    calls = []
    render(tmp_path, job, [lambda frame: encode(Image.new("RGB", frame.size, "red"))], calls)
    assert len(calls) == 1
    _, raw_mask, context = prepare_erase(encode(base), job.parameters["image_edit"])
    mask = Image.open(BytesIO(raw_mask)).convert("L")
    assert mask.getpixel((mask.width // 2, mask.height // 2)) == 255
    proposal = encode(Image.new("RGBA", (context[3], context[3]), "red"))
    result = open_edit_image(composite_selection(proposal, context, erase=True))
    assert result.getpixel((100, 75))[1] < 20
    assert result.getpixel((91, 75)) == base.getpixel((91, 75))
    assert result.getpixel((12, 74)) == base.getpixel((12, 74))


def test_subtract_never_sends_an_empty_mask_or_weakens_whole_protection(tmp_path):
    paint = {"radius": .01, "points": [[.25, .25]]}
    hole = {"radius": .025, "points": [[.25, .25]], "action": "subtract"}
    for edit in ({"mode": "whole", "protect": [paint, hole]}, {"mode": "erase", "strokes": [hole]},
                 {"mode": "erase", "strokes": [paint, {**hole, "action": "other"}]}):
        with pytest.raises(ValueError):
            validate_edit({"image_edit": edit, "input_images": [{"image_id": "demo"}]}, NATIVE)
    calls = []
    job = create_job(GenerationJobRepository(tmp_path), encode(Image.new("RGB", (180, 140), "olive")),
                     {"mode": "erase", "strokes": [paint, hole]})
    with pytest.raises(ValueError, match="Select an area"):
        render(tmp_path, job, [], calls)
    assert not calls


def test_broad_colour_gradient_tapers_and_cannot_include_a_neighbour_or_hole():
    size = (300, 200)
    matte = Image.new("L", size)
    ImageDraw.Draw(matte).ellipse((80, 28, 220, 172), fill=255)
    matte = matte.filter(ImageFilter.GaussianBlur(13))
    before = Image.new("RGBA", size, (245, 137, 143, 203))
    after = Image.new("RGBA", size, (115, 188, 232, 255))
    # The nearby dark detail is not a recolour of the selected surface.
    ImageDraw.Draw(before).ellipse((208, 85, 230, 115), fill=(40, 35, 35, 255))
    # A very dark red edge can have the same chroma direction as pink.
    ImageDraw.Draw(before).rectangle((210, 62, 231, 80), fill=(44, 6, 4, 255))
    ImageDraw.Draw(matte).rectangle((107, 90, 118, 110), fill=0)
    # A second patch of the same pigment, past a dip in the confidence
    # field. The proposed colour alone cannot authorize the second patch.
    ImageDraw.Draw(matte).ellipse((140, 182, 160, 197), fill=107)
    edit = notes(pin(.5, .5, "將粉紅色臉頰改成淡藍色。保留柔和邊緣。"))
    result = open_edit_image(composite_notes(encode(after), prepare_notes(encode(before), edit)[3], encode(matte)))
    assert result.getchannel("A").tobytes() == before.getchannel("A").tobytes()
    assert result.getpixel((150, 100))[:3] == after.getpixel((150, 100))[:3]
    assert result.getpixel((215, 100)) == before.getpixel((215, 100))
    assert result.crop((210, 62, 232, 81)).tobytes() == before.crop((210, 62, 232, 81)).tobytes()
    assert result.getpixel((111, 99)) == before.getpixel((111, 99))
    assert result.getpixel((150, 188)) == before.getpixel((150, 188))
    assert result.getpixel((45, 100)) == before.getpixel((45, 100))
    ramp = [result.getpixel((x, 100))[0] for x in range(49, 85)]
    assert len(set(ramp)) > 6 and max(abs(x-y) for x, y in zip(ramp, ramp[1:])) < 40


def test_recolour_understands_detail_lists_but_never_extra_edits():
    from backend.services.image_edit_contour import is_recolor_only
    assert is_recolor_only("Repaint the lid red. Preserve the carton, fruit, label and text.")
    for extra in ("move the carton", "change the text", "rotate the label", "adjust the lid"):
        assert not is_recolor_only(f"Repaint the lid red. Keep the fruit, {extra}.")


def test_empty_provider_grid_never_reaches_erase_call(tmp_path, monkeypatch):
    from backend.services import image_edit
    monkeypatch.setattr(image_edit, "provider_grid", lambda size: (8, 8))
    strokes = [{"radius": .001, "points": [[v, v]]} for v in (.1, .9)]
    job = create_job(GenerationJobRepository(tmp_path), encode(Image.new("RGB", (400, 400), "olive")),
                     {"mode": "erase", "strokes": strokes})
    calls = []
    with pytest.raises(ValueError, match="Select an area"):
        render(tmp_path, job, [], calls)
    assert not calls


@pytest.mark.parametrize("chain", ["intact", "broken", "wrong_source", "cycle", "corrupt"])
def test_old_retry_only_uses_its_verified_ancestor(tmp_path, chain):
    import json
    from backend.db import connect
    from contextlib import closing

    repo = GenerationJobRepository(tmp_path)
    data = encode(Image.new("RGB", (140, 140), "olive"))
    edit = {"mode": "whole"}
    first = create_job(repo, data, edit)
    second = repo.retry_failed_job(repo.mark_failed(first.id, "error").id)
    last = repo.retry_failed_job(repo.mark_failed(second.id, "error").id)
    # Simulate the historical retry bug. The parent copied the file. Its
    # successors kept the path verbatim, without a digest or copy metadata.
    spec = first.parameters["input_images"][0]
    expected = spec.pop("source_sha256")
    with closing(connect(tmp_path)) as db:
        for step in [first, second, last]:
            meta = repo.get_job(step.id).metadata
            if step != first:
                meta.pop("reference_image_copies")
            if chain == "cycle" and step == second:
                meta["retry_of_generation_job_id"] = last.id
            if chain == "broken" and step == first:
                meta.pop("retried_by_generation_job_id")
            if step == last:
                meta["legacy_edit_source_id"] = first.id
            body = step.parameters if (chain == "wrong_source" and step == second) else first.parameters
            db.execute("UPDATE generation_jobs SET parameters=?,metadata=? WHERE id=?",
                       (json.dumps(body), json.dumps(meta), step.id))
        db.commit()
    if chain == "corrupt":
        (tmp_path / spec["result_path"]).write_bytes(encode(Image.new("RGB", (140, 140), "orange")))
    previous = repo.get_job(last.id)
    calls = []
    if chain == "intact":
        assert previous.metadata["legacy_edit_source_id"] == first.id
        render(tmp_path, previous, [data], calls)
        assert len(calls) == 1
        retry = repo.retry_failed_job(repo.mark_failed(last.id, "again").id)
        ref = retry.parameters["input_images"][0]
        assert ref["result_path"].startswith(f"generation-references/{retry.id}/")
        assert ref["source_sha256"] == expected and "legacy_edit_source_id" not in retry.metadata
        return
    with pytest.raises(GenerationJobConflict):
        render(tmp_path, previous, [data], calls)
    assert not calls
    repo.mark_failed(last.id, "again")
    with pytest.raises(GenerationJobConflict):
        repo.retry_failed_job(last.id)
