"""Loopback-only library for the browser editor regression; never use a real provider."""
import base64
import os
import sys
import tempfile
from io import BytesIO
from pathlib import Path

import httpx
import uvicorn
from PIL import Image


def main():
    root = tempfile.mkdtemp(prefix="editor-browser-")
    os.environ["IMAGE_PROMPT_LIBRARY_PATH"] = root
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    from backend.main import create_app
    from backend.schemas import GenerationJobAcceptAsNewItemRequest, GenerationJobCreate
    from backend.services.generation_jobs import GenerationJobRepository
    from backend.services.openai_codex_native import CodexNativeAuthStore, PROVIDER_ID, OpenAICodexNativeProvider
    from backend.services.xai_grok_oauth import GrokOAuthAuthStore

    def forbidden(*args, **kwargs):
        raise AssertionError("Browser regression attempted an external request")
    httpx.Client.send = forbidden
    CodexNativeAuthStore.status = lambda *_: dict(provider=PROVIDER_ID, available=True, authenticated=True,
        configured=True, state="connected", can_generate=True, features={"image_edit": True, "text_to_image": True})
    GrokOAuthAuthStore.status = lambda *_: dict(provider="xai_grok_oauth", available=False, authenticated=False, can_generate=False, features={})
    def image_response(self, prompt, *, input_images, **kwargs):
        if not input_images and "Fresh single editor control" in prompt:
            out = BytesIO()
            Image.new("RGB", (320, 240), "teal").save(out, format="PNG")
            return base64.b64encode(out.getvalue()).decode(), {}
        if "unanchored test boundary" in prompt:
            raise ValueError("Semantic matte contains an unanchored region; mark a region covering both the original object and destination, then try again")
        if "inpaint" in prompt.lower() or "remove" in prompt.lower():
            # Fixed provider response; the real erase compositor must still run.
            with Image.open(BytesIO(base64.b64decode(input_images[0]["image_url"].split(",")[1]))) as source:
                out = BytesIO()
                Image.new("RGB",source.size,(248,247,246)).save(out,format="PNG")
            return base64.b64encode(out.getvalue()).decode(), {}
        raise ValueError("Deliberate provider failure for browser recovery")
    OpenAICodexNativeProvider._collect_image = image_response
    repo = GenerationJobRepository(Path(root))
    for title, size, color in [("Canvas control", (320,240), "white"), ("Flat control", (120,80), "white")]:
        im = Image.new("RGBA", size, color)
        if title == "Canvas control":
            im.paste((0,0,0,0), (0,0,35,35))
        else:
            im.paste((58,70,90,255), (28,15,91,65))
        buf=BytesIO()
        im.save(buf, format="PNG")
        job=repo.create_job(GenerationJobCreate(provider="manual_upload",prompt_text=title))
        repo.stage_result(job.id,buf.getvalue(),"source.png",{})
        repo.accept_result_as_new_item(job.id,GenerationJobAcceptAsNewItemRequest(title=title,notes=""))
    batch = repo.create_job_set(GenerationJobCreate(provider=PROVIDER_ID, prompt_text="Result editor control"), 3)
    for job, color in zip(batch.jobs, ("navy", "seagreen", "sienna")):
        out = BytesIO()
        Image.new("RGB", (320, 240), color).save(out, format="PNG")
        repo.stage_result(job.id, out.getvalue(), "control.png", {})
    app = create_app(root, frontend_dist_path=os.environ.get("EDITOR_FRONTEND_DIST"))
    uvicorn.run(app, host="127.0.0.1", port=0, access_log=False)


if __name__ == "__main__":
    main()
