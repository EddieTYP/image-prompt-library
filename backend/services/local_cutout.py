"""Optional CPU foreground extraction. No downloads, credentials or provider fallback."""
import hashlib
from importlib.util import find_spec
import os
from pathlib import Path
from threading import Lock

from PIL import Image

from backend.services.image_edit import open_edit_image
from backend.services.image_edit_tools import composite_matte

# Qin et al., DIS / IS-Net. Only the isnet-general-use.onnx build linked in
# docs/GENERATION.md is accepted. Never load a model supplied by a client.
_MODEL_BYTES = 178_648_008
_MODEL_SHA256 = "60920e99c45464f2ba57bee2ad08c919a52bbf852739e96947fbb4358c0d964a"
_UNAVAILABLE = "Local subject extraction is unavailable. Use the manual brush or check the local model."
_inference = Lock()


def _configured_file():
    path = Path(os.environ.get("IMAGE_PROMPT_LIBRARY_CUTOUT_MODEL", ""))
    try:
        if (path.is_absolute() and path.is_file() and path.stat().st_size == _MODEL_BYTES
                and find_spec("onnxruntime") and find_spec("numpy")):
            return path
    except (OSError, ValueError, ImportError):
        pass
    return None


def subject_configured() -> bool:
    # Keep opening the editor cheap. Verify the exact bytes at execution.
    return _configured_file() is not None


def _predict(image, path):
    import numpy as np
    import onnxruntime as ort

    with path.open("rb") as stream:
        model = stream.read(_MODEL_BYTES + 1)
    if hashlib.sha256(model).hexdigest() != _MODEL_SHA256:
        raise ValueError(_UNAVAILABLE)
    ort.disable_telemetry_events()
    options = ort.SessionOptions()
    options.intra_op_num_threads = min(4, os.cpu_count() or 1)
    options.inter_op_num_threads = 1
    options.enable_cpu_mem_arena = False
    session = ort.InferenceSession(model, options, providers=["CPUExecutionProvider"])
    # The network is trained on stretched square RGB inputs. Composite
    # transparency only for inference, so hidden RGB cannot become a subject.
    square = image.resize((1024, 1024), Image.Resampling.LANCZOS)
    rgb = Image.new("RGB", square.size, "white")
    rgb.paste(square, mask=square.getchannel("A"))
    pixels = np.asarray(rgb, dtype=np.float32)
    pixels /= max(float(pixels.max()), 1)
    pixels -= .5
    tensor = np.ascontiguousarray(pixels.transpose(2, 0, 1)[None])
    result = session.run([session.get_outputs()[0].name], {session.get_inputs()[0].name: tensor})[0]
    if result.shape != (1, 1, 1024, 1024) or not np.isfinite(result).all():
        raise ValueError(_UNAVAILABLE)
    # Do not stretch a featureless or weak prediction into a confident mask.
    return Image.fromarray((np.clip(result[0, 0], 0, 1) * 255 + .5).astype(np.uint8))


def extract_subject(data: bytes) -> bytes:
    # Limit peak memory across tabs. The session lives only for this operation.
    with _inference:
        path = _configured_file()
        if path is None:
            raise ValueError(_UNAVAILABLE)
        image = open_edit_image(data)
        try:
            mask = _predict(image, path)
        except Exception:
            # Runtime diagnostics can contain host paths. Never send them to clients.
            raise ValueError(_UNAVAILABLE) from None
        return composite_matte(image, mask)
