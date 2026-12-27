"""Direct edits use one image request. All overlays use verified local snapshots."""
import base64
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
import random
from threading import Event
from uuid import uuid4

import pytest
from PIL import Image, ImageCms, ImageDraw

from backend.schemas import GenerationJobAcceptAsNewItemRequest, GenerationJobCreate
from backend.services.direct_cutout import direct_input, overlay_original, prepare_direct
from backend.services.generation_jobs import GenerationJobConflict, GenerationJobRepository
from backend.services.openai_codex_native import CodexNativeAuthError, OpenAICodexNativeProvider, PROVIDER_ID


def png(image):
    result = BytesIO()
    image.save(result, format="PNG")
    return result.getvalue()


def source():
    im = Image.new("RGBA", (120, 80), "white")
    ImageDraw.Draw(im).rectangle((30, 10, 89, 69), (50, 80, 87, 255))
    im.putpixel((60, 40), (50, 80, 87, 128))
    im.putpixel((55, 40), (129, 120, 215, 0))
    return im


def transparent(size=(120, 80)):
    im = Image.new("RGBA", size, (187, 55, 72, 0))
    ImageDraw.Draw(im).rectangle((size[0] // 4, size[1] // 8, size[0] * 3 // 4 - 1,
                                  size[1] * 7 // 8 - 1), (56, 85, 82, 254))
    im.putpixel((30, 25), (66, 79, 79, 123))
    return im


def request(paths, edit):
    return GenerationJobCreate(
        mode="image_edit", provider=PROVIDER_ID, prompt_text="Cutout",
        parameters={"input_images": [{"source": "generated", "result_path": p} for p in paths], "image_edit": edit},
    )


def overlay_request(parent):
    return request([parent.result_path, parent.parameters["input_images"][-1]["result_path"]],
                   {"mode": "refine", "method": "overlay"})


@pytest.fixture
def direct(tmp_path):
    repo = GenerationJobRepository(tmp_path)
    parent = repo.create_job(GenerationJobCreate(provider=PROVIDER_ID, prompt_text="Fixture"))
    source_job = repo.stage_result(parent.id, png(source()), "original.png")
    job = repo.create_job(request([source_job.result_path], {"mode": "cutout", "method": "direct"}))
    worker = OpenAICodexNativeProvider()
    return repo, worker, job


def test_direct_is_single_request_and_overlay_is_local(tmp_path, direct, monkeypatch):
    repo, worker, job = direct
    calls = []

    def collect(prompt, **args):
        calls.append(prompt)
        assert len(calls) == 1
        assert args["transparent"] is True and args["size"] is None
        assert len(args["input_images"]) == 1 and "transparent PNG" in prompt
        assert "grayscale" not in prompt
        with Image.open(BytesIO(base64.b64decode(args["input_images"][0]["image_url"].split(",")[1]))) as sent:
            assert sent.getpixel((55, 40)) == (0, 0, 0, 0)
            assert sent.getpixel((60, 40)) == (50, 80, 87, 128)
        return base64.b64encode(png(transparent())).decode(), {"reported_quality": "medium"}

    monkeypatch.setattr(worker, "_collect_image", collect)
    first = worker.run_job(tmp_path, job.id)
    assert first.metadata["generation_route"] == "images"
    assert first.metadata["reported_quality"] == "medium"
    original_bytes = (tmp_path / first.result_path).read_bytes()
    with Image.open(BytesIO(original_bytes)) as im:
        assert im.getpixel((0, 0)) == im.getpixel((55, 40)) == (0, 0, 0, 0)
        assert im.getpixel((65, 40)) == (56, 85, 82, 254)
        assert im.getpixel((60, 40))[3] == 128
        alpha = im.getchannel("A").tobytes()
    payload = overlay_request(first)
    receipt = str(uuid4())
    overlay = repo.create_job(payload, request_id=receipt)
    result = worker.run_job(tmp_path, overlay.id)
    assert repo.create_job(payload, request_id=receipt).id == result.id
    assert result.metadata["generation_route"] == "local" and len(calls) == 1
    with Image.open(tmp_path / result.result_path) as im:
        assert im.getchannel("A").tobytes() == alpha
        assert im.getpixel((0, 0)) == im.getpixel((55, 40)) == (0, 0, 0, 0)
        assert im.getpixel((70, 30)) == (50, 80, 87, 254)
        assert im.getpixel((30, 25)) == (66, 79, 79, 123)
        assert im.getpixel((60, 40)) == (56, 85, 82, 128)
    saved = repo.accept_result_as_new_item(result.id, GenerationJobAcceptAsNewItemRequest(
        title="Overlay", include_reference_images=True,
    )).item
    assert len(saved.images) == 1
    assert "input_images" not in saved.prompts[0].provenance["parameters"]
    for path in (saved.images[0].thumb_path, saved.images[0].preview_path):
        with Image.open(tmp_path / path) as thumb:
            assert thumb.mode == "RGBA" and thumb.getpixel((0, 0))[3] == 0
    assert (tmp_path / first.result_path).read_bytes() == original_bytes
    assert Image.open(BytesIO(repo.export_cutout(result.id))).getchannel("A").tobytes() == alpha


@pytest.mark.parametrize("bad", [
    b"bad", png(Image.new("L", (120, 80), 0)), png(Image.new("RGBA", (120, 80), "white")),
    png(Image.new("RGBA", (120, 80))), png(transparent((100, 100))),
], ids=["corrupt", "grayscale", "opaque", "empty", "wrong-ratio"])
def test_direct_refuses_bad_outputs_without_resending(tmp_path, direct, monkeypatch, bad):
    repo, worker, job = direct
    calls = []

    def collect(*args, **kwargs):
        calls.append(1)
        return base64.b64encode(bad).decode(), {}

    monkeypatch.setattr(worker, "_collect_image", collect)
    with pytest.raises(CodexNativeAuthError, match="Direct"):
        worker.run_job(tmp_path, job.id)
    assert repo.get_job(job.id).status == "failed" and not repo.get_job(job.id).result_path
    assert repo.get_job(job.id).metadata["error_kind"] == "direct_cutout"
    with pytest.raises(GenerationJobConflict):
        worker.run_job(tmp_path, job.id)
    with pytest.raises(GenerationJobConflict):
        repo.retry_failed_job(job.id)
    assert len(calls) == 1


def test_direct_resizes_and_overlay_checks_origin(tmp_path, direct, monkeypatch):
    repo, worker, job = direct
    monkeypatch.setattr(worker, "_collect_image", lambda *a, **kw: (
        base64.b64encode(png(transparent((240, 160)))).decode(), {}))
    first = worker.run_job(tmp_path, job.id)
    assert first.metadata["pixel_size"] == "120x80"
    assert first.metadata["direct_pixel_size"] == "240x160"
    result = worker.run_job(tmp_path, repo.create_job(overlay_request(first)).id)
    with pytest.raises(GenerationJobConflict):
        repo.create_job(overlay_request(result))
    wrong = overlay_request(first)
    wrong.parameters["input_images"][1]["result_path"] = result.parameters["input_images"][1]["result_path"]
    with pytest.raises(GenerationJobConflict):
        repo.create_job(wrong)
    with pytest.raises(GenerationJobConflict):
        repo.discard_and_retry_job(first.id)


def test_direct_rechecks_input_when_job_runs(tmp_path, direct, monkeypatch):
    repo, worker, job = direct
    monkeypatch.setattr(worker, "_collect_image", lambda *a, **kw: pytest.fail("Changed input reached provider"))
    (tmp_path / job.parameters["input_images"][0]["result_path"]).write_bytes(png(transparent()))
    with pytest.raises(GenerationJobConflict):
        worker.run_job(tmp_path, job.id)


def test_direct_request_has_one_oriented_frame_without_source_metadata():
    photo = source()
    exif = Image.Exif()
    exif[274] = 6
    exif[270] = "private caption"
    with_tags = BytesIO()
    photo.save(with_tags, "PNG", exif=exif)
    with Image.open(BytesIO(direct_input(with_tags.getvalue()))) as sent:
        assert sent.size == (80, 120)
        assert not sent.getexif()
        assert not sent.is_animated
        assert sent.getpixel((39, 55)) == (0, 0, 0, 0)
        assert sent.getpixel((39, 60)) == (50, 80, 87, 128)


def test_color_profile_is_local_and_partial_source_is_not_an_opaque_core():
    photo = source()
    photo.putpixel((71, 35), (151, 83, 29, 248))
    profile = ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes()
    photo.info["icc_profile"] = profile
    raw = png(photo)
    with Image.open(BytesIO(direct_input(raw))) as sent:
        assert "icc_profile" not in sent.info
    prepared, _ = prepare_direct(raw, png(transparent()))
    published = overlay_original(prepared, raw)
    with Image.open(BytesIO(published)) as result:
        assert result.info["icc_profile"] == profile
        assert result.getpixel((71, 35)) == (56, 85, 82, 248)
        assert result.getpixel((43, 35)) == (50, 80, 87, 254)


@pytest.mark.parametrize("color,reason", [((220, 249, 253, 254), "align"), ((50, 80, 87, 181), "interior")])
def test_reject_overlay_without_matching_opaque_core(color, reason):
    wrong = transparent()
    wrong.paste(color, (30, 10, 90, 70))
    with pytest.raises(ValueError, match=reason):
        overlay_original(png(wrong), png(source()))


def test_direct_gallery_history_and_private_save(tmp_path, monkeypatch):
    repo = GenerationJobRepository(tmp_path)
    orig = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="Original"))
    repo.stage_result(orig.id, png(source()), "original.png")
    card = repo.accept_result_as_new_item(orig.id, GenerationJobAcceptAsNewItemRequest(title="Photo")).item
    params = {"input_images": [{"source": "library", "image_id": card.images[0].id}],
              "image_edit": {"mode": "cutout", "method": "direct"}}
    payload = GenerationJobCreate(mode="image_edit", provider=PROVIDER_ID, source_item_id=card.id,
                                  prompt_text="Direct", parameters=params)
    worker = OpenAICodexNativeProvider()
    calls = []

    def collect(*args, **kw):
        calls.append(1)
        return base64.b64encode(png(transparent())).decode(), {}

    monkeypatch.setattr(worker, "_collect_image", collect)
    receipt = str(uuid4())
    job = repo.create_job(payload, request_id=receipt)
    first = worker.run_job(tmp_path, job.id)
    assert repo.create_job(payload, request_id=receipt).id == first.id
    accepted = repo.accept_result_as_new_item(first.id, GenerationJobAcceptAsNewItemRequest(
        title="Direct", include_reference_images=True,
    )).item
    assert len(accepted.images) == 1
    provenance = accepted.prompts[0].provenance["parameters"]
    assert "input_images" not in provenance and provenance["image_edit"] == params["image_edit"]
    assert accepted.images[0].file_sha256 == first.result_sha256
    reopened = repo.get_job(first.id)
    local = worker.run_job(tmp_path, repo.create_job(overlay_request(reopened)).id)
    assert local.metadata["generation_route"] == "local" and len(calls) == 1
    snapshot = first.parameters["input_images"][0]["result_path"]
    new_job = repo.create_job(request([snapshot], params["image_edit"]))
    assert new_job.parameters["input_images"][0]["result_path"] != snapshot
    (tmp_path / snapshot).write_bytes(png(transparent()))
    with pytest.raises(GenerationJobConflict):
        repo.create_job(request([snapshot], params["image_edit"]))
    with pytest.raises(GenerationJobConflict):
        repo.create_job(overlay_request(reopened))
    assert len(calls) == 1


