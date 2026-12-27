"""Local cutout repairs are bounded, reversible and independent of a provider login."""
from io import BytesIO
from uuid import uuid4

from PIL import Image
import pytest

from backend.schemas import GenerationJobCreate
from backend.services.generation_jobs import GenerationJobConflict, GenerationJobRepository
from backend.services.image_edit import validate_edit
from backend.services.openai_codex_native import OpenAICodexNativeProvider

LOCAL = "openai_codex_oauth_native"


def png(image):
    out = BytesIO()
    image.save(out, "PNG")
    return out.getvalue()


def stroke(action, x=.5, y=.5):
    return {"action": action, "radius": .08, "points": [[x, y]]}


def edit(paths, *strokes):
    return GenerationJobCreate(
        provider=LOCAL, mode="image_edit", prompt_text="Refine cutout",
        parameters={
            "input_images": [{"source": "generated", "result_path": path} for path in paths],
            "image_edit": {"mode": "refine", "strokes": list(strokes)},
        },
    )


@pytest.fixture
def cutout(tmp_path, monkeypatch):
    repo = GenerationJobRepository(tmp_path)
    source = Image.new("RGBA", (101, 101), (249, 248, 242, 255))
    source.paste((35, 67, 90, 158), (25, 25, 76, 76))
    original = repo.create_job(GenerationJobCreate(provider=LOCAL, prompt_text="Fixture original"))
    repo.mark_running(original.id)
    original = repo.stage_result(original.id, png(source), "source.png")
    worker = OpenAICodexNativeProvider()
    monkeypatch.setattr(worker, "_collect_image", lambda *args, **kwargs: pytest.fail("No external image request"))
    first = repo.create_job(GenerationJobCreate(
        provider=LOCAL, mode="image_edit", prompt_text="Cutout",
        parameters={"input_images": [{"source": "generated", "result_path": original.result_path}],
                    "image_edit": {"mode": "cutout"}},
    ))
    result = worker.run_job(tmp_path, first.id)
    assert result.metadata["generation_route"] == "local"
    return repo, worker, result


def inputs(previous):
    return [previous.result_path, previous.parameters["input_images"][-1]["result_path"]]


def test_non_destructive_refinement_survives_branch_and_repeat(tmp_path, cutout):
    repo, worker, first = cutout
    baseline = (tmp_path / first.result_path).read_bytes()
    create = edit(inputs(first), stroke("hide"), stroke("restore", .15, .15))
    request_id = str(uuid4())
    job = repo.create_job(create, request_id=request_id)
    changed = worker.run_job(tmp_path, job.id)
    assert repo.create_job(create, request_id=request_id).id == changed.id
    assert changed.metadata["generation_route"] == "local"
    assert changed.metadata["pixel_size"] == "101x101"
    assert all(f"generation-references/{changed.id}/" in path["result_path"]
               for path in changed.parameters["input_images"])
    with Image.open(tmp_path / changed.result_path) as result:
        assert result.getpixel((50, 50))[3] == 0
        assert result.getpixel((15, 15)) == (249, 248, 242, 255)
        assert result.getpixel((70, 50)) == (35, 67, 90, 158)
        assert result.getpixel((1, 1))[3] == 0
    followup = repo.create_job(edit(inputs(changed), stroke("restore"), stroke("hide", .15, .15)))
    repaired = worker.run_job(tmp_path, followup.id)
    assert Image.open(tmp_path / repaired.result_path).tobytes() == Image.open(BytesIO(baseline)).tobytes()
    assert (tmp_path / first.result_path).read_bytes() == baseline


