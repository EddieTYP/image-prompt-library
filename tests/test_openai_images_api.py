"""Paid image requests must be deliberate, local, isolated and at most once."""
import base64
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
import json
from threading import Event
import time
from uuid import uuid4

import httpx
from fastapi.testclient import TestClient
from PIL import Image
import pytest

from backend.main import create_app
from backend.schemas import GenerationJobCreate
from backend.services.generation_jobs import GenerationJobRepository


ORIGIN = "http://127.0.0.1:8000"
SESSION = "/api/generation-providers/openai-images/session"
JOBS = "/api/generation-jobs"
SEND = JOBS + "/openai-images"
API = "openai_images_api"
MODEL = "gpt-image-2.6-sunburst"
KEY = "sk-proj-" + "synthetic-fixture-only" * 2


def image():
    out = BytesIO()
    Image.new("RGB", (32, 48), (72, 144, 215)).save(out, "PNG")
    return base64.b64encode(out.getvalue()).decode()


def payload(**params):
    return {
        "provider": API, "prompt_text": "Simple still life", "model": MODEL,
        "mode": "image_edit" if params.get("input_images") else "text_to_image",
        "parameters": {"quality": "medium", "requested_aspect_ratio": "1:1", **params},
    }


def connect_local(client):
    response = client.post(SESSION, headers={"Authorization": "Bearer " + KEY})
    assert response.status_code == 200, response.status_code
    assert response.headers["cache-control"] == "no-store"
    assert KEY not in response.text
    return response.json()["token"]


def confirm(token, count=1):
    return {"Authorization": "Bearer " + token, "Idempotency-Key": str(uuid4()),
            "X-Confirm-Image-Requests": str(count)}


def wait_job(client, job_id):
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        result = client.get(f"{JOBS}/{job_id}").json()
        if result["status"] not in {"queued", "running"}:
            return result
        time.sleep(.02)
    pytest.fail("image worker did not finish")


@pytest.fixture
def local(tmp_path, monkeypatch):
    monkeypatch.setenv("BACKEND_HOST", "127.0.0.1")
    monkeypatch.setenv("IMAGE_PROMPT_LIBRARY_AUTH_PATH", str(tmp_path / "absent.json"))
    monkeypatch.setenv("IMAGE_PROMPT_LIBRARY_GROK_AUTH_PATH", str(tmp_path / "absent-grok.json"))
    monkeypatch.setenv("OPENAI_API_KEY", "ambient-never-use")
    root = tmp_path / "library"
    with TestClient(create_app(root), base_url=ORIGIN, client=("127.0.0.1", 50123),
                    headers={"Origin": ORIGIN}) as client:
        yield client, root


@pytest.fixture(autouse=True)
def transport(monkeypatch):
    requests = []
    reply = {"data": [{"b64_json": image()}]}
    def post(self, url, **kwargs):
        requests.append((url, kwargs))
        assert self.trust_env is False and self.follow_redirects is False
        assert url.startswith("https://api.openai.com/v1/images/")
        if "_gate" in reply:
            entered, release = reply["_gate"]
            entered.set()
            assert release.wait(5)
        if "_timeout" in reply:
            raise httpx.ReadTimeout(KEY)
        return httpx.Response(reply.get("_code", 200), json={k: v for k, v in reply.items() if not k.startswith("_")})
    real = httpx.Client
    class Stub(real):
        pass
    monkeypatch.setattr(Stub, "post", post)
    monkeypatch.setattr(httpx, "Client", Stub)
    return requests, reply


@pytest.mark.parametrize("level", ["low", "medium", "high", "auto", "xhigh", "max"])
def test_api_quality_is_transmitted_and_response_is_independent(local, transport, level):
    client, root = local
    requests, reply = transport
    reply.update(quality="low", model=MODEL, size="32x48", secret=KEY,
                 usage={"input_tokens": 111, "output_tokens": 222, "total_tokens": 333, "extra": KEY})
    session = connect_local(client)
    assert not requests
    data = payload(quality=level)
    headers = confirm(session)
    created = client.post(SEND, json=data, headers=headers)
    assert created.status_code == 200
    result = wait_job(client, created.json()["id"])
    assert result["status"] == "succeeded"
    assert len(requests) == 1
    url, sent = requests[0]
    assert url.endswith("/generations")
    assert sent["json"] == {"model": MODEL, "prompt": data["prompt_text"], "size": "1024x1024",
                            "quality": level, "n": 1, "output_format": "png"}
    assert sent["headers"] == {"Authorization": "Bearer " + KEY}
    meta = result["metadata"]
    assert meta["quality"] == level and meta["reported_quality"] == "low"
    assert meta["usage"] == {"input_tokens": 111, "output_tokens": 222, "total_tokens": 333}
    assert meta["provider"] == API
    assert (result["result_width"], result["result_height"]) == (32, 48)
    assert KEY not in str(result) and session not in str(result)
    assert KEY.encode() not in (root / "db.sqlite").read_bytes()
    assert session.encode() not in (root / "db.sqlite").read_bytes()
    assert client.post(SEND, json=data, headers=headers).json()["id"] == result["id"]
    assert len(requests) == 1


def test_api_does_not_spend_on_generic_routes_or_missing_confirmation(local, transport):
    client, _ = local
    data = payload()
    token = connect_local(client)
    for path, body in [(JOBS, data), (JOBS + "/sets", {"count": 3, "job": data})]:
        assert client.post(path, json=body, headers=confirm(token)).status_code == 409
    for field in confirm(token):
        bad = confirm(token)
        del bad[field]
        assert client.post(SEND, json=data, headers=bad).status_code in (401, 403, 409, 422)
    assert client.post(SEND, json=data, headers=confirm("invalid")).status_code == 401
    assert client.post(SEND, json=data, headers=confirm(token, 2)).status_code == 409
    assert client.post(SEND, json=payload(quality="premium"), headers=confirm(token)).status_code == 409
    assert client.post(SEND, json=payload(url="https://example.com"), headers=confirm(token)).status_code == 409
    assert client.post(SEND, json={**data, "model": "gpt-image-1"}, headers=confirm(token)).status_code == 409
    assert client.get(JOBS).json()["total"] == 0
    assert not transport[0]


