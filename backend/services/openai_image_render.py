"""Common image preparation and compositing. No credential or HTTP access."""
from __future__ import annotations

import base64
import binascii
import hashlib
from io import BytesIO
from pathlib import Path
import re
from typing import Any

from PIL import Image, UnidentifiedImageError

from backend.schemas import GenerationJobRecord
from backend.services.generation_jobs import (
    OPENAI_IMAGES_PROVIDER, GenerationJobConflict, GenerationJobRepository, is_canvas_edit, is_direct_cutout,
    canvas_source_sha256, reported_image_quality, resolve_generation_input_image_path,
)
from backend.services.direct_cutout import DirectCutoutError, direct_input, overlay_original, prepare_direct
from backend.services.image_store import MAX_IMAGE_PIXELS

MAX_INPUT_IMAGES = 4

DIRECT_CUTOUT_PROMPT = (
    "Remove only the background from this exact image. Return a true transparent PNG with an alpha channel. "
    "Keep the entire main subject in the original position, scale, aspect ratio and framing, including fine "
    "hair, clothing, accessories, lettering and small details. Preserve identity, expression, texture, colors "
    "and existing transparency. No retouching, redraw, recentering, cropping, border, shadow or checkerboard. "
    "Remove background color spill from the edges without cutting off wisps."
)


def image_report(image: dict, envelope: dict) -> dict[str, Any]:
    """Only recorded provider observations, never requested values or a raw response."""
    reported = {}
    quality = reported_image_quality(image, envelope)
    if quality:
        reported["reported_quality"] = quality
    size, model = envelope.get("size"), envelope.get("model")
    if isinstance(size, str) and re.fullmatch(r"auto|[0-9]{1,5}x[0-9]{1,5}", size):
        reported["reported_size"] = size
    if isinstance(model, str) and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}", model) and not model.startswith("sk-"):
        reported["reported_model"] = model
    raw_usage = envelope.get("usage")
    if isinstance(raw_usage, dict):
        usage = {
            k: v for k, v in raw_usage.items()
            if k in {"input_tokens", "output_tokens", "total_tokens"} and type(v) is int and 0 <= v < 2**53
        }
        if usage:
            reported["usage"] = usage
    return reported


def _data_url_from_bytes(data: bytes, *, mime_type: str = "image/png") -> str:
    return f"data:{mime_type};base64,{base64.b64encode(data).decode('ascii')}"


