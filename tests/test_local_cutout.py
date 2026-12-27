"""Offline cutouts must not fall through to an image provider."""
import asyncio
from io import BytesIO
import time
from threading import Event

from PIL import Image
import pytest

from backend.schemas import GenerationJobAcceptAsNewItemRequest, GenerationJobCreate
from backend.services.generation_jobs import GenerationJobConflict, GenerationJobRepository
from backend.services.openai_codex_native import OpenAICodexNativeProvider, PROVIDER_ID


def encode(image):
    data = BytesIO()
    image.save(data, format="PNG")
    return data.getvalue()


def stroke(action, x=.5, y=.5):
    return {"action": action, "radius": .05, "points": [[x, y]]}


def request(path, **options):
    return GenerationJobCreate(
        provider=PROVIDER_ID, mode="image_edit", prompt_text="Local cutout",
        parameters={
            "input_images": [{"source": "generated", "result_path": path}],
            "image_edit": {"mode": "local_cutout", **options},
        },
    )


@pytest.fixture
def local(tmp_path, monkeypatch):
    def offline(*args, **kwargs):
        pytest.fail("Local edits must never reach a provider")

    monkeypatch.setattr(OpenAICodexNativeProvider, "_collect_image", offline)
    repo = GenerationJobRepository(tmp_path)
    source = Image.new("RGBA", (101, 81), (142, 74, 40, 187))
    source.putpixel((0, 0), (246, 240, 231, 255))
    source.putpixel((30, 24), (99, 88, 77, 0))
    original = repo.create_job(GenerationJobCreate(provider=PROVIDER_ID, prompt_text="original"))
    repo.mark_running(original.id)
    first = repo.stage_result(original.id, encode(source), "source.png")
    return repo, OpenAICodexNativeProvider(), first, source


def test_manual_cutout_starts_without_auto_mask_and_remains_reversible(local, tmp_path):
    repo, worker, original, source = local
    job = repo.create_job(request(original.result_path, method="manual", strokes=[stroke("hide")]))
    first = worker.run_job(tmp_path, job.id)
    assert first.metadata["generation_route"] == "local"
    with Image.open(tmp_path / first.result_path) as result:
        assert result.size == source.size
        assert result.getpixel((50, 40)) == (142, 74, 40, 0)
        assert result.getpixel((7, 10)) == source.getpixel((7, 10))
    original_copy = first.parameters["input_images"][0]
    assert original_copy["source_sha256"] == original.result_sha256
    again = repo.create_job(GenerationJobCreate(
        provider=PROVIDER_ID, mode="image_edit", prompt_text="Restore",
        parameters={
            "input_images": [{"source": "generated", "result_path": path}
                             for path in [first.result_path, original_copy["result_path"]]],
            "image_edit": {"mode": "refine", "strokes": [stroke("restore")]},
        },
    ))
    repaired = worker.run_job(tmp_path, again.id)
    with Image.open(tmp_path / repaired.result_path) as result:
        assert result.tobytes() == source.tobytes()
    with pytest.raises(GenerationJobConflict):
        repo.discard_and_retry_job(first.id)
    saved = repo.accept_result_as_new_item(first.id, GenerationJobAcceptAsNewItemRequest(
        title="Local copy", include_reference_images=True,
    )).item
    assert len(saved.images) == 1
    params = saved.prompts[0].provenance["parameters"]
    assert params["image_edit"] == {"mode": "local_cutout"}
    assert "input_images" not in params
    assert (tmp_path / original.result_path).read_bytes() == encode(source)