@pytest.mark.parametrize("headers", [
    {"Origin": "http://localhost:5177"}, {"Origin": "https://outside.example"},
    {"Origin": "null"}, {"Origin": ""}, {"Sec-Fetch-Site": "cross-site"},
    {"Forwarded": "for=127.0.0.1"}, {"X-Forwarded-Host": "localhost"},
])
def test_paid_actions_require_direct_local_origin(local, transport, headers):
    client, _ = local
    token = connect_local(client)
    response = client.post(SESSION, headers={**headers, "Authorization": "Bearer " + KEY})
    assert response.status_code == 403 and KEY not in response.text
    assert client.post(SEND, json=payload(), headers={**headers, **confirm(token)}).status_code == 403
    assert not transport[0]


def test_lan_session_and_ambient_key_are_rejected(tmp_path, monkeypatch, transport):
    app = create_app(tmp_path / "remote")
    headers = {"Origin": ORIGIN, "Authorization": "Bearer " + KEY}
    with TestClient(app, base_url=ORIGIN, client=("192.168.1.104", 49133)) as client:
        assert client.post(SESSION, headers=headers).status_code == 403
    with TestClient(app, base_url=ORIGIN, client=("127.0.0.1", 49134)) as client:
        assert client.post(SESSION, headers={"Authorization": "Bearer " + KEY}).status_code == 403
        monkeypatch.setenv("BACKEND_HOST", "0.0.0.0")
        assert client.post(SESSION, headers=headers).status_code == 403
    assert not transport[0]


def test_disconnect_and_expiry_reject_use_without_sending(local, transport, monkeypatch):
    from backend.services import openai_images_api
    client, _ = local
    token = connect_local(client)
    assert client.delete(SESSION, headers={"Authorization": "Bearer " + token}).is_success
    assert client.post(SEND, json=payload(), headers=confirm(token)).status_code == 401
    monkeypatch.setattr(openai_images_api, "SESSION_SECONDS", -1)
    expired = connect_local(client)
    assert client.post(SEND, json=payload(), headers=confirm(expired)).status_code == 401
    assert not transport[0]


@pytest.mark.parametrize("status,code,expected", [
    (401, "invalid_api_key", "api_auth"), (429, "insufficient_quota", "api_quota"),
    (403, "permission_denied", "api_access"), (429, "rate_limit", "rate_limited"),
    (400, "content_policy_violation", "policy_violation"), (400, "invalid", "api_request"),
    (503, "unavailable", "api_unconfirmed"), (302, "redirect", "api_unconfirmed"),
    (200, "invalid_image", "api_unconfirmed"), (None, "timeout", "api_unconfirmed"),
])
def test_charges_are_never_retried_or_routed_to_codex(local, transport, status, code, expected):
    client, root = local
    requests, reply = transport
    reply.update(_code=status, error={"code": code, "message": KEY}, data=[{"b64_json": "!"}])
    if not status:
        reply["_timeout"] = True
    token = connect_local(client)
    headers = confirm(token)
    created = client.post(SEND, headers=headers, json=payload()).json()
    result = wait_job(client, created["id"])
    assert result["status"] == "failed"
    assert result["metadata"]["error_kind"] == expected
    assert result["metadata"]["api_requests_started"] == 1
    assert KEY not in str(result) and KEY.encode() not in (root / "db.sqlite").read_bytes()
    for route in ("run", "retry", "discard-and-retry"):
        assert client.post(f"{JOBS}/{result['id']}/{route}").status_code == 409
    assert client.post(SEND, headers=headers, json=payload()).status_code == (401 if status == 401 else 200)
    assert len(requests) == 1


def test_single_attempt_under_concurrent_replay_and_shutdown_guard(local, transport):
    client, root = local
    requests, reply = transport
    entered, release = Event(), Event()
    reply["_gate"] = (entered, release)
    token = connect_local(client)
    headers = confirm(token)
    try:
        with ThreadPoolExecutor(max_workers=4) as pool:
            jobs = list(pool.map(lambda _: client.post(SEND, json=payload(), headers=headers).json(), range(4)))
        assert len({job["id"] for job in jobs}) == 1
        assert entered.wait(2)
        job_id = jobs[0]["id"]
        assert client.get(f"{JOBS}/{job_id}").json()["metadata"]["api_requests_started"] == 1
        assert client.post(SEND, json=payload(quality="high"), headers=headers).status_code == 409
        assert client.post(f"{JOBS}/{job_id}/cancel").status_code == 409
        assert client.post(f"{JOBS}/{job_id}/mark-failed").status_code == 409
        assert GenerationJobRepository(root).cancel_active_jobs() == 0
        assert client.post(f"{JOBS}/{job_id}/result", files={"file": ("a.png", base64.b64decode(image()))}).status_code == 409
    finally:
        release.set()
    assert wait_job(client, job_id)["status"] == "succeeded"
    assert client.post(f"{JOBS}/{job_id}/discard-and-retry").status_code == 409
    assert len(requests) == 1