def _decode_data_url(data_url: str) -> tuple[bytes, str]:
    header, _, encoded = data_url.partition(",")
    if not header.startswith("data:image/") or not encoded:
        raise ValueError("Generation edit input image must be a data URL image")
    mime_type = header.removeprefix("data:").split(";", 1)[0] or "image/png"
    try:
        data = base64.b64decode(encoded, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValueError("Generation edit input image contains invalid image data") from exc
    _validate_input_image_bytes(data)
    return data, mime_type


def _validate_input_image_bytes(data: bytes) -> None:
    try:
        with Image.open(BytesIO(data)) as image:
            width, height = image.size
            if width * height > MAX_IMAGE_PIXELS:
                raise ValueError(f"Generation edit input image is too large: {width}x{height}")
            image.verify()
    except (UnidentifiedImageError, OSError) as exc:
        raise ValueError("Generation edit input image contains invalid image data") from exc


CODEX_SIZES = {
    "square": "1024x1024",
    "3:2": "1536x1024",
    "2:3": "1024x1536",
    "1:1": "1024x1024",
    "3:4": "1024x1536",
    "portrait": "1024x1536",
    "9:16": "1024x1536",
    "4:3": "1536x1024",
    "landscape": "1536x1024",
    "16:9": "1536x1024",
}
CHATGPT_ASPECT_RATIO_OPTIONS = {"1:1", "3:4", "9:16", "4:3", "16:9", "3:2", "2:3"}
ASPECT_RATIO_ALIASES = {
    "square": "1:1",
    "portrait": "3:4",
    "landscape": "4:3",
}


def _normalize_requested_aspect_ratio(value: Any) -> str:
    aspect = str(value or "auto").strip().lower()
    if aspect == "auto":
        return "auto"
    return ASPECT_RATIO_ALIASES.get(aspect, aspect if aspect in CHATGPT_ASPECT_RATIO_OPTIONS else "1:1")


def _aspect_ratio_instruction(aspect_ratio: str) -> str:
    return f"Make the aspect ratio {aspect_ratio}."


def _prompt_with_aspect_ratio_instruction(prompt: str, aspect_ratio: str, enabled: bool) -> tuple[str, str | None]:
    if not enabled:
        return prompt, None
    instruction = _aspect_ratio_instruction(aspect_ratio)
    if prompt.rstrip().endswith(instruction):
        return prompt, instruction
    return f"{prompt.rstrip()}\n\n{instruction}", instruction


def _reference_bytes(job: GenerationJobRecord, spec: dict, path: Path) -> bytes:
    data = path.read_bytes()
    # Older queued subscription edits predate snapshot hashes.
    verified = (job.provider == OPENAI_IMAGES_PROVIDER or is_direct_cutout(job.parameters)
                or (is_canvas_edit(job.parameters) and "source_sha256" in spec)
                or (job.parameters.get("image_edit") or {}).get("mode") in ("refine", "local_cutout"))
    owner = job.metadata.get("legacy_edit_source_id", job.id) if is_canvas_edit(job.parameters) else job.id
    if verified and (
        Path(spec["result_path"]).parts[:2] != ("generation-references", owner)
        or hashlib.sha256(data).hexdigest() != spec.get("source_sha256")
    ):
        raise GenerationJobConflict("The selected image changed before sending")
    return data


def _input_image_data_urls(job, library_path: Path) -> list[dict[str, Any]]:
    raw_images = job.parameters.get("input_images") if isinstance(job.parameters, dict) else None
    if not isinstance(raw_images, list):
        return []
    if len(raw_images) > MAX_INPUT_IMAGES:
        raise ValueError(f"Generation edit supports up to {MAX_INPUT_IMAGES} input images")
    input_images: list[dict[str, Any]] = []
    repo = GenerationJobRepository(library_path)
    for index, raw in enumerate(raw_images):
        if not isinstance(raw, dict):
            continue
        name = str(raw.get("name") or f"input-{index + 1}.png")
        source = str(raw.get("source") or "uploaded")
        image_id = raw.get("image_id")
        if source == "library" and isinstance(image_id, str) and image_id:
            try:
                result_path = raw.get("result_path")
                if isinstance(result_path, str) and result_path:
                    image_path, mime_type = resolve_generation_input_image_path(
                        library_path,
                        result_path,
                        allowed_roots={"generation-references"},
                    )
                else:
                    _, image_path, mime_type = repo.resolve_library_reference(image_id)
            except GenerationJobConflict as exc:
                raise ValueError(str(exc)) from exc
            input_images.append({"type": "input_image", "image_url": _data_url_from_bytes(_reference_bytes(job, raw, image_path), mime_type=mime_type), "name": name, "source": source, "image_id": image_id})
            continue
        data_url = raw.get("data_url")
        if isinstance(data_url, str) and data_url:
            data, mime_type = _decode_data_url(data_url)
            input_images.append({"type": "input_image", "image_url": _data_url_from_bytes(data, mime_type=mime_type), "name": name, "source": source})
            continue
        result_path = raw.get("result_path")
        if isinstance(result_path, str) and result_path:
            try:
                image_path, mime_type = resolve_generation_input_image_path(library_path, result_path)
            except GenerationJobConflict as exc:
                raise ValueError(str(exc)) from exc
            input_images.append({"type": "input_image", "image_url": _data_url_from_bytes(_reference_bytes(job, raw, image_path), mime_type=mime_type), "name": name, "source": source, "result_path": result_path})
    return input_images

def render_image(
    job: GenerationJobRecord, library_path: Path, *, auth_mode: str, image_model: str,
    quality: str, sizes: dict[str, str], collect_image, allow_ratio_prompt: bool = False,
) -> tuple[bytes, dict[str, Any]]:
    prompt = (job.edited_prompt_text or job.prompt_text or "").strip()
    parameters = job.parameters or {}
    requested_aspect_ratio = _normalize_requested_aspect_ratio(
        parameters.get("requested_aspect_ratio") or parameters.get("aspect_ratio")
    )
    injection_enabled = (allow_ratio_prompt and bool(parameters.get("aspect_ratio_prompt_injection", True))
                         and requested_aspect_ratio != "auto")
    size = None if requested_aspect_ratio == "auto" or injection_enabled else sizes[requested_aspect_ratio]
    effective_prompt, aspect_ratio_instruction = _prompt_with_aspect_ratio_instruction(
        prompt,
        requested_aspect_ratio,
        injection_enabled,
    )
    from backend.services.image_edit import (
        validate_edit, prepare_selection, prepare_erase, composite_selection, prepare_notes,
        composite_note_frame, prepare_pin_matte, prepare_whole, composite_whole, prepare_marks, composite_marks,
    )
    from backend.services.image_edit_pixels import checked_edit_frame, provider_grid, provider_png
    validate_edit(parameters, job.provider)
    edit = parameters.get("image_edit", {})
    edit_mode = edit.get("mode")
    direct = is_direct_cutout(parameters)
    selection_context = None
    notes_context = None
    marks_context = None
    whole_context = None
    original_data = None
    local_output = None
    if direct or edit_mode in ("refine", "local_cutout"):
        # Load verified copies once. Only Direct serializes a visible
        # image for the provider. Overlay and brush work stay local.
        from backend.services.image_edit_tools import refine_cutout, remove_solid_background
        input_images = parameters["input_images"]

        def load_copy(spec):
            path, _ = resolve_generation_input_image_path(
                library_path, spec["result_path"], allowed_roots={"generation-references"},
            )
            return _reference_bytes(job, spec, path)

        current = load_copy(input_images[0])
        if direct:
            original_data = current
            input_images = [{"image_url": _data_url_from_bytes(direct_input(current))}]
        elif edit_mode == "local_cutout" and edit["method"] == "subject":
            from backend.services.local_cutout import extract_subject
            local_output = extract_subject(current)
        elif edit_mode == "local_cutout" and edit["method"] == "solid":
            local_output = remove_solid_background(current)
        elif edit_mode == "refine" and edit.get("method") == "overlay":
            local_output = overlay_original(current, load_copy(input_images[1]))
        else:
            source = load_copy(input_images[1]) if edit_mode == "refine" else current
            local_output = refine_cutout(current, source, edit["strokes"])
        size = None
    elif edit_mode == "resize" and parameters["input_images"][0].get("result_path"):
        # A local resize consumes the snapshot, never a serialized upload.
        input_images = parameters["input_images"]
        spec = input_images[0]
        library_copy = spec.get("source") == "library" and spec.get("image_id")
        path, _ = resolve_generation_input_image_path(
            library_path, spec["result_path"], allowed_roots={"generation-references"} if library_copy else None,
        )
        original_data = _reference_bytes(job, spec, path)
        _validate_input_image_bytes(original_data)
    elif is_canvas_edit(parameters) and parameters["input_images"][0].get("result_path"):
        # Avoid a base64 round trip for local snapshots. Only normalized working
        # frames, never the original upload or its EXIF, go on the wire.
        spec = parameters["input_images"][0]
        path, _ = resolve_generation_input_image_path(library_path, spec["result_path"])
        if not spec.get("source_sha256") and (spec.get("cloned_from_library")
                or spec.get("cloned_from_generation_result") or job.metadata.get("reference_image_copies")):
            spec = {**spec, "source_sha256": canvas_source_sha256(job, spec, library_path)}
        original_data = _reference_bytes(job, spec, path)
    else:
        input_images = _input_image_data_urls(job, library_path)
        if edit_mode:
            original_data, _ = _decode_data_url(input_images[0]["image_url"])
    if edit_mode == "whole":
        clean, whole_context = prepare_whole(original_data, edit)
        input_images = [{"image_url": _data_url_from_bytes(clean)}]
        if whole_context is not None:
            effective_prompt += ("\nKeep the exact original framing, dimensions and camera position. "
                                 "Make the requested changes without shifting details or redrawing unrelated text.")
            size = None
    elif edit_mode in ("selection", "erase"):
        if edit_mode == "erase":
            crop, mask, selection_context = prepare_erase(original_data, edit)
            input_images = [{"image_url": _data_url_from_bytes(value)} for value in (crop, mask)]
            effective_prompt = ("Edit the FIRST clean image. The SECOND image is a position-matched mask: white is the exact area to erase and black is protected. "
                                "Remove content only within the white area and inpaint the background. Continue surrounding lines across the hole at their exact angles, "
                                "spacing and phase; match local grain, focus and lighting. Keep the protected context pixel-aligned: "
                                "no reframing, scale change, texture smoothing or movement. "
                                "Return only the clean edited image, never the mask or its colors.")
        else:
            crop, selection_context = prepare_selection(original_data, edit)
            input_images = [{"image_url": _data_url_from_bytes(crop)}]
            effective_prompt = prompt
        size = "1024x1024"
    elif edit_mode == "notes":
        if any(note["kind"] == "pin" for note in edit["notes"]):
            clean, guide, effective_prompt, notes_context = prepare_notes(original_data, edit)
        else:
            clean, guide, effective_prompt, marks_context = prepare_marks(original_data, edit)
        input_images = [{"image_url": _data_url_from_bytes(data)} for data in (clean, guide)]
        size = None
    elif direct:
        effective_prompt = DIRECT_CUTOUT_PROMPT
        aspect_ratio_instruction = None
        size = None
    elif edit_mode == "cutout":
        from backend.services.image_edit_tools import try_flat_cutout
        local_output = try_flat_cutout(original_data)
        effective_prompt = ("Return only a grayscale foreground alpha matte for the supplied image, at exactly the same framing and aspect ratio. "
                            "White (255) means foreground to keep; black (0) means background to remove; gray is only for soft edges or partial transparency. "
                            "Do not redraw, recolor, move, crop, or include the original image, text or a checkerboard. Output only the grayscale matte image.")
        size = None
    elif edit_mode == "resize":
        from backend.services.image_edit_tools import resize
        local_output = resize(original_data, edit["width"], edit["height"])
        size = None
    if local_output is not None:
        image_bytes = local_output
        effective_prompt = "Local " + edit_mode
        reported = {}
    else:
        image_b64, reported = collect_image(
            effective_prompt,
            size=size,
            quality=quality,
            image_model=image_model,
            input_images=input_images,
            **({"transparent": True} if direct else {}),
        )
        try:
            image_bytes = base64.b64decode(image_b64, validate=True)
        except (binascii.Error, ValueError) as exc:
            if direct:
                raise DirectCutoutError("Direct did not return a readable transparent PNG") from exc
            raise ValueError("Image response contained invalid image data") from exc
    if whole_context is not None:
        image_bytes = composite_whole(image_bytes, whole_context)
    if selection_context is not None:
        image_bytes = composite_selection(image_bytes, selection_context, erase=edit_mode == "erase")
    if marks_context is not None:
        image_bytes = composite_marks(image_bytes, marks_context)
    if notes_context is not None:
        # Validate before any matte request and reuse the same oriented,
        # color-managed frame for compositing.
        proposal = checked_edit_frame(image_bytes, notes_context[0])
        matte_bytes = None
        if notes_context[2]:
            from backend.services.image_edit_instances import instance_recolor
            matte_url = (input_images[1]["image_url"] if instance_recolor(notes_context)
                         else _data_url_from_bytes(provider_png(proposal, grid=provider_grid(notes_context[0].size))))
            matte_b64, matte_report = collect_image(
                prepare_pin_matte(notes_context),
                size=None,
                quality=quality,
                image_model=image_model,
                input_images=[{"image_url": input_images[0]["image_url"]}, {"image_url": matte_url}],
            )
            if "usage" in matte_report:
                reported["matte_usage"] = matte_report["usage"]
            try:
                matte_bytes = base64.b64decode(matte_b64, validate=True)
            except (binascii.Error, ValueError) as exc:
                raise ValueError("Image response contained invalid object matte data") from exc
        image_bytes = composite_note_frame(proposal, notes_context, matte_bytes)
    if direct:
        image_bytes, reported["direct_pixel_size"] = prepare_direct(original_data, image_bytes)
    elif edit_mode == "cutout" and local_output is None:
        from backend.services.image_edit_tools import apply_matte
        image_bytes = apply_matte(original_data, image_bytes)
    with Image.open(BytesIO(image_bytes)) as image:
        pixel_size = f"{image.width}x{image.height}"
    metadata = {
        **reported,
        "generation_route": "local" if local_output is not None else "images",
        "pixel_size": pixel_size,
        "provider": job.provider,
        "auth_mode": auth_mode,
        "model": image_model,
        "image_model": image_model,
        "size": size or "auto",
        "quality": quality,
        "requested_aspect_ratio": requested_aspect_ratio,
        "aspect_ratio_prompt_injection": aspect_ratio_instruction,
        "effective_prompt": effective_prompt,
        "native_size_parameter": size,
        "source_job_id": job.id,
        "mode": "image_edit" if input_images else "text_to_image",
        "input_image_count": len(input_images),
    }
    return image_bytes, metadata