def test_solid_background_clears_letter_counters_and_unmixes_edge_color(local, tmp_path):
    repo, worker, _, _ = local
    # A brown O on cream with an antialiased outer edge and a stray border speck.
    logo = Image.new("RGB", (80, 64), (250, 240, 220))
    logo.paste((50, 40, 20), (25, 10, 55, 54))
    logo.paste((249, 241, 220), (30, 15, 50, 49))
    logo.paste((150, 140, 120), (24, 10, 25, 54))
    logo.putpixel((0, 0), (40, 35, 10))
    source = repo.create_job(GenerationJobCreate(provider=PROVIDER_ID, prompt_text="Logo"))
    repo.mark_running(source.id)
    source = repo.stage_result(source.id, encode(logo), "logo.png")
    job = repo.create_job(request(source.result_path, method="solid"))
    edited = worker.run_job(tmp_path, job.id)
    assert edited.metadata["generation_route"] == "local"
    with Image.open(tmp_path / edited.result_path) as result:
        assert result.getpixel((0, 0)) == (40, 35, 10, 255)
        assert result.getpixel((4, 4))[3] == result.getpixel((40, 32))[3] == 0
        assert result.getpixel((25, 20)) == (50, 40, 20, 255)
        assert result.getpixel((24, 20)) == pytest.approx((50, 40, 20, 128), abs=1)
    assert (tmp_path / source.result_path).read_bytes() == encode(logo)


@pytest.mark.parametrize("method", ["manual", "solid", "subject"])
def test_local_only_tools_reject_paid_route_and_changed_snapshot(local, tmp_path, method):
    from backend.services.image_edit import validate_edit

    repo, worker, original, _ = local
    options = {"strokes": [stroke("hide")]} if method == "manual" else {}
    payload = request(original.result_path, method=method, **options)
    with pytest.raises(ValueError):
        validate_edit(payload.parameters, "openai_images_api")
    job = repo.create_job(payload)
    path = tmp_path / job.parameters["input_images"][0]["result_path"]
    path.write_bytes(encode(Image.new("RGB", (101, 81), "green")))
    with pytest.raises(GenerationJobConflict, match="changed"):
        worker.run_job(tmp_path, job.id)
    assert repo.get_job(job.id).status == "failed"


def test_missing_local_model_never_invokes_provider(local, tmp_path, monkeypatch):
    from backend.services.openai_codex_native import CodexNativeAuthError

    repo, worker, original, _ = local
    monkeypatch.delenv("IMAGE_PROMPT_LIBRARY_CUTOUT_MODEL", raising=False)
    job = repo.create_job(request(original.result_path, method="subject"))
    with pytest.raises(CodexNativeAuthError, match="Local subject"):
        worker.run_job(tmp_path, job.id)
    assert repo.get_job(job.id).status == "failed"
    assert not repo.get_job(job.id).result_path


@pytest.mark.parametrize("replaced", [False, True])
def test_failed_retry_owns_a_verified_copy_before_running(local, tmp_path, replaced):
    repo, worker, original, _ = local
    job = repo.create_job(request(original.result_path, method="manual", strokes=[stroke("hide")]))
    repo.mark_running(job.id)
    repo.mark_failed(job.id, "temporary local failure")
    path = tmp_path / job.parameters["input_images"][0]["result_path"]
    other = encode(Image.new("RGB", (101, 81), "green"))
    if replaced:
        path.write_bytes(other)
        with pytest.raises(GenerationJobConflict, match="changed"):
            repo.retry_failed_job(job.id)
        return
    retry = repo.retry_failed_job(job.id)
    path.write_bytes(other)
    completed = worker.run_job(tmp_path, retry.id)
    assert completed.status == "succeeded"
    assert completed.parameters["input_images"][0]["source_sha256"] == original.result_sha256
    assert completed.parameters["input_images"][0]["result_path"].startswith(f"generation-references/{retry.id}/")