def test_restored_queued_or_running_jobs_cannot_confer_permission(tmp_path, monkeypatch, transport):
    monkeypatch.setenv("BACKEND_HOST", "127.0.0.1")
    root = tmp_path / "restored"
    app = create_app(root)
    repo = GenerationJobRepository(root)
    data = payload()
    model = GenerationJobCreate(**data)
    receipt = str(uuid4())
    queued = repo.create_job(model, request_id=receipt)
    started = repo.mark_running(repo.create_job(model).id)
    repo.record_api_attempt(started.id, 1)
    with TestClient(app, base_url=ORIGIN, client=("127.0.0.1", 50000), headers={"Origin": ORIGIN}) as client:
        token = connect_local(client)
        assert repo.get_job(queued.id).metadata["error_kind"] == "api_not_sent"
        assert repo.get_job(started.id).metadata["error_kind"] == "api_unconfirmed"
        recovered = client.post(SEND, json=data, headers={**confirm(token), "Idempotency-Key": receipt}).json()
        assert recovered["id"] == queued.id and recovered["status"] == "failed"
        assert client.post(f"{JOBS}/{started.id}/run", headers=confirm(token)).status_code == 409
    with TestClient(app, base_url=ORIGIN, client=("127.0.0.1", 50000), headers={"Origin": ORIGIN}) as client:
        assert client.post(SEND, json=data, headers=confirm(token)).status_code == 401
    assert not transport[0]


def test_api_sets_use_exact_count_no_resume_and_native_ratios(local, transport):
    client, _ = local
    requests, _ = transport
    token = connect_local(client)
    job = payload(requested_aspect_ratio="16:9")
    job["model"] = "gpt-image-2.6-flare"
    body = {"job": job, "count": 3}
    headers = confirm(token, 3)
    assert client.post(SEND + "/sets", json=body, headers=confirm(token)).status_code == 409
    result = client.post(SEND + "/sets", json=body, headers=headers).json()
    assert len(result["jobs"]) == 3
    for j in result["jobs"]:
        assert wait_job(client, j["id"])["status"] == "succeeded"
    same = client.post(SEND + "/sets", json=body, headers=headers).json()
    assert same["generation_group_id"] == result["generation_group_id"]
    assert len(requests) == 3
    for _, request in requests:
        assert request["json"]["size"] == "1536x864"
        assert request["json"]["model"] == job["model"]
        assert request["json"]["n"] == 1


def test_api_edits_use_local_images_and_pin_needs_extra_consent(local, transport):
    client, root = local
    requests, reply = transport
    token = connect_local(client)
    upload = "data:image/png;base64," + image()
    body = payload(input_images=[{"source": "uploaded", "name": "local.png", "data_url": upload}])
    reply.update(usage={"input_tokens": 13, "output_tokens": 37})
    j = client.post(SEND, json=body, headers=confirm(token)).json()
    out = wait_job(client, j["id"])
    assert out["status"] == "succeeded"
    assert upload not in str(out)
    assert requests[0][1]["json"]["images"] == [{"image_url": upload}]
    assert requests[0][1]["json"]["store"] is False
    source = {"source": "generated", "result_path": out["result_path"]}
    body = payload(input_images=[source], image_edit={"mode": "whole"})
    whole = client.post(SEND, json=body, headers=confirm(token)).json()
    assert wait_job(client, whole["id"])["status"] == "succeeded"
    assert all(r[0].endswith("/edits") for r in requests)
    notes = {"mode": "notes", "notes": [{"kind": "pin", "points": [[.5, .5]], "text": "Change to blue"}]}
    body = payload(input_images=[source], image_edit=notes)
    assert client.post(SEND, json=body, headers=confirm(token)).status_code == 409
    assert len(requests) == 2
    res = client.post(SEND, json=body, headers=confirm(token, 2)).json()
    job = wait_job(client, res["id"])
    assert job["metadata"]["api_requests_started"] == 2
    assert len(requests) == 4
    assert (root / out["result_path"]).read_bytes() == base64.b64decode(image())
    assert KEY not in str(job)


def test_api_direct_rejects_invisible_input_before_reserving_credits(local, transport):
    client, root = local
    token = connect_local(client)
    repo = GenerationJobRepository(root)
    upload = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="Empty"))
    out = BytesIO()
    Image.new("RGBA", (120, 80), (40, 91, 28, 0)).save(out, "PNG")
    first = repo.stage_result(upload.id, out.getvalue(), "empty.png")
    body = payload(input_images=[{"source": "generated", "result_path": first.result_path}],
                   image_edit={"mode": "cutout", "method": "direct"})
    attempt = client.post(SEND, json=body, headers=confirm(token))
    job = wait_job(client, attempt.json()["id"])
    assert job["status"] == "failed" and job["metadata"]["error_kind"] == "api_not_sent"
    assert not job["metadata"].get("api_requests_started")
    assert not transport[0]