@pytest.mark.parametrize("index", [0, 1])
def test_overlay_rechecks_both_private_copies_before_execution(tmp_path, direct, monkeypatch, index):
    repo, worker, job = direct
    monkeypatch.setattr(worker, "_collect_image", lambda *a, **kw: (base64.b64encode(png(transparent())).decode(), {}))
    first = worker.run_job(tmp_path, job.id)
    pending = repo.create_job(overlay_request(first))
    (tmp_path / pending.parameters["input_images"][index]["result_path"]).write_bytes(png(Image.new("RGBA", (120, 80))))
    monkeypatch.setattr(worker, "_collect_image", lambda *a, **kw: pytest.fail("Overlay reached provider"))
    with pytest.raises(GenerationJobConflict):
        worker.run_job(tmp_path, pending.id)
    assert repo.get_job(pending.id).status == "failed"


def test_direct_skips_empty_source_before_contact(tmp_path, monkeypatch):
    repo = GenerationJobRepository(tmp_path)
    origin = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="Invisible"))
    first = repo.stage_result(origin.id, png(Image.new("RGBA", (120, 80), (134, 82, 55, 0))), "empty.png")
    direct = repo.create_job(request([first.result_path], {"mode": "cutout", "method": "direct"}))
    worker = OpenAICodexNativeProvider()
    monkeypatch.setattr(worker, "_collect_image", lambda *a, **kw: pytest.fail("Empty input reached provider"))
    with pytest.raises(CodexNativeAuthError, match="Direct input"):
        worker.run_job(tmp_path, direct.id)
    assert repo.get_job(direct.id).metadata["error_kind"] == "direct_input"