def test_local_edit_cannot_silently_adopt_a_replaced_source(local, tmp_path):
    repo, worker, original, _ = local
    first = repo.create_job(request(original.result_path, method="manual", strokes=[stroke("hide")]))
    source = first.parameters["input_images"][0]["result_path"]
    replacement = encode(Image.new("RGB", (101, 81), "teal"))
    (tmp_path / original.result_path).write_bytes(replacement)
    with pytest.raises(GenerationJobConflict, match="changed"):
        repo.create_job(request(original.result_path, method="manual", strokes=[stroke("hide")]))
    # A recording can still use the old verified copy after its source changes.
    second = repo.create_job(request(source, method="manual", strokes=[stroke("hide")]))
    (tmp_path / source).write_bytes(replacement)
    assert worker.run_job(tmp_path, second.id).status == "succeeded"
    with pytest.raises(GenerationJobConflict, match="changed"):
        repo.create_job(request(source, method="manual", strokes=[stroke("hide")]))


def test_local_edits_continue_while_provider_rate_limited(local, tmp_path):
    from backend.services.generation_queue import enqueue_generation_jobs, stop_generation_queue

    repo, _, original, _ = local
    repo.record_provider_rate_limit(PROVIDER_ID, 120)
    # Fill more than one dispatch window with work that must stay paused.
    remote = [repo.create_job(GenerationJobCreate(provider=PROVIDER_ID, prompt_text="wait"))
              for _ in range(7)]
    auto = request(original.result_path)
    auto.parameters["image_edit"] = {"mode": "cutout"}
    remote.append(repo.create_job(auto))  # can require AI
    resize = request(original.result_path)
    resize.parameters["image_edit"] = {"mode": "resize", "width": 40, "height": 20}
    resized = repo.create_job(resize)
    manual = repo.create_job(request(original.result_path, method="manual", strokes=[stroke("hide")]))

    def complete(job):
        until = time.monotonic() + 4
        while time.monotonic() < until:
            current = repo.get_job(job.id)
            if current.status == "succeeded":
                assert current.metadata["generation_route"] == "local"
                return current
            time.sleep(.025)
        pytest.fail(f"Local job was {repo.get_job(job.id).status} under remote backoff")

    try:
        enqueue_generation_jobs(tmp_path)
        complete(resized)
        first = complete(manual)
        repair = repo.create_job(GenerationJobCreate(
            provider=PROVIDER_ID, mode="image_edit", prompt_text="Restore",
            parameters={
                "input_images": [{"source": "generated", "result_path": path} for path in
                                 [first.result_path, first.parameters["input_images"][0]["result_path"]]],
                "image_edit": {"mode": "refine", "strokes": [stroke("restore")]},
            },
        ))
        enqueue_generation_jobs(tmp_path)
        complete(repair)
        assert repo.get_provider_queue_state(PROVIDER_ID).paused
        assert {repo.get_job(job.id).status for job in remote} == {"queued"}
    finally:
        asyncio.run(stop_generation_queue(tmp_path))


def test_subject_backlog_leaves_room_for_fast_edits_and_cancellation(local, tmp_path, monkeypatch):
    from backend.services import local_cutout
    from backend.services.generation_queue import enqueue_generation_jobs, stop_generation_queue

    repo, _, original, _ = local
    entered, release = Event(), Event()
    attempts = []

    def slow_prediction(image, path):
        attempts.append(1)
        entered.set()
        assert release.wait(12)
        mask = Image.new("L", image.size)
        mask.paste(255, (25, 10, 55, 54))
        return mask

    monkeypatch.setattr(local_cutout, "_configured_file", lambda: tmp_path)
    monkeypatch.setattr(local_cutout, "_predict", slow_prediction)
    subjects = [repo.create_job(request(original.result_path, method="subject")) for _ in range(6)]
    try:
        enqueue_generation_jobs(tmp_path)
        assert entered.wait(5)
        waiting = [job for job in subjects if repo.get_job(job.id).status == "queued"]
        assert len(waiting) == 5
        from backend.services.generation_queue import run_generation_job_now
        with pytest.raises(GenerationJobConflict, match="subject"):
            run_generation_job_now(tmp_path, waiting[0].id)
        assert repo.get_job(waiting[0].id).status == "queued"
        repo.cancel_job(waiting[-1].id)
        resize = request(original.result_path)
        resize.parameters["image_edit"] = {"mode": "resize", "width": 40, "height": 20}
        quick = repo.create_job(resize)
        enqueue_generation_jobs(tmp_path)
        until = time.monotonic() + 4
        while repo.get_job(quick.id).status != "succeeded" and time.monotonic() < until:
            time.sleep(.025)
        assert repo.get_job(quick.id).status == "succeeded"
        assert len(attempts) == 1
        release.set()
        until = time.monotonic() + 8
        while time.monotonic() < until:
            if sum(repo.get_job(job.id).status == "succeeded" for job in subjects) == 5:
                break
            time.sleep(.025)
        assert sum(repo.get_job(job.id).status == "succeeded" for job in subjects) == 5
        assert len(attempts) == 5
        assert repo.get_job(waiting[-1].id).status == "cancelled"
    finally:
        release.set()
        asyncio.run(stop_generation_queue(tmp_path))