@pytest.mark.parametrize("transparent", [True, False], ids=["valid", "opaque"])
def test_api_direct_only_once_then_local_overlay_without_credentials(local, transport, transparent):
    client, root = local
    calls, reply = transport
    token = connect_local(client)
    item = client.post("/api/items", json={
        "title": "Original", "prompts": [{"language": "en", "text": "Glass", "is_original": True}],
    }).json()
    raw = base64.b64decode(image())
    ref = client.post(f"/api/items/{item['id']}/images",
                      files={"file": ("photo.png", raw, "image/png")}, data={"role": "result_image"}).json()
    body = payload(input_images=[{"source": "library", "image_id": ref["id"]}],
                   image_edit={"mode": "cutout", "method": "direct"}, requested_aspect_ratio="auto")
    body["source_item_id"] = item["id"]
    if transparent:
        out = BytesIO()
        edited = Image.new("RGBA", (32, 48))
        edited.paste((88, 145, 219, 254), (5, 6, 27, 42))
        edited.save(out, "PNG")
        reply["data"] = [{"b64_json": base64.b64encode(out.getvalue()).decode()}]
    headers = confirm(token)
    assert client.post(SEND, json=body, headers=confirm(token, 2)).status_code == 409
    assert not calls
    first = client.post(SEND, json=body, headers=headers)
    assert first.status_code == 200
    job = wait_job(client, first.json()["id"])
    assert client.post(SEND, json=body, headers=headers).json()["id"] == job["id"]
    assert len(calls) == job["metadata"]["api_requests_started"] == 1
    url, sent = calls[0]
    assert url.endswith("/edits") and sent["json"]["n"] == 1
    assert sent["json"]["background"] == "transparent" and sent["json"]["output_format"] == "png"
    assert sent["json"]["store"] is False and len(sent["json"]["images"]) == 1
    if not transparent:
        assert job["status"] == "failed" and not job["result_path"]
        assert job["metadata"]["error_kind"] == "api_cutout"
        assert client.post(f"{JOBS}/{job['id']}/retry").status_code == 409
        assert len(calls) == 1
        return
    assert job["status"] == "succeeded"
    parent = job["parameters"]["input_images"][0]["result_path"]
    overlay = payload(input_images=[{"source": "generated", "result_path": path}
                                    for path in (job["result_path"], parent)],
                      image_edit={"mode": "refine", "method": "overlay"})
    assert client.post(SEND, json=overlay, headers=confirm(token)).status_code == 409
    client.delete(SESSION, headers={"Authorization": "Bearer " + token})
    overlay.update(provider="openai_codex_oauth_native", prompt_text="Overlay original", source_item_id=item["id"])
    overlay.pop("model")
    created = client.post(JOBS, json=overlay, headers={"Idempotency-Key": str(uuid4())})
    assert created.status_code == 200
    local_job = wait_job(client, created.json()["id"])
    assert local_job["status"] == "succeeded" and local_job["metadata"]["generation_route"] == "local"
    assert client.post(f"{JOBS}/{local_job['id']}/result",
                       files={"file": ("replace.png", raw, "image/png")}).status_code == 409
    data = client.get(f"{JOBS}/{local_job['id']}/cutout.png")
    assert data.status_code == 200
    with Image.open(BytesIO(data.content)) as result:
        assert result.getpixel((15, 12)) == (72, 144, 215, 254)
    assert len(calls) == 1 and (root / ref["original_path"]).read_bytes() == raw


def test_api_validates_snapshots_and_saves_provenance(local, transport):
    client, root = local
    token = connect_local(client)
    requests, _ = transport
    item = client.post("/api/items", json={
        "title": "Original", "prompts": [{"language": "en", "text": "Simple still life", "is_original": True}],
    }).json()
    original = base64.b64decode(image())
    ref = client.post(f"/api/items/{item['id']}/images",
                      files={"file": ("source.png", original, "image/png")}, data={"role": "result_image"}).json()
    body = payload(input_images=[{"source": "library", "image_id": ref["id"]}], image_edit={"mode": "whole"})
    body["source_item_id"] = item["id"]
    res = client.post(SEND, headers=confirm(token), json=body).json()
    out = wait_job(client, res["id"])
    assert out["status"] == "succeeded"
    assert requests[0][1]["json"]["images"] == [{"image_url": "data:image/png;base64," + image()}]
    saved = client.post(f"{JOBS}/{out['id']}/accept-as-new-item", json={"title": "New still life"}).json()
    assert saved["item"]["id"] != item["id"]
    assert saved["job"]["provider"] == API
    assert (root / ref["original_path"]).read_bytes() == original
    saved_image = next(row for row in saved["item"]["images"] if row["id"] == saved["job"]["accepted_image_id"])
    assert saved_image["generation_provider"] == API
    assert (root / saved_image["original_path"]).read_bytes() == original


def test_api_rejects_unrecorded_and_changed_reference_bytes(local, transport, monkeypatch):
    from backend.services import generation_queue
    client, root = local
    token = connect_local(client)
    requests, _ = transport
    source = client.post(SEND, json=payload(), headers=confirm(token)).json()
    out = wait_job(client, source["id"])
    for wrong in (f"generation-references/{source['id']}/not-selected.png",
                  f"generation-results/{source['id']}/not-selected.png", out["result_path"] + "/another"):
        result = client.post(SEND, json=payload(input_images=[{"result_path": wrong}]), headers=confirm(token))
        assert result.status_code == 409
    original_run = generation_queue.run_confirmed_image
    def changed(library, job_id, *args):
        job = GenerationJobRepository(library).get_job(job_id)
        snapshot = root / job.parameters["input_images"][0]["result_path"]
        assert snapshot.parent.name == job_id
        snapshot.write_bytes(snapshot.read_bytes() + b"changed after selection")
        return original_run(library, job_id, *args)
    monkeypatch.setattr(generation_queue, "run_confirmed_image", changed)
    j = client.post(SEND, json=payload(input_images=[{"result_path": out["result_path"]}]), headers=confirm(token)).json()
    refused = wait_job(client, j["id"])
    assert refused["status"] == "failed" and refused["metadata"]["error_kind"] == "api_not_sent"
    assert len(requests) == 1