def test_direct_caps_reencoded_data_without_shrinking_the_saved_frame(monkeypatch):
    rgb = random.Random(17).randbytes(360 * 240 * 3)
    source = png(Image.frombytes("RGB", (360, 240), rgb))
    monkeypatch.setattr("backend.services.direct_cutout.MAX_API_UPLOAD_BYTES", 128 * 1024)
    outgoing = direct_input(source)
    assert len(outgoing) <= 128 * 1024
    with Image.open(BytesIO(outgoing)) as sent:
        assert sent.width < 360 and abs(sent.width / sent.height - 1.5) < .015
        result, _ = prepare_direct(source, png(transparent(sent.size)))
    with Image.open(BytesIO(result)) as final:
        assert final.size == (360, 240)


def test_stale_queued_claim_cannot_resend_failed_direct(tmp_path, direct, monkeypatch):
    repo, worker, job = direct
    original_claim = GenerationJobRepository.mark_running
    waiting = Event()
    release = Event()
    calls = []

    def pause_first_claim(self, job_id, **options):
        if not waiting.is_set():
            waiting.set()
            assert release.wait(10)
        return original_claim(self, job_id, **options)

    def opaque(*args, **kwargs):
        calls.append(1)
        return base64.b64encode(png(Image.new("RGB", (120, 80), "white"))).decode(), {}

    monkeypatch.setattr(worker, "_collect_image", opaque)
    monkeypatch.setattr(GenerationJobRepository, "mark_running", pause_first_claim)
    with ThreadPoolExecutor(max_workers=1) as pool:
        stale = pool.submit(worker.run_job, tmp_path, job.id)
        try:
            assert waiting.wait(10)
            with pytest.raises(CodexNativeAuthError):
                worker.run_job(tmp_path, job.id)
        finally:
            release.set()
        with pytest.raises(GenerationJobConflict):
            stale.result(timeout=10)
    assert repo.get_job(job.id).status == "failed"
    assert len(calls) == 1