def test_one_pixel_manual_brush_and_restoring_from_snapshot(local, tmp_path):
    repo, worker, original, source = local
    dot = {**stroke("hide"), "radius": 0}
    job = repo.create_job(request(original.result_path, method="manual", strokes=[dot]))
    result = worker.run_job(tmp_path, job.id)
    with Image.open(tmp_path / result.result_path) as image:
        expected = source.copy()
        expected.putpixel((50, 40), (*source.getpixel((50, 40))[:3], 0))
        assert image.tobytes() == expected.tobytes()
    job = repo.create_job(GenerationJobCreate(
        provider=PROVIDER_ID, mode="image_edit", prompt_text="Repair",
        parameters={
            "input_images": [{"source": "generated", "result_path": path}
                             for path in (result.result_path, result.parameters["input_images"][0]["result_path"])],
            "image_edit": {"mode": "refine", "strokes": [{**dot, "action": "restore"}]},
        },
    ))
    repaired = worker.run_job(tmp_path, job.id)
    with Image.open(tmp_path / repaired.result_path) as image:
        assert image.tobytes() == source.tobytes()
    for invalid in (-.0001, False, .26):
        with pytest.raises(GenerationJobConflict):
            repo.create_job(request(original.result_path, method="manual", strokes=[{**dot, "radius": invalid}]))
    other = request(original.result_path)
    other.parameters["image_edit"] = {"mode": "erase", "strokes": [dot]}
    with pytest.raises(GenerationJobConflict):
        repo.create_job(other)


@pytest.mark.parametrize("retry", [False, True])
def test_local_edit_from_library_uses_the_owned_snapshot(local, tmp_path, retry):
    repo, worker, original, _ = local
    item = repo.accept_result_as_new_item(original.id, GenerationJobAcceptAsNewItemRequest(
        title="From gallery",
    )).item
    payload = request(original.result_path, method="manual", strokes=[stroke("hide")])
    image = item.images[0]
    spec = {"source": "library", "image_id": image.id}
    payload.parameters["input_images"] = [{**spec, "result_path": original.result_path}]
    with pytest.raises(GenerationJobConflict, match="single recorded source"):
        repo.create_job(payload)
    payload.parameters["input_images"] = [spec]
    job = repo.create_job(payload)
    if retry:
        repo.mark_running(job.id)
        repo.mark_failed(job.id, "interrupted")
        job = repo.retry_failed_job(job.id)
    result = worker.run_job(tmp_path, job.id)
    assert result.status == "succeeded"
    ref = result.parameters["input_images"][0]
    assert ref["result_path"].startswith(f"generation-references/{job.id}/")
    assert ref["source_sha256"] == image.file_sha256
    assert (tmp_path / ref["result_path"]).read_bytes() == (tmp_path / image.original_path).read_bytes()