def test_paid_send_serialized_with_install_and_disconnect(local, transport, monkeypatch):
    from backend.routers.app_updates import UPDATE_LOCK
    from backend.services import generation_queue
    client, _ = local
    token = connect_local(client)
    with ThreadPoolExecutor(max_workers=1) as pool:
        with UPDATE_LOCK:
            started = Event()
            def send():
                started.set()
                return client.post(SEND, json=payload(), headers=confirm(token))
            pending = pool.submit(send)
            assert started.wait(2)
            client.app.state.update_installed = True
        assert pending.result(timeout=4).status_code == 409
    assert not transport[0]
    client.app.state.update_installed = False
    run = generation_queue.run_confirmed_image
    entered, release = Event(), Event()
    def wait_before_reservation(*args):
        entered.set()
        assert release.wait(4)
        return run(*args)
    monkeypatch.setattr(generation_queue, "run_confirmed_image", wait_before_reservation)
    try:
        j = client.post(SEND, json=payload(), headers=confirm(token)).json()
        assert entered.wait(2)
        assert client.delete(SESSION, headers={"Authorization": "Bearer " + token}).is_success
    finally:
        release.set()
    job = wait_job(client, j["id"])
    assert job["metadata"]["error_kind"] == "api_expired"
    assert not transport[0]


def test_receipt_lookup_cannot_resubmit_to_older_library(local, transport):
    client, _ = local
    token = connect_local(client)
    requests, _ = transport
    for endpoint, data, count in ((SEND, payload(), 1), (SEND + "/sets", {"job": payload(), "count": 3}, 3)):
        headers = confirm(token, count)
        lookup = {**headers, "X-Recover-Image-Request": "only"}
        # An older snapshot would have no receipt for this pending tab.
        assert client.post(endpoint, headers=lookup, json=data).status_code == 410
        # A delayed initial request may reach the app AFTER the lookup.
        # Neither that UUID nor repeated lookups may start a new job.
        assert client.post(endpoint, headers=headers, json=data).status_code == 410
        assert client.post(endpoint, headers=lookup, json=data).status_code == 410
        assert len(requests) == (0 if count == 1 else 1)
        headers = confirm(token, count)
        lookup = {**headers, "X-Recover-Image-Request": "only"}
        submitted = client.post(endpoint, headers=headers, json=data).json()
        for job in submitted.get("jobs", [submitted]):
            assert wait_job(client, job["id"])["status"] == "succeeded"
        recovered = client.post(endpoint, headers=lookup, json=data).json()
        key = "id" if count == 1 else "generation_group_id"
        assert recovered[key] == submitted[key]
    assert len(requests) == 4


def test_check_revoked_local_token_never_calls_platform(local, transport):
    client, _ = local
    headers = {"Authorization": "Bearer " + connect_local(client)}
    assert client.post(SESSION + "/status", headers=headers).status_code == 200
    assert client.delete(SESSION, headers=headers).status_code == 200
    assert client.post(SESSION + "/status", headers=headers).status_code == 401
    assert transport[0] == []


@pytest.mark.parametrize(("ratio", "size"), [("3:2", "1536x1024"), ("2:3", "1024x1536")])
def test_hashless_old_library_editor_receives_correct_ratio(local, transport, ratio, size):
    from backend.db import connect
    from contextlib import closing
    client, root = local
    token = connect_local(client)
    item = client.post("/api/items", json={
        "title": "Old", "prompts": [{"language": "en", "text": "Test", "is_original": True}],
    }).json()
    ref = client.post(f"/api/items/{item['id']}/images",
                      files={"file": ("old.png", base64.b64decode(image()), "image/png")}, data={"role": "result_image"}).json()
    with closing(connect(root)) as db:
        db.execute("UPDATE images SET file_sha256=NULL WHERE id=?", (ref["id"],))
        db.commit()
    job = payload(input_images=[{"source": "library", "image_id": ref["id"]}],
                  requested_aspect_ratio=ratio, image_edit={"mode": "whole"})
    created = client.post(SEND, headers=confirm(token), json=job)
    assert created.status_code == 200
    out = wait_job(client, created.json()["id"])
    assert out["status"] == "succeeded"
    assert transport[0][0][1]["json"]["size"] == size
    assert out["parameters"]["input_images"][0]["source_sha256"] == ref["file_sha256"]
    with closing(connect(root)) as db:
        assert db.execute("SELECT file_sha256 FROM images WHERE id=?", (ref["id"],)).fetchone()[0] is None
        db.execute("UPDATE images SET file_sha256=? WHERE id=?", ("a" * 64, ref["id"]))
        db.commit()
    assert client.post(SEND, headers=confirm(token), json=job).status_code == 409
    snapshot = out["parameters"]["input_images"][0]["result_path"]
    job["parameters"]["input_images"] = [{"source": "generated", "result_path": snapshot}]
    retry = client.post(SEND, headers=confirm(token), json=job).json()
    assert wait_job(client, retry["id"])["status"] == "succeeded"
    assert len(transport[0]) == 2


def test_paid_upload_validated_before_insert_and_retained_as_files(local, transport, monkeypatch):
    from backend.services import generation_jobs
    client, root = local
    token = connect_local(client)
    def batch(encoded):
        spec = {"source": "uploaded", "data_url": "data:image/png;base64," + encoded}
        return client.post(SEND + "/sets", headers=confirm(token, 3), json={"job": payload(input_images=[spec]), "count": 3})
    assert batch("abc123").status_code == 409
    assert batch(base64.b64encode(b"invalid").decode()).status_code == 409
    with monkeypatch.context() as mp:
        mp.setattr(generation_jobs, "MAX_API_UPLOAD_BYTES", 3)
        assert batch(image()).status_code == 409
    assert client.get(JOBS).json()["jobs"] == []
    assert not transport[0]
    created = batch(image()).json()["jobs"]
    repo = GenerationJobRepository(root)
    for job in created:
        assert wait_job(client, job["id"])["status"] == "succeeded"
        spec = repo.get_job(job["id"]).parameters["input_images"][0]
        assert "data_url" not in spec
        assert (root / spec["result_path"]).read_bytes() == base64.b64decode(image())
    again = payload(input_images=[{"source": "uploaded", "result_path": spec["result_path"]}])
    retry = client.post(SEND, headers=confirm(token), json=again).json()
    assert wait_job(client, retry["id"])["status"] == "succeeded"
    assert len(transport[0]) == 4