@pytest.mark.parametrize("index", [0, 1])
@pytest.mark.parametrize("after_queue", [False, True])
def test_refinement_rejects_replaced_pixels_before_or_after_queue(tmp_path, cutout, index, after_queue):
    repo, worker, first = cutout
    paths = inputs(first)
    payload = edit(paths, stroke("hide"))
    if after_queue:
        job = repo.create_job(payload, request_id=str(uuid4()))
        paths = [spec["result_path"] for spec in job.parameters["input_images"]]
    (tmp_path / paths[index]).write_bytes(png(Image.new("RGB", (101, 101), "red")))
    with pytest.raises(GenerationJobConflict):
        if after_queue:
            worker.run_job(tmp_path, job.id)
        else:
            repo.create_job(payload, request_id=str(uuid4()))


def test_refinement_rejects_unrelated_record_and_paid_dispatch(cutout):
    repo, _, first = cutout
    paths = inputs(first)
    with pytest.raises(GenerationJobConflict):
        repo.create_job(edit([paths[0], paths[0]], stroke("hide")))
    with pytest.raises(ValueError):
        validate_edit(edit(paths, stroke("restore")).parameters, "openai_images_api")
    for bad in (stroke("draw"), stroke("hide", -1), {**stroke("restore"), "radius": 1.5}, {}):
        with pytest.raises(ValueError):
            validate_edit(edit(paths, bad).parameters, LOCAL)
    with pytest.raises(ValueError):
        validate_edit(edit(paths[:1], stroke("hide")).parameters, LOCAL)


def test_completed_refinement_cannot_be_discarded_and_rerun_or_export_its_working_files(tmp_path, cutout):
    from backend.schemas import GenerationJobAcceptAsNewItemRequest
    repo, worker, first = cutout
    request = repo.create_job(edit(inputs(first), stroke('hide')))
    changed = worker.run_job(tmp_path, request.id)
    result = (tmp_path / changed.result_path).read_bytes()
    with pytest.raises(GenerationJobConflict):
        repo.discard_and_retry_job(changed.id)
    assert repo.get_job(changed.id).status == "succeeded"
    assert (tmp_path / changed.result_path).read_bytes() == result
    saved = repo.accept_result_as_new_item(
        changed.id, GenerationJobAcceptAsNewItemRequest(title="Cutout repair", include_reference_images=True),
    ).item
    assert len(saved.images) == 1
    assert (tmp_path / saved.images[0].original_path).read_bytes() == result
    assert saved.prompts[0].provenance["parameters"]["image_edit"] == {"mode": "refine"}
    assert "input_images" not in saved.prompts[0].provenance["parameters"]


def test_refinement_refuses_size_mismatch_and_preserves_pixels_outside_the_brush():
    from backend.services.image_edit_tools import refine_cutout
    base = Image.new("RGBA", (120, 120), (175, 148, 33, 192))
    original = Image.new("RGBA", base.size, (33, 115, 129, 42))
    with pytest.raises(ValueError):
        refine_cutout(png(base), png(original.resize((100, 120))), [stroke("restore")])
    line = {**stroke("hide"), "points": [[0, .5], [.4, .5], [.9, .5]]}
    repaired = Image.open(BytesIO(refine_cutout(png(base), png(original), [line, stroke("restore")])))
    assert repaired.getpixel((60, 60)) == (33, 115, 129, 42)
    assert repaired.getpixel((25, 60)) == (175, 148, 33, 0)
    assert repaired.getpixel((0, 60))[3] == 0
    for box in [(0, 0, 120, 46), (0, 76, 120, 120)]:
        assert repaired.crop(box).tobytes() == base.crop(box).tobytes()


def test_legacy_accept_keeps_refinement_inputs_out_of_the_source_card(cutout):
    from backend.schemas import ItemCreate
    repo, worker, first = cutout
    item = repo.items.create_item(ItemCreate(title="Studio source"))
    local = edit(inputs(first), stroke("hide")).model_copy(update={"source_item_id": item.id})
    repaired = worker.run_job(repo.library_path, repo.create_job(local).id)
    saved = repo.accept_result(repaired.id)
    assert saved.item.id == item.id
    assert len(saved.item.images) == 1
    assert saved.item.images[0].id == saved.job.accepted_image_id