def test_cutout_png_export_strips_invisible_rgb_without_modifying_the_working_file(local, tmp_path):
    from fastapi.testclient import TestClient
    from backend.main import create_app

    repo, worker, original, _ = local
    job = repo.create_job(request(original.result_path, method="manual", strokes=[stroke("hide")]))
    result = worker.run_job(tmp_path, job.id)
    path = tmp_path / result.result_path
    unchanged = path.read_bytes()
    url = f"/api/generation-jobs/{job.id}/cutout.png"
    with TestClient(create_app(library_path=tmp_path)) as client:
        response = client.get(url)
        assert response.status_code == 200
        assert response.headers["content-type"] == "image/png"
        assert "no-store" in response.headers["cache-control"]
        with Image.open(BytesIO(response.content)) as clean, Image.open(path) as working:
            assert clean.size == working.size
            assert clean.getpixel((50, 40)) == clean.getpixel((30, 24)) == (0, 0, 0, 0)
            assert working.getpixel((50, 40))[:3] == (142, 74, 40)
            for y in range(working.height):
                for x in range(working.width):
                    rgba = working.getpixel((x, y))
                    assert clean.getpixel((x, y)) == (rgba if rgba[3] else (0, 0, 0, 0))
        assert path.read_bytes() == unchanged
        assert client.get(f"/api/generation-jobs/{original.id}/cutout.png").status_code == 404
        assert client.get("/api/generation-jobs/no-such-job/cutout.png").status_code == 404
        repo.accept_result_as_new_item(job.id, GenerationJobAcceptAsNewItemRequest(title="Saved"))
        assert client.get(url).content == response.content
        path.write_bytes(encode(Image.new("RGB", (101, 81), "red")))
        assert client.get(url).status_code == 409


def test_keep_inside_clips_soft_edges_in_order_and_can_restore_original(local, tmp_path):
    repo, worker, original, source = local
    keep = {"action": "keep", "radius": 0, "points": [[.2, .2], [.85, .28], [.76, .9], [.14, .88]]}
    steps = [stroke("hide"), keep, stroke("restore", .05, .05)]
    job = repo.create_job(request(original.result_path, method="manual", strokes=steps))
    result = worker.run_job(tmp_path, job.id)
    with Image.open(tmp_path / result.result_path) as clipped:
        assert clipped.getpixel((50, 40))[3] == 0  # prior erase inside survives
        assert clipped.getpixel((40, 30)) == source.getpixel((40, 30))
        assert clipped.getpixel((94, 70))[3] == 0
        assert clipped.getpixel((5, 4)) == source.getpixel((5, 4))
        assert clipped.getpixel((30, 24))[3] == 0  # never invent missing opacity
        assert any(clipped.getchannel("A").histogram()[1:187])
    for points in ([[0, 0]], [[0, 0], [1, 1]], [[0, 0], [.4, .4], [1, 1]]):
        with pytest.raises(GenerationJobConflict, match="area"):
            repo.create_job(request(original.result_path, method="manual", strokes=[{**keep, "points": points}]))
    with pytest.raises(GenerationJobConflict, match="complex"):
        repo.create_job(request(original.result_path, method="manual", strokes=[keep] * 9))


def test_full_frame_outline_preserves_every_edge_and_color_profile(local, tmp_path):
    from PIL import ImageCms

    repo, worker, _, source = local
    profile = ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes()
    source.info["icc_profile"] = profile
    original = repo.create_job(GenerationJobCreate(provider=PROVIDER_ID, prompt_text="Profiled source"))
    repo.mark_running(original.id)
    first = repo.stage_result(original.id, encode(source), "source.png")
    keep = {"action": "keep", "radius": 0, "points": [[0, 0], [1, 0], [1, 1], [0, 1]]}
    result = worker.run_job(tmp_path, repo.create_job(request(
        first.result_path, method="manual", strokes=[keep],
    )).id)
    with Image.open(tmp_path / result.result_path) as working:
        assert working.info.get("icc_profile") == profile
        assert working.tobytes() == source.tobytes()
    with Image.open(BytesIO(repo.export_cutout(result.id))) as exported:
        assert exported.info.get("icc_profile") == profile
        assert exported.getpixel((100, 80)) == source.getpixel((100, 80))