def test_controller_gate_unavailable_never_dispatches(local, transport, monkeypatch):
    client, root = local
    token = connect_local(client)
    monkeypatch.setenv("IMAGE_PROMPT_LIBRARY_API_GATE", str(root / "unavailable.lock"))
    result = client.post(SEND, headers=confirm(token), json=payload())
    assert result.status_code == 409
    assert not transport[0]
    from backend.db import connect
    with connect(root) as conn:
        assert not conn.execute("SELECT 1 FROM generation_jobs").fetchone()


def test_controller_gate_spans_paid_transport_and_releases_on_finish(local, transport, monkeypatch):
    import os
    if os.name != "nt":
        pytest.skip("Windows process controller")
    from ctypes import WinDLL, c_void_p
    client, root = local
    gate = root / "image-api.lock"
    gate.touch()
    monkeypatch.setenv("IMAGE_PROMPT_LIBRARY_API_GATE", str(gate))
    kernel = WinDLL("kernel32", use_last_error=True)
    kernel.CreateFileW.restype = c_void_p

    def can_stop():
        handle = kernel.CreateFileW(str(gate), 0x40000000, 0, None, 3, 0, None)
        if handle == c_void_p(-1).value:
            return False
        kernel.CloseHandle(c_void_p(handle))
        return True

    token = connect_local(client)
    assert can_stop()
    from backend.services import generation_jobs
    write = generation_jobs._atomic_write_bytes
    stop_during_upload = []

    def check_stop(path, data):
        write(path, data)
        if "generation-references" in path.parts:
            stop_during_upload.append(can_stop())

    monkeypatch.setattr(generation_jobs, "_atomic_write_bytes", check_stop)
    entered, release = Event(), Event()
    transport[1]["_gate"] = (entered, release)
    data = payload(input_images=[{"source": "uploaded", "data_url": "data:image/png;base64," + image()}])
    response = client.post(SEND, headers=confirm(token), json=data).json()
    try:
        assert entered.wait(3)
        assert stop_during_upload == [False]
        assert not can_stop()
    finally:
        release.set()
    assert wait_job(client, response["id"])["status"] == "succeeded"
    deadline = time.monotonic() + 2
    while not can_stop() and time.monotonic() < deadline:
        time.sleep(.02)
    assert can_stop()


@pytest.mark.parametrize("image_format", ["BMP", "GIF", "DDS"])
def test_paid_history_rejects_native_only_images_before_sending(local, transport, image_format):
    client, root = local
    token = connect_local(client)
    repo = GenerationJobRepository(root)
    source = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="original"))
    data = BytesIO()
    Image.new("RGB", (16, 12), "seagreen").save(data, image_format)
    result = repo.stage_result(source.id, data.getvalue(), "mislabeled.png")
    if image_format == "DDS":
        # Pillow supports DDS but registers no MIME type. Native history can
        # hold a verified path for it even when the extension says PNG.
        draft = {"source": "generated_result", "result_path": result.result_path, "source_sha256": result.result_sha256}
    else:
        draft = {"source": "generated_result", "draft_result_path": result.result_path,
                 "data_url": f"data:image/{image_format.lower()};base64," + base64.b64encode(data.getvalue()).decode()}
    native = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="draft",
                                                parameters={"input_images": [draft]}))
    copied = native.parameters["input_images"][0]["result_path"]
    for path in (result.result_path, copied):
        body = payload(input_images=[{"source": "generated_result", "result_path": path}])
        rejected = client.post(SEND, headers=confirm(token), json=body)
        assert rejected.status_code == 409
        assert rejected.headers["X-Library-Conflict"] == "generation-upload-limit"
    assert not transport[0]
    assert len(client.get(JOBS).json()["jobs"]) == 2


def test_paid_batch_counts_library_recorded_and_uploaded_bytes_together(local, transport, monkeypatch):
    from backend.services import generation_jobs

    client, root = local
    token = connect_local(client)
    raw = base64.b64decode(image())
    item = client.post("/api/items", json={
        "title": "Original", "prompts": [{"language": "en", "text": "Test", "is_original": True}],
    }).json()
    ref = client.post(f"/api/items/{item['id']}/images",
                      files={"file": ("original.png", raw, "image/png")}, data={"role": "result_image"}).json()
    repo = GenerationJobRepository(root)
    job = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="source"))
    result = repo.stage_result(job.id, raw, "source.png")
    images = [{"source": "library", "image_id": ref["id"]},
              {"source": "generated_result", "result_path": result.result_path},
              {"source": "uploaded", "data_url": "data:image/png;base64," + image()}]
    total = (root / result.result_path).stat().st_size + (root / ref["original_path"]).stat().st_size + len(raw)

    def submit(refs):
        return client.post(SEND + "/sets", headers=confirm(token, 3),
                           json={"job": payload(input_images=refs), "count": 3})

    monkeypatch.setattr(generation_jobs, "MAX_API_UPLOAD_BYTES", total - 1)
    for offset in range(3):
        rejected = submit(images[offset:] + images[:offset])
        assert rejected.status_code == 409
        assert rejected.headers["X-Library-Conflict"] == "generation-upload-limit"
    assert not transport[0]
    assert len(client.get(JOBS).json()["jobs"]) == 1
    monkeypatch.setattr(generation_jobs, "MAX_API_UPLOAD_BYTES", total)
    accepted = submit(images)
    assert accepted.status_code == 200
    for row in accepted.json()["jobs"]:
        assert wait_job(client, row["id"])["status"] == "succeeded"
    assert len(transport[0]) == 3


