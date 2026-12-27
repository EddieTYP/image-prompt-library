"""Loopback-only library for the browser editor regression; never use a real provider."""
import asyncio
import base64
import json
import os
import secrets
import socket
import sys
import tempfile
import threading
from io import BytesIO
from pathlib import Path

import httpx
import uvicorn
from PIL import Image


def main():
    root = tempfile.mkdtemp(prefix="editor-browser-")
    os.environ["IMAGE_PROMPT_LIBRARY_PATH"] = root
    os.environ["BACKEND_HOST"] = "127.0.0.1"
    # Align a locally built UI with its fixture instead of navigating mid-test.
    if os.getenv("VITE_APP_VERSION"):
        os.environ["IMAGE_PROMPT_LIBRARY_VERSION"] = os.environ["VITE_APP_VERSION"]
    os.environ.pop("IMAGE_PROMPT_LIBRARY_API_GATE", None)
    for setting in ("AUTH_PATH", "GROK_AUTH_PATH", "CONFIG_PATH"):
        os.environ["IMAGE_PROMPT_LIBRARY_" + setting] = str(Path(root).with_suffix("." + setting + ".json"))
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
    api_calls = []
    if "--api-only" in sys.argv:
        CodexNativeAuthStore.status = lambda *_: dict(
            provider=PROVIDER_ID, available=False, authenticated=False, configured=True,
            state="not_connected", can_generate=False, features={"image_edit": True, "text_to_image": True},
        )

        def api_stub(self, request, **kwargs):
            assert request.method == "POST"
            assert str(request.url) in (
                "https://api.openai.com/v1/images/generations", "https://api.openai.com/v1/images/edits",
            )
            assert request.headers["authorization"] == "Bearer sk-proj-" + "browser-fixture-only"
            assert "chatgpt-account-id" not in request.headers
            body = json.loads(request.content)
            api_calls.append({"path": request.url.path, "quality": body["quality"], "model": body["model"],
                              "size": body["size"], "images": len(body.get("images", []))})
            if "auth control" in body["prompt"]:
                return httpx.Response(401, json={"error": {"code": "invalid_api_key"}})
            if "quota control" in body["prompt"]:
                return httpx.Response(429, json={"error": {"code": "insufficient_quota"}})
            if "timeout control" in body["prompt"]:
                raise httpx.ReadTimeout("simulated after dispatch")
            buf = BytesIO()
            if body.get("background") == "transparent":
                assert body["output_format"] == "png" and body["n"] == 1
                assert len(body["images"]) == 1 and body["store"] is False
                return cutout_fixture((120, 80), api_model=body["model"])
            Image.new("RGB", (300, 210), (68, 103, 111)).save(buf, "PNG")
            return httpx.Response(200, json={
                "data": [{"b64_json": base64.b64encode(buf.getvalue()).decode()}],
                "model": body["model"], "quality": "medium", "size": "300x210",
                "usage": {"input_tokens": 22, "output_tokens": 133, "total_tokens": 155},
            })

        httpx.Client.send = api_stub
    release_preview = threading.Event()

    def cutout_fixture(size, api_model=None):
        out = BytesIO()
        result = Image.new("RGBA", size, "white")
        if size == (120, 80):
            result.paste((0, 0, 0, 0), (0, 0, 120, 80))
            result.paste((67, 80, 100, 254), (28, 15, 91, 65))
        result.save(out, "PNG")
        data = base64.b64encode(out.getvalue()).decode()
        if api_model:
            return httpx.Response(200, json={
                "data": [{"b64_json": data}], "model": api_model, "quality": "medium", "size": "120x80",
            })
        return data, {"reported_quality": "medium"}

    def image_response(self, prompt, *, input_images, **kwargs):
        if "Hold gallery preview" in prompt:
            if input_images or not release_preview.wait(timeout=60):
                raise AssertionError("Expected a text-only preview and an explicit test release")
        if not input_images and ("Fresh single editor control" in prompt or "Hold gallery preview" in prompt):
            out = BytesIO()
            Image.new("RGB", (320, 240), "teal").save(out, format="PNG")
            return base64.b64encode(out.getvalue()).decode(), {"reported_quality": "low"}
        if "unanchored test boundary" in prompt:
            raise ValueError("Semantic matte contains an unanchored region; mark a region covering both the original object and destination, then try again")
        if kwargs.get("transparent"):
            assert len(input_images) == 1 and "transparent PNG" in prompt
            with Image.open(BytesIO(base64.b64decode(input_images[0]["image_url"].split(",")[1]))) as source:
                return cutout_fixture(source.size)
        if "inpaint" in prompt.lower() or "remove" in prompt.lower():
            # Fixed provider response; the real erase compositor must still run.
            with Image.open(BytesIO(base64.b64decode(input_images[0]["image_url"].split(",")[1]))) as source:
                out = BytesIO()
                Image.new("RGB",source.size,(248,247,246)).save(out,format="PNG")
            return base64.b64encode(out.getvalue()).decode(), {"reported_quality": "low"}
        raise ValueError("Deliberate provider failure for browser recovery")
    OpenAICodexNativeProvider._collect_image = image_response
    if '--empty' not in sys.argv:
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
    # Exercise the actual storage/session boundary without ever writing an OS credential.
    from backend.services.openai_images_api import ImageAPISessions

    class FixtureVault:
        kind = "linux"
        value = None

        def permits(self, client, server):
            return True

        def read(self):
            return self.value

        def save(self, revision, secret):
            assert self.value is None
            self.value = (revision, secret)

        def remove(self):
            self.value = None

    app.state.image_api_sessions = ImageAPISessions(FixtureVault())

    @app.post("/test/image-api-calls")
    def image_api_calls():
        return api_calls

    @app.post("/test/release-preview")
    def release_gallery_preview():
        release_preview.set()
        return {"released": True}

    # Windows can assign a browser-blocked port (e.g. 6566) to port 0.
    # Hold a high loopback socket through startup instead of racing a second bind.
    async def serve(listener):
        server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", access_log=False))
        running = asyncio.create_task(server.serve(sockets=[listener]))
        while not server.started and not running.done():
            await asyncio.sleep(.01)
        if server.started:
            print(f"http://127.0.0.1:{listener.getsockname()[1]}", file=sys.stderr, flush=True)
        await running

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        for _ in range(64):
            try:
                listener.bind(("127.0.0.1", 49152 + secrets.randbelow(16384)))
                break
            except OSError:
                continue
        else:
            raise RuntimeError("Could not reserve a high loopback port")
        asyncio.run(serve(listener))


if __name__ == "__main__":
    main()