def test_rejected_second_reference_leaves_no_uploaded_file(local, transport):
    client, root = local
    token = connect_local(client)
    original = client.post(SEND, json=payload(), headers=confirm(token)).json()
    record = wait_job(client, original["id"])
    path = root / record["result_path"]
    replacement = BytesIO()
    Image.new("RGB", (32, 48), "yellow").save(replacement, "PNG")
    path.write_bytes(replacement.getvalue())
    def files():
        return {p.relative_to(root) for p in (root / "generation-references").rglob("*")}
    before = files()
    request = payload(input_images=[
        {"source": "uploaded", "data_url": "data:image/png;base64," + image()},
        {"source": "generated", "result_path": record["result_path"]},
    ])
    assert client.post(SEND, json=request, headers=confirm(token)).status_code == 409
    assert files() == before
    assert len(transport[0]) == 1


class _FakeImageVault:
    kind = "windows"

    def __init__(self):
        self.value = None
        self.enabled = True
        self.failing = False

    def permits(self, client, server):
        return self.enabled

    def read(self):
        if self.failing:
            raise OSError("Synthetic failure " + KEY)
        return self.value

    def save(self, revision, secret):
        assert self.value is None
        self.value = (revision, secret)

    def remove(self):
        self.value = None


def vault_status(client):
    response = client.post(SESSION + "/availability")
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    assert KEY not in response.text
    return response.json()


def change_saved_key(client, op, state, key=KEY):
    headers = {"X-Image-Key-Revision": state["revision"]}
    if op == "save":
        headers["Authorization"] = "Bearer " + key
    response = client.post(SESSION + "/" + op, headers=headers)
    assert KEY not in response.text and key not in response.text
    return response


def test_remember_image_key_restores_after_restart_but_does_not_dispatch(tmp_path, monkeypatch, transport):
    from backend.services import openai_images_api
    monkeypatch.setenv("BACKEND_HOST", "127.0.0.1")
    vault = _FakeImageVault()
    root = tmp_path / "library"

    def open_tab():
        app = create_app(root)
        app.state.image_api_sessions = openai_images_api.ImageAPISessions(vault)
        return TestClient(app, base_url=ORIGIN, client=("127.0.0.1", 50123), headers={"Origin": ORIGIN})

    with open_tab() as client:
        empty = vault_status(client)
        assert empty["persistence"] == "windows" and not empty["saved"]
        assert change_saved_key(client, "save", empty, "short").status_code == 400
        assert vault.value is None
        first = change_saved_key(client, "save", empty)
        assert first.is_success and first.headers["cache-control"] == "no-store"
        old = first.json()["token"]
        saved = vault_status(client)
        assert saved["saved"] is True and saved["revision"] != empty["revision"]
        assert client.delete(SESSION, headers={"Authorization": "Bearer " + old}).is_success
        assert vault_status(client)["saved"] is True
        assert not transport[0]
    with open_tab() as client:
        state = vault_status(client)
        assert state["saved"] and state["revision"] != saved["revision"]
        assert change_saved_key(client, "forget", saved).status_code == 409
        assert client.post(SEND, json=payload(), headers=confirm(old)).status_code == 401
        active = change_saved_key(client, "restore", state).json()["token"]
        other = change_saved_key(client, "restore", state).json()["token"]
        assert active != other and not transport[0]
        assert client.post(SEND, json=payload(), headers={"Authorization": "Bearer " + active, "Idempotency-Key": str(uuid4())}).status_code == 409
        assert not transport[0]
        job = client.post(SEND, json=payload(), headers=confirm(active)).json()
        assert wait_job(client, job["id"])["status"] == "succeeded"
        assert len(transport[0]) == 1 and transport[0][0][1]["headers"]["Authorization"] == "Bearer " + KEY
        assert change_saved_key(client, "forget", state).is_success
        assert vault.value is None
        assert not vault_status(client)["saved"]
        for token in [active, other]:
            assert client.post(SEND, json=payload(), headers=confirm(token)).status_code == 401
        assert len(transport[0]) == 1
        for f in root.rglob("*"):
            if f.is_file():
                b = f.read_bytes()
                assert KEY.encode() not in b and active.encode() not in b
    with open_tab() as client:
        assert not vault_status(client)["saved"]


def test_saved_key_bound_to_windows_user_and_exact_revision(local, transport):
    from backend.services.openai_images_api import ImageAPISessions
    client, _ = local
    vault = _FakeImageVault()
    sessions = client.app.state.image_api_sessions = ImageAPISessions(vault)
    empty = vault_status(client)
    for op in ("save", "restore", "forget"):
        assert client.post(SESSION + "/" + op, headers={"Origin": "https://another.example"}).status_code == 403
        assert client.post(SESSION + "/" + op, headers={"Authorization": "Bearer " + KEY}).status_code in (400, 409)
    old = change_saved_key(client, "save", empty).json()["token"]
    state = vault_status(client)
    assert change_saved_key(client, "save", state).status_code == 409
    assert change_saved_key(client, "save", empty).status_code == 409
    vault.enabled = False
    assert vault_status(client) == {"local": True, "persistence": "unavailable"}
    for op in ("save", "restore", "forget"):
        assert change_saved_key(client, op, state).status_code == 403
    assert vault.value is not None
    assert client.post(SEND, headers=confirm(old), json=payload()).status_code == 403
    vault.enabled = True
    assert change_saved_key(client, "forget", state).is_success
    assert change_saved_key(client, "save", empty).status_code == 409
    now = vault_status(client)
    assert not now["saved"] and now["revision"] != empty["revision"]
    fresh = change_saved_key(client, "save", now, KEY + "replacement").json()["token"]
    assert change_saved_key(client, "forget", state).status_code == 409
    assert change_saved_key(client, "restore", state).status_code == 409
    assert client.post(SEND, headers=confirm(old), json=payload()).status_code == 401
    sessions.require(fresh)
    vault.failing = True
    assert vault_status(client)["persistence"] == "error"
    assert client.post(SEND, headers=confirm(fresh), json=payload()).status_code == 401
    assert change_saved_key(client, "forget", state).status_code == 503
    assert vault.value is not None
    sessions.require(connect_local(client))
    assert not transport[0]


def test_revocation_blocks_a_second_paid_call(local, transport):
    from backend.services.openai_images_api import ImageAPISessions, ImageAPIError
    client, _ = local
    vault = _FakeImageVault()
    sessions = client.app.state.image_api_sessions = ImageAPISessions(vault)
    token = change_saved_key(client, "save", vault_status(client)).json()["token"]
    calls = []
    class Probe:
        def record_api_attempt(self, job_id, ordinal):
            calls.append((job_id, ordinal))
    sessions.reserve(token, Probe(), "example", 1)
    # The OS credential was removed or changed outside this process.
    vault.value = (uuid4().hex, vault.value[1])
    with pytest.raises(ImageAPIError):
        sessions.reserve(token, Probe(), "example", 2)
    assert calls == [("example", 1)] and not transport[0]


def test_saved_connection_never_follows_an_external_key_replacement(local, transport):
    from backend.services.openai_images_api import ImageAPISessions, ImageAPIError
    from pydantic import SecretStr

    client, _ = local
    vault = _FakeImageVault()
    sessions = client.app.state.image_api_sessions = ImageAPISessions(vault)
    token = change_saved_key(client, "save", vault_status(client)).json()["token"]
    state = vault_status(client)
    # A credential manager can update the password without changing its prefix.
    vault.value = (vault.value[0], SecretStr(KEY + "different"))
    with pytest.raises(ImageAPIError):
        sessions.reserve(token, None, "no-job", 1)
    assert change_saved_key(client, "forget", state).status_code == 409
    assert vault_status(client)["revision"] != state["revision"]
    assert not transport[0]


def test_malformed_credential_can_only_be_removed_explicitly(local, transport):
    from backend.services.openai_images_api import ImageAPISessions
    from backend.services.image_key_store import decode_credential
    client, _ = local
    vault = _FakeImageVault()
    client.app.state.image_api_sessions = ImageAPISessions(vault)
    vault.value = decode_credential(b"invalid" + KEY.encode())
    state = vault_status(client)
    assert state["saved"] and state["corrupt"]
    assert change_saved_key(client, "restore", state).status_code == 409
    assert change_saved_key(client, "save", state).status_code == 409
    vault.value = decode_credential(b"other malformed record")
    assert change_saved_key(client, "forget", state).status_code == 409
    assert change_saved_key(client, "forget", vault_status(client)).is_success
    assert not vault_status(client)["saved"] and not transport[0]


def test_vault_unlock_cannot_extend_an_expired_paid_session(monkeypatch):
    from types import SimpleNamespace
    from backend.services import openai_images_api as api

    clock = [0]
    monkeypatch.setattr(api, "time", SimpleNamespace(monotonic=lambda: clock[0]))
    vault = _FakeImageVault()
    sessions = api.ImageAPISessions(vault)
    token = sessions.manage("save", sessions.saved_status()["revision"], KEY)
    clock[0] = api.SESSION_SECONDS - 1

    def slow_read():
        clock[0] += 2
        return vault.value

    vault.read = slow_read
    with pytest.raises(api.ImageAPIError, match="Reconnect"):
        sessions.reserve(token, None, "never-reserved", 1)


@pytest.mark.parametrize("count", [1, 3])
def test_receipt_replay_preserves_verified_draft_after_discard(local, transport, count):
    client, root = local
    token = connect_local(client)
    repo = GenerationJobRepository(root)
    source = repo.create_job(GenerationJobCreate(provider="test_provider", prompt_text="draft source"))
    original = base64.b64decode(image())
    ready = repo.stage_result(source.id, original, "result.png")
    draft = {"source": "generated_result", "draft_result_path": ready.result_path,
             "data_url": "data:image/png;base64," + base64.b64encode(original).decode()}
    repo.discard_job(source.id)
    missing = {**draft, "draft_result_path": "generation-results/missing/result.png"}
    refused = client.post(SEND, headers=confirm(token), json=payload(input_images=[draft, missing]))
    assert refused.status_code == 409
    assert refused.headers["X-Library-Conflict"] == "generation-reference-2"
    assert not transport[0]
    body = payload(input_images=[draft])
    url = SEND if count == 1 else SEND + "/sets"
    if count > 1:
        body = {"job": body, "count": count}
    headers = confirm(token, count)
    result = client.post(url, json=body, headers=headers)
    assert result.status_code == 200, result.text
    replay = client.post(url, json=body, headers={**headers, "X-Recover-Image-Request": "only"})
    assert replay.status_code == 200, replay.text
    rows = lambda response: [response.json()] if count == 1 else response.json()["jobs"]
    assert [j["id"] for j in rows(result)] == [j["id"] for j in rows(replay)]
    for job in rows(result):
        row = wait_job(client, job["id"])
        assert row["status"] == "succeeded"
        spec = row["parameters"]["input_images"][0]
        assert "data_url" not in spec and spec["source_generation_job_id"] == source.id
        assert (root / spec["result_path"]).read_bytes() == original
    assert len(transport[0]) == count
