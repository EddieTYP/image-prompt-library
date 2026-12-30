from datetime import datetime, timedelta, timezone
from io import BytesIO
import base64
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
from threading import Event
import time

from fastapi.testclient import TestClient
from PIL import Image
import pytest

from backend.db import connect
from backend.main import create_app
from backend.schemas import (
    GenerationJobAcceptAsNewItemRequest, GenerationJobCreate, ItemCreate,
    ItemImagesUpdate, ItemImageUpdate, PromptIn,
)
from backend.services.generation_jobs import (
    GenerationJobConflict,
    GenerationJobRepository,
    _classify_error,
    sanitize_generation_error,
)


def png_bytes(color="orange", size=(18, 12)) -> bytes:
    out = BytesIO()
    Image.new("RGB", size, color).save(out, format="PNG")
    return out.getvalue()


def client(tmp_path):
    return TestClient(create_app(library_path=tmp_path / "library"))


def symlink_or_skip(link: Path, target: Path, *, target_is_directory: bool = True) -> None:
    try:
        link.symlink_to(target, target_is_directory=target_is_directory)
    except (NotImplementedError, OSError) as exc:
        pytest.skip(f"symlinks are unavailable: {exc}")


@pytest.mark.parametrize(
    ("message", "expected"),
    (
        ("Policy violated: request was refused by the safety system", "policy_violation"),
        ("429 too many requests; retry later", "rate_limited"),
        ("rate_limit_exceeded", "rate_limited"),
        ("rate-limit-exceeded", "rate_limited"),
        ("Token refresh is temporarily unavailable", "provider_unavailable"),
        ("401 authentication required; reconnect the provider", "auth_required"),
        ("Authentication refused: access_token expired", "auth_required"),
        ("Authorization refused with HTTP 401", "auth_required"),
        ("invalid_api_key: permission denied", "auth_required"),
        ("403 forbidden: request violates safety policy", "policy_violation"),
        ("Codex Responses API returned status 500", "provider_unavailable"),
        ("504 Gateway Timeout", "provider_timeout"),
        ("Image response timed out", "provider_timeout"),
        ("The provider returned an opaque failure", "unknown"),
    ),
)
def test_generation_failure_classification(message, expected):
    assert _classify_error(message) == expected


@pytest.mark.parametrize(
    "message",
    (
        "Bearer secret-token",
        "AUTHORIZATION: secret-token",
        "token=opaque-value",
        "ACCESS_TOKEN=secret-token",
        "refresh_token=secret-token",
        "Id_Token=secret-token",
        "authorization_code=secret-token",
        "CODE_VERIFIER=secret-token",
        "device_auth_id=secret-token",
        "USER_CODE=secret-token",
        "api_key=sk-test-123456",
        "secret=opaque-value",
        "cookie=session-secret",
        "session=opaque-secret",
        "client_secret=secret-token",
        "accessToken=secret-token",
        "deviceAuthId=secret-token",
        "user-code=secret-token",
        "oauth_token=secret-token",
        "client-id=secret-token",
        "credentials=secret-token",
        '{"privateKey":"secret-token"}',
        '{"error":"clientSecret=secret-token"}',
        '{"outer":{"message":"access_token=secret-token"}}',
        '{"outer":"{\\"error\\":\\"clientSecret=secret-token\\"}"}',
        '{"outer":"{\\"clientSecret\\":\\"secret-token\\"}"}',
        "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturevalue",
    ),
)
def test_generation_error_sanitizer_redacts_credential_markers_case_insensitively(message):
    sanitized = sanitize_generation_error(message)

    assert sanitized == "Generation failed; provider returned a credential-related error"
    assert "secret-token" not in sanitized


def test_generation_error_sanitizer_preserves_safe_token_status_message():
    message = "Token refresh is temporarily unavailable"

    assert sanitize_generation_error(message) == message


def test_generation_error_sanitizer_handles_deep_structured_text_without_parsing_it():
    message = "{" + '"context":{' * 500 + "0" + "}" * 500

    assert sanitize_generation_error(message) == message[:1000]


def test_generation_failure_classifies_raw_error_before_sanitizing(tmp_path):
    repo = GenerationJobRepository(tmp_path / "library")
    job = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="busy prompt"))

    failed = repo.mark_failed(job.id, "429 access_token=super-secret")

    assert failed.metadata["error_kind"] == "rate_limited"
    assert failed.error == "Generation failed; provider returned a credential-related error"
    assert "super-secret" not in failed.error


def test_generation_failure_never_persists_camel_case_provider_credentials(tmp_path):
    repo = GenerationJobRepository(tmp_path / "library")
    job = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="provider error boundary"))

    failed = repo.mark_failed(job.id, '{"error":"clientSecret=secret-canary"}')

    assert failed.error == "Generation failed; provider returned a credential-related error"
    with connect(tmp_path / "library") as conn:
        stored = conn.execute("SELECT error FROM generation_jobs WHERE id=?", (job.id,)).fetchone()[0]
    assert "secret-canary" not in stored


def create_source_item(c, *, author=None):
    payload = {
        "title": "Source prompt",
        "prompts": [{"language": "en", "text": "A cinematic moonlit robot", "is_original": True}],
    }
    if author is not None:
        payload["author"] = author
    return c.post("/api/items", json=payload).json()


def _make_running_job(tmp_path, *, started_minutes_ago: int):
    repo = GenerationJobRepository(tmp_path / "library")
    job = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="stale prompt"))
    running = repo.mark_running(job.id)
    started = (datetime.now(timezone.utc) - timedelta(minutes=started_minutes_ago)).isoformat()
    with connect(tmp_path / "library") as conn:
        conn.execute(
            "UPDATE generation_jobs SET started_at=?, updated_at=? WHERE id=?",
            (started, started, running.id),
        )
        conn.commit()
    return repo, running.id


def test_generation_job_can_stage_result_and_accept_into_source_item(tmp_path):
    c = client(tmp_path)
    source_item = create_source_item(c)

    created = c.post("/api/generation-jobs", json={
        "source_item_id": source_item["id"],
        "mode": "text_to_image",
        "provider": "manual_upload",
        "model": "manual-test-model",
        "prompt_language": "en",
        "prompt_text": "A cinematic moonlit robot",
        "edited_prompt_text": "A cinematic moonlit robot holding a lantern",
        "parameters": {"aspect_ratio": "1:1", "quality": "high"},
    })
    assert created.status_code == 200
    job = created.json()
    assert job["status"] == "queued"
    assert job["source_item_id"] == source_item["id"]
    assert job["provider"] == "manual_upload"
    assert job["parameters"]["aspect_ratio"] == "1:1"

    result = c.post(
        f"/api/generation-jobs/{job['id']}/result",
        files={"file": ("generated.png", png_bytes(), "image/png")},
        data={"metadata": '{"seed": 123, "quality": "high", "reported_quality": "high", "generation_route": "local"}'},
    )
    assert result.status_code == 200
    succeeded = result.json()
    assert succeeded["status"] == "succeeded"
    assert succeeded["result_path"].startswith(f"generation-results/{job['id']}/")
    assert (tmp_path / "library" / succeeded["result_path"]).is_file()
    assert succeeded["result_width"] == 18
    assert succeeded["result_height"] == 12
    assert succeeded["result_sha256"]
    assert succeeded["metadata"]["seed"] == 123
    assert succeeded["metadata"]["generation_route"] == "upload"
    assert "reported_quality" not in succeeded["metadata"]
    assert "quality" not in succeeded["metadata"]

    listed = c.get("/api/generation-jobs").json()
    assert listed["total"] == 1
    assert listed["jobs"][0]["id"] == job["id"]

    accepted = c.post(f"/api/generation-jobs/{job['id']}/accept")
    assert accepted.status_code == 200
    accepted_payload = accepted.json()
    assert accepted_payload["job"]["status"] == "accepted"
    item = accepted_payload["item"]
    assert item["id"] == source_item["id"]
    detail = c.get(f"/api/items/{item['id']}").json()
    assert detail["first_image"]["id"] == detail["images"][0]["id"]
    assert detail["first_image"].get("generation_job_id") is None
    assert detail["first_image"].get("generation_prompt_text") is None
    assert detail["images"][0]["generation_job_id"] == job["id"]
    assert detail["images"][0]["generation_prompt_text"] == "A cinematic moonlit robot holding a lantern"
    assert item["images"][0]["role"] == "result_image"
    assert item["images"][0]["original_path"].startswith("originals/")
    assert item["images"][0]["thumb_path"].startswith("thumbs/")
    assert item["images"][0]["preview_path"].startswith("previews/")
    assert item["images"][0]["generation_provider"] == "manual_upload"
    assert item["images"][0]["generation_model"] == "manual-test-model"

    assert c.post(f"/api/generation-jobs/{job['id']}/accept").status_code == 409


def test_generation_job_list_and_detail_redact_input_image_data_urls(tmp_path):
    c = client(tmp_path)
    payload_data = png_bytes("red", (4, 4))
    created = c.post(
        "/api/generation-jobs",
        json={
            "prompt_text": "Redaction regression",
            "parameters": {
                "input_images": [
                    {
                        "name": "seed.png",
                        "data_url": f"data:image/png;base64,{base64.b64encode(payload_data).decode()}",
                    }
                ],
            },
        },
    ).json()

    created_input = created["parameters"]["input_images"][0]
    assert "data_url" not in created_input
    assert created_input["has_data_url"] is True
    assert created_input["data_url_redacted"] is True
    assert created_input["name"] == "seed.png"

    detail = c.get(f"/api/generation-jobs/{created['id']}").json()
    detail_input = detail["parameters"]["input_images"][0]
    assert "data_url" not in detail_input
    assert detail_input["has_data_url"] is True
    assert detail_input["data_url_redacted"] is True

    listed = c.get("/api/generation-jobs").json()
    assert listed["total"] == 1
    listed_input = listed["jobs"][0]["parameters"]["input_images"][0]
    assert "data_url" not in listed_input
    assert listed_input["has_data_url"] is True
    assert listed_input["data_url_redacted"] is True


def test_generation_job_credentials_never_enter_storage_or_api_payloads(tmp_path):
    c = client(tmp_path)
    created = c.post(
        "/api/generation-jobs",
        json={
            "prompt_text": "Credential boundary regression",
            "parameters": {
                "quality": "high",
                "tokenValue": "token-secret",
                "authorizationValue": "authorization-secret",
                "clientIdValue": "client-secret",
                "APIKey": "api-key-secret",
                "apiKEYValue": "api-key-value-secret",
                "clientIDValue": "client-id-secret",
                "sessionid": "session-secret",
                "authorizationcode": "authorization-code-secret",
                "userCode": "device-user-code-secret",
                "jwtValue": "jwt-secret",
                "api_key_mode": "api-key-mode-secret",
                "clientSecretMode": "client-secret-mode-secret",
                "authorization_type": "authorization-type-secret",
                "password_style": "password-style-secret",
                "jwt_name": "jwt-name-secret",
                "access_token_count": 999,
                "apiKeyId": "api-key-id-secret",
                "apiKeyVerifier": "api-key-verifier-secret",
                "accessTokenId": "access-token-id-secret",
                "authorizationCodeId": "authorization-code-id-secret",
                "clientSecretId": "client-secret-id-secret",
                "xApiKeyId": "prefixed-api-key-id-secret",
                "secretKey": "secret-key-secret",
                "sessionIDCode": "session-id-code-secret",
                "auth_mode": "codex_oauth_native",
                "token_budget": 128,
                "token_count": 64,
                "header_style": "compact",
                "note": "access_token=credential-canary",
                "safe_note": "authorization settings are managed outside the library",
                "attachment_label": "Bearer image",
                "debug_messages": ["Bearer nested-secret-token", "kept"],
                "nested": {
                    "headers": {"Authorization": "Bearer header-secret"},
                    "cookies": "cookie-secret",
                    "safe": "kept",
                },
            },
        },
    )

    assert created.status_code == 200
    job = created.json()
    assert job["parameters"] == {
        "quality": "high",
        "auth_mode": "codex_oauth_native",
        "token_budget": 128,
        "token_count": 64,
        "header_style": "compact",
        "note": "[redacted credential data]",
        "safe_note": "authorization settings are managed outside the library",
        "attachment_label": "Bearer image",
        "debug_messages": ["[redacted credential data]", "kept"],
        "nested": {"safe": "kept"},
    }
    assert c.get(f"/api/generation-jobs/{job['id']}").json()["parameters"] == job["parameters"]
    assert c.get("/api/generation-jobs").json()["jobs"][0]["parameters"] == job["parameters"]
    assert GenerationJobRepository(tmp_path / "library").get_job(job["id"]).parameters == job["parameters"]
    with connect(tmp_path / "library") as conn:
        stored = conn.execute("SELECT parameters FROM generation_jobs WHERE id=?", (job["id"],)).fetchone()[0]
    assert "credential-canary" not in stored


def test_generation_job_api_hides_internal_acceptance_metadata(tmp_path):
    c = client(tmp_path)
    created = c.post(
        "/api/generation-jobs",
        json={"prompt_text": "Internal metadata redaction"},
    ).json()
    with connect(tmp_path / "library") as conn:
        conn.execute(
            "UPDATE generation_jobs SET metadata=? WHERE id=?",
            (
                json.dumps({
                    "visible": "kept",
                    "_generation_accept_claim": "private-claim",
                    "_generation_accept_claim_at": "private-timestamp",
                    "_generation_accept_artifacts": {"item_id": "private-item"},
                }),
                created["id"],
            ),
        )
        conn.commit()

    detail_metadata = c.get(f"/api/generation-jobs/{created['id']}").json()["metadata"]
    listed_metadata = c.get("/api/generation-jobs").json()["jobs"][0]["metadata"]

    assert detail_metadata == {"visible": "kept"}
    assert listed_metadata == {"visible": "kept"}


def test_generation_job_api_recursively_redacts_image_data(tmp_path):
    c = client(tmp_path)
    created = c.post(
        "/api/generation-jobs",
        json={
            "prompt_text": "Nested image redaction",
            "parameters": {
                "nested": {
                    "dataUrl": "data:image/png;base64,private-nested-data",
                    "image_url": "https://example.invalid/private-image.png",
                    "safe": "kept",
                },
            },
        },
    )

    assert created.status_code == 200
    job = created.json()
    assert job["parameters"] == {"nested": {"safe": "kept"}}
    stored = GenerationJobRepository(tmp_path / "library").get_job(job["id"])
    assert stored.parameters["nested"]["dataUrl"].startswith("data:image/")
    assert stored.parameters["nested"]["image_url"].startswith("https://")


def test_generation_result_media_is_servable_before_accept(tmp_path):
    c = client(tmp_path)
    source_item = create_source_item(c)
    job = c.post("/api/generation-jobs", json={
        "source_item_id": source_item["id"],
        "prompt_text": "A cinematic moonlit robot",
    }).json()
    result = c.post(
        f"/api/generation-jobs/{job['id']}/result",
        files={"file": ("generated.png", png_bytes("green"), "image/png")},
    ).json()

    media = c.get(f"/media/{result['result_path']}")

    assert media.status_code == 200
    assert media.headers["content-type"] == "image/png"


def test_generation_job_can_accept_result_as_new_variant_item(tmp_path):
    c = client(tmp_path)
    source_item = create_source_item(c)
    job = c.post("/api/generation-jobs", json={
        "source_item_id": source_item["id"],
        "mode": "text_to_image",
        "provider": "manual_upload",
        "model": "manual-test-model",
        "prompt_language": "en",
        "prompt_text": "A cinematic moonlit robot",
        "edited_prompt_text": "A cinematic moonlit robot holding a lantern",
        "parameters": {"aspect_ratio": "1:1"},
    }).json()
    c.post(
        f"/api/generation-jobs/{job['id']}/result",
        files={"file": ("generated.png", png_bytes("purple"), "image/png")},
    )

    accepted = c.post(f"/api/generation-jobs/{job['id']}/accept-as-new-item")

    assert accepted.status_code == 200
    payload = accepted.json()
    assert payload["job"]["status"] == "accepted"
    new_item = payload["item"]
    assert new_item["id"] != source_item["id"]
    assert new_item["title"].startswith("Source prompt")
    assert new_item["images"][0]["id"] == payload["job"]["accepted_image_id"]
    assert new_item["images"][0]["role"] == "result_image"
    assert new_item["images"][0]["generation_provider"] == "manual_upload"
    assert new_item["images"][0]["generation_model"] == "manual-test-model"
    assert new_item["prompts"][0]["text"] == "A cinematic moonlit robot holding a lantern"
    assert new_item["prompts"][0]["is_original"] is True
    provenance = new_item["prompts"][0]["provenance"]
    assert provenance["kind"] == "generation_variant"
    assert provenance["source_item_id"] == source_item["id"]
    assert provenance["source_generation_job_id"] == job["id"]
    assert provenance["provider"] == "manual_upload"
    assert provenance["model"] == "manual-test-model"

    original_after = c.get(f"/api/items/{source_item['id']}").json()
    assert original_after["images"] == []


def test_generation_set_results_can_be_saved_into_one_library_item(tmp_path):
    c = client(tmp_path)
    created = c.post("/api/generation-jobs/sets", json={
        "job": {
            "provider": "test_provider",
            "model": "batch-test-model",
            "prompt_language": "en",
            "prompt_text": "Three coordinated poster variations",
        },
        "count": 3,
    }).json()
    first, second = created["jobs"][:2]
    c.post(
        f"/api/generation-jobs/{first['id']}/result",
        files={"file": ("first.png", png_bytes("purple"), "image/png")},
    )
    c.post(
        f"/api/generation-jobs/{second['id']}/result",
        files={"file": ("second.png", png_bytes("green"), "image/png")},
    )

    saved = c.post(
        f"/api/generation-jobs/{first['id']}/accept-as-new-item",
        json={"title": "Poster variation set"},
    ).json()
    grouped = c.post(
        f"/api/generation-jobs/{second['id']}/accept-into-item",
        json={"item_id": saved["item"]["id"]},
    )

    assert grouped.status_code == 200
    payload = grouped.json()
    assert payload["job"]["status"] == "accepted"
    assert payload["item"]["id"] == saved["item"]["id"]
    assert len(payload["item"]["images"]) == 2
    assert [image["role"] for image in payload["item"]["images"]] == ["result_image", "result_image"]
    assert {image["generation_provider"] for image in payload["item"]["images"]} == {"test_provider"}
    assert {image["generation_model"] for image in payload["item"]["images"]} == {"batch-test-model"}


def test_accept_into_missing_item_leaves_generation_result_reviewable(tmp_path):
    c = client(tmp_path)
    job = c.post("/api/generation-jobs", json={
        "provider": "manual_upload",
        "prompt_text": "Keep this result reviewable",
    }).json()
    c.post(
        f"/api/generation-jobs/{job['id']}/result",
        files={"file": ("generated.png", png_bytes("blue"), "image/png")},
    )

    response = c.post(
        f"/api/generation-jobs/{job['id']}/accept-into-item",
        json={"item_id": "missing-item"},
    )

    assert response.status_code == 404
    after = c.get(f"/api/generation-jobs/{job['id']}").json()
    assert after["status"] == "succeeded"
    assert after["accepted_image_id"] is None


def test_explicit_attach_distinguishes_identical_output_from_replaying_the_same_job(tmp_path):
    repo = GenerationJobRepository(tmp_path / "library")
    target = repo.items.create_item(ItemCreate(title="Identical bytes"))
    results = []
    for prompt in ("First shot", "Separate edit"):
        job = repo.create_job(GenerationJobCreate(source_item_id=target.id, provider="manual_upload", prompt_text=prompt))
        repo.stage_result(job.id, png_bytes("plum"), "generated.png")
        accepted = repo.accept_result(job.id, target.id)
        assert repo.accept_result(job.id, target.id).job.accepted_image_id == accepted.job.accepted_image_id
        results.append(job.id)
    images = repo.items.get_item(target.id).images
    assert len(images) == 2 and images[0].id != images[1].id
    assert images[0].original_path == images[1].original_path
    assert [image.generation_job_id for image in images] == results
    assert [image.generation_prompt_text for image in images] == ["First shot", "Separate edit"]


@pytest.mark.parametrize("resume", [True, False])
def test_stale_current_claim_before_write_does_not_adopt_an_unrelated_upload(tmp_path, resume):
    c = client(tmp_path)
    library = tmp_path / "library"
    repo = GenerationJobRepository(library)
    target = create_source_item(c)
    response = c.post(
        f"/api/items/{target['id']}/images", files={"file": ("upload.png", png_bytes("plum"), "image/png")},
    )
    assert response.status_code == 200
    original = repo.items.get_item(target["id"]).images[0]
    job = repo.create_job(GenerationJobCreate(
        source_item_id=target["id"], provider="manual_upload", prompt_text="independent generation",
    ))
    repo.stage_result(job.id, png_bytes("plum"), "generated.png")
    claimed, _ = repo._claim_acceptance(job.id, require_source_item=True)
    metadata = claimed.metadata
    assert "_generation_accept_artifacts" not in metadata
    metadata["_generation_accept_claim_at"] = (datetime.now(timezone.utc) - timedelta(minutes=12)).isoformat()
    with connect(library) as conn:
        conn.execute("UPDATE generation_jobs SET metadata=? WHERE id=?", (json.dumps(metadata), job.id))
    if resume:
        assert repo.accept_result(job.id).job.accepted_image_id != original.id
    else:
        assert repo.discard_job(job.id).status == "discarded"
    assert not repo.items.get_item(target["id"]).images[0].generation_job_id


@pytest.mark.parametrize("explicit_first", [True, False])
def test_overlap_same_bytes_never_borrows_another_jobs_pending_result(tmp_path, monkeypatch, explicit_first):
    repo = GenerationJobRepository(tmp_path / "library")
    target = repo.items.create_item(ItemCreate(title="Shared target"))
    first, second = [
        repo.create_job(GenerationJobCreate(source_item_id=target.id, provider="manual_upload", prompt_text=prompt))
        for prompt in ("First", "Second")
    ]
    for job in (first, second):
        repo.stage_result(job.id, png_bytes("plum"), "generated.png")
    record = repo._record_acceptance_artifacts
    accepted_ids = []

    def save_during_first_commit(job_id, *args, **kwargs):
        if job_id == first.id and not accepted_ids:
            accepted_ids.append(repo.accept_result(second.id).job.accepted_image_id)
        return record(job_id, *args, **kwargs)

    monkeypatch.setattr(repo, "_record_acceptance_artifacts", save_during_first_commit)
    first_save = repo.accept_result(first.id, target.id if explicit_first else None)
    assert first_save.job.accepted_image_id not in accepted_ids
    images = repo.items.get_item(target.id).images
    assert {image.generation_job_id for image in images} == {first.id, second.id}
    assert len(images) == 2 and images[0].original_path == images[1].original_path


@pytest.mark.parametrize("action", ["remove", "reclassify"])
def test_interrupted_attach_respects_subsequent_image_changes(tmp_path, monkeypatch, action):
    library = tmp_path / "library"
    repo = GenerationJobRepository(library)
    target = repo.items.create_item(ItemCreate(title="Already edited"))
    job = repo.create_job(GenerationJobCreate(source_item_id=target.id, provider="manual_upload", prompt_text="Result"))
    repo.stage_result(job.id, png_bytes("red"), "red.png")
    with monkeypatch.context() as patch:
        patch.setattr(repo, "_finalize_acceptance", lambda *a, **kw: (_ for _ in ()).throw(KeyboardInterrupt()))
        with pytest.raises(KeyboardInterrupt):
            repo.accept_result(job.id, target.id)
    metadata = repo.get_job(job.id).metadata
    metadata["_generation_accept_claim_at"] = (datetime.now(timezone.utc) - timedelta(minutes=12)).isoformat()
    image_id = metadata["_generation_accept_artifacts"]["result_image_id"]
    with connect(library) as conn:
        conn.execute("UPDATE generation_jobs SET metadata=? WHERE id=?", (json.dumps(metadata), job.id))
        if action == "remove":
            conn.execute("DELETE FROM images WHERE id=?", (image_id,))
        else:
            conn.execute("UPDATE images SET role='reference_image' WHERE id=?", (image_id,))
    before = repo.items.get_item(target.id).images
    for _ in range(2):
        with pytest.raises(GenerationJobConflict, match="image changed"):
            repo.accept_result(job.id, target.id)
        assert repo.items.get_item(target.id).images == before
        assert repo.get_job(job.id).status == "succeeded"


def test_interrupted_accept_into_item_resumes_only_with_same_target(tmp_path, monkeypatch):
    library = tmp_path / "library"
    repo = GenerationJobRepository(library)
    target = repo.items.create_item(
        ItemCreate(title="Grouped result target", prompts=[PromptIn(language="en", text="target", is_original=True)])
    )
    other = repo.items.create_item(
        ItemCreate(title="Other target", prompts=[PromptIn(language="en", text="other", is_original=True)])
    )
    job = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="grouped result"))
    repo.stage_result(job.id, png_bytes("teal"), "generated.png")

    class SimulatedCrash(BaseException):
        pass

    record_artifacts = repo._record_acceptance_artifacts
    record_calls = 0

    def crash_after_image_write(*args, **kwargs):
        nonlocal record_calls
        record_calls += 1
        if record_calls == 2:
            raise SimulatedCrash()
        return record_artifacts(*args, **kwargs)

    monkeypatch.setattr(repo, "_record_acceptance_artifacts", crash_after_image_write)
    with pytest.raises(SimulatedCrash):
        repo.accept_result(job.id, target.id)

    crashed = repo.get_job(job.id)
    assert crashed.metadata["_generation_accept_artifacts"]["item_id"] == target.id
    assert len(repo.items.get_item(target.id).images) == 1
    stale_at = (datetime.now(timezone.utc) - timedelta(minutes=11)).isoformat()
    stale_metadata = dict(crashed.metadata)
    stale_metadata["_generation_accept_claim_at"] = stale_at
    with connect(library) as conn:
        conn.execute(
            "UPDATE generation_jobs SET metadata=?, updated_at=? WHERE id=?",
            (json.dumps(stale_metadata), stale_at, job.id),
        )
        conn.commit()

    with pytest.raises(GenerationJobConflict, match="interrupted save"):
        repo.discard_job(job.id)
    with pytest.raises(GenerationJobConflict, match="same target item"):
        repo.accept_result(job.id, other.id)

    monkeypatch.setattr(repo, "_record_acceptance_artifacts", record_artifacts)
    accepted = repo.accept_result(job.id, target.id)
    assert accepted.job.status == "accepted"
    assert accepted.item.id == target.id
    assert len(repo.items.get_item(target.id).images) == 1
    assert repo.items.get_item(other.id).images == []


def test_accept_as_new_item_defaults_author_to_current_local_user_not_source_author(tmp_path):
    c = client(tmp_path)
    source_item = create_source_item(c, author="Original Artist")
    job = c.post("/api/generation-jobs", json={
        "source_item_id": source_item["id"],
        "mode": "text_to_image",
        "provider": "manual_upload",
        "model": "manual-test-model",
        "prompt_language": "en",
        "prompt_text": "A cinematic moonlit robot",
    }).json()
    c.post(
        f"/api/generation-jobs/{job['id']}/result",
        files={"file": ("generated.png", png_bytes("purple"), "image/png")},
    )

    accepted = c.post(f"/api/generation-jobs/{job['id']}/accept-as-new-item")

    assert accepted.status_code == 200
    new_item = accepted.json()["item"]
    assert new_item["author"] == "User"
    assert new_item["author"] != source_item["author"]


def test_accept_as_new_item_uses_metadata_overrides_and_keeps_provenance(tmp_path):
    c = client(tmp_path)
    source_item = create_source_item(c)
    job = c.post("/api/generation-jobs", json={
        "source_item_id": source_item["id"],
        "mode": "text_to_image",
        "provider": "manual_upload",
        "model": "manual-test-model",
        "prompt_language": "en",
        "prompt_text": "Original generated prompt",
        "parameters": {"quality": "high"},
    }).json()
    c.post(f"/api/generation-jobs/{job['id']}/result", files={"file": ("generated.png", png_bytes("pink"), "image/png")})

    accepted = c.post(f"/api/generation-jobs/{job['id']}/accept-as-new-item", json={
        "title": "Edited generated title",
        "cluster_name": "Generated Drafts",
        "tags": ["edited", "variant"],
        "model": "edited-model-label",
        "source_name": "Edited source",
        "author": "Edward",
        "notes": "Edited notes before save.",
        "prompts": [{"language": "en", "text": "Edited prompt before save", "is_primary": True, "is_original": True}],
    })

    assert accepted.status_code == 200
    item = accepted.json()["item"]
    assert item["title"] == "Edited generated title"
    assert item["cluster"]["name"] == "Generated Drafts"
    assert item["model"] == "edited-model-label"
    assert item["source_name"] == "Edited source"
    assert item["author"] == "Edward"
    assert item["notes"] == "Edited notes before save."
    assert {tag["name"] for tag in item["tags"]} == {"edited", "variant"}
    assert item["prompts"][0]["text"] == "Edited prompt before save"
    provenance = item["prompts"][0]["provenance"]
    assert provenance["kind"] == "generation_variant"
    assert provenance["source_item_id"] == source_item["id"]
    assert provenance["source_generation_job_id"] == job["id"]
    assert provenance["provider"] == "manual_upload"
    assert provenance["model"] == "manual-test-model"
    assert provenance["mode"] == "text_to_image"
    assert provenance["parameters"] == {"quality": "high"}


@pytest.mark.parametrize("source_first", [False, True])
def test_save_as_new_keeps_the_original_prompt_distinct_from_display_language(tmp_path, source_first):
    c = client(tmp_path)
    prompts = [
        {"language": "zh_hant", "text": "茶葉", "is_primary": True, "is_original": False},
        {"language": "zh_hans", "text": "茶叶", "is_primary": False, "is_original": True},
    ]
    if source_first:
        prompts.reverse()
    job = c.post("/api/generation-jobs", json={
        "provider": "manual_upload", "prompt_language": "en", "prompt_text": "Resize",
    }).json()
    path = f"/api/generation-jobs/{job['id']}"
    result = c.post(f"{path}/result", files={"file": ("result.png", png_bytes(), "image/png")})
    assert result.status_code == 200

    saved = c.post(f"{path}/accept-as-new-item", json={"prompts": prompts})

    assert saved.status_code == 200
    item_id = saved.json()["item"]["id"]
    saved_prompts = c.get(f"/api/items/{item_id}").json()["prompts"]
    assert {p["language"]: p["text"] for p in saved_prompts} == {"zh_hant": "茶葉", "zh_hans": "茶叶"}
    assert [p["language"] for p in saved_prompts if p["is_original"]] == ["zh_hans"]
    assert [p["language"] for p in saved_prompts if p["is_primary"]] == ["zh_hant"]
    assert all(p["provenance"]["source_language"] == "zh_hans" for p in saved_prompts)
    assert all(p["provenance"]["source_generation_job_id"] == job["id"] for p in saved_prompts)


@pytest.mark.parametrize("invalid_prompts", [
    [
        {"language": "zh_hant", "text": "茶葉", "is_original": True},
        {"language": "en", "text": "Tea leaves", "is_original": True},
    ],
    [{"language": "en", "text": "   ", "is_original": True}],
], ids=["conflicting-originals", "blank"])
def test_save_as_new_rejects_invalid_prompts_without_consuming_the_result(tmp_path, invalid_prompts):
    c = client(tmp_path)
    job = c.post("/api/generation-jobs", json={"provider": "manual_upload", "prompt_text": "Edit"}).json()
    path = f"/api/generation-jobs/{job['id']}"
    c.post(f"{path}/result", files={"file": ("result.png", png_bytes(), "image/png")})

    rejected = c.post(f"{path}/accept-as-new-item", json={"prompts": invalid_prompts})

    assert rejected.status_code == 409
    assert c.get("/api/items").json()["total"] == 0
    assert c.get(path).json()["status"] == "succeeded"
    corrected = {"prompts": [{"language": "en", "text": "Tea leaves"}]}
    saved = c.post(f"{path}/accept-as-new-item", json=corrected)
    assert saved.status_code == 200
    assert saved.json()["item"]["prompts"][0]["is_original"] is True
    assert c.get("/api/items").json()["total"] == 1


def test_save_edited_copy_does_not_recreate_a_removed_translation(tmp_path):
    c = client(tmp_path)
    prompts = [{"language": "zh_hans", "text": "茶叶", "is_primary": True, "is_original": True}]
    source = c.post("/api/items", json={"title": "Tea", "prompts": prompts}).json()
    assert len(source["prompts"]) == 2
    source_path = f"/api/items/{source['id']}"
    updated = c.patch(source_path, json={"prompts": prompts}).json()
    assert len(updated["prompts"]) == 1
    job = c.post("/api/generation-jobs", json={
        "source_item_id": source["id"], "mode": "image_edit",
        "provider": "manual_upload", "prompt_text": "Resize",
    }).json()
    path = f"/api/generation-jobs/{job['id']}"
    c.post(f"{path}/result", files={"file": ("result.png", png_bytes(), "image/png")})

    saved = c.post(f"{path}/accept-as-new-item", json={"prompts": prompts})

    assert saved.status_code == 200
    copy = saved.json()["item"]
    assert copy["id"] != source["id"]
    assert [
        (p["language"], p["text"], p["is_primary"], p["is_original"]) for p in copy["prompts"]
    ] == [("zh_hans", "茶叶", True, True)]
    assert c.get(source_path).json()["prompts"] == updated["prompts"]


def test_accept_as_new_item_redacts_private_generation_parameters_from_provenance(tmp_path):
    c = client(tmp_path)
    encoded = base64.b64encode(png_bytes("pink")).decode()
    job = c.post("/api/generation-jobs", json={
        "mode": "image_edit",
        "provider": "manual_upload",
        "prompt_language": "en",
        "prompt_text": "Private reference regression",
        "parameters": {
            "quality": "high",
            "api_key": "must-not-persist",
            "headers": {"Authorization": "Bearer header-secret"},
            "cookies": "cookie-secret",
            "auth": "auth-secret",
            "clientId": "client-id-secret",
            "tokenValue": "token-value-secret",
            "authorizationValue": "authorization-value-secret",
            "input_images": [{
                "name": "private-reference.png",
                "data_url": f"data:image/png;base64,{encoded}",
                "nested": {"refresh_token": "must-not-persist-either"},
            }],
        },
    }).json()
    c.post(
        f"/api/generation-jobs/{job['id']}/result",
        files={"file": ("generated.png", png_bytes("blue"), "image/png")},
    )

    accepted = c.post(f"/api/generation-jobs/{job['id']}/accept-as-new-item")

    assert accepted.status_code == 200
    provenance = accepted.json()["item"]["prompts"][0]["provenance"]
    assert provenance["parameters"] == {
        "quality": "high",
        "input_images": [{"name": "private-reference.png", "nested": {}}],
    }
    serialized = json.dumps(provenance)
    assert encoded not in serialized
    assert "must-not-persist" not in serialized
    assert "header-secret" not in serialized
    assert "cookie-secret" not in serialized
    assert "auth-secret" not in serialized
    assert "client-id-secret" not in serialized
    assert "token-value-secret" not in serialized
    assert "authorization-value-secret" not in serialized


def test_accept_as_new_item_sanitizes_override_prompt_provenance(tmp_path):
    c = client(tmp_path)
    job = c.post(
        "/api/generation-jobs",
        json={"provider": "manual_upload", "prompt_text": "Override provenance regression"},
    ).json()
    c.post(
        f"/api/generation-jobs/{job['id']}/result",
        files={"file": ("generated.png", png_bytes("blue"), "image/png")},
    )

    accepted = c.post(
        f"/api/generation-jobs/{job['id']}/accept-as-new-item",
        json={
            "prompts": [{
                "language": "en",
                "text": "Edited safe prompt",
                "provenance": {
                    "safe_note": "kept",
                    "tokenValue": "token-secret",
                    "authorization": "authorization-secret",
                    "nested": {"cookies": "cookie-secret", "safe": "kept"},
                },
            }],
        },
    )

    assert accepted.status_code == 200
    provenance = accepted.json()["item"]["prompts"][0]["provenance"]
    assert provenance["safe_note"] == "kept"
    assert provenance["nested"] == {"safe": "kept"}
    serialized = json.dumps(provenance)
    assert "token-secret" not in serialized
    assert "authorization-secret" not in serialized
    assert "cookie-secret" not in serialized


def test_standalone_generation_job_can_save_as_new_item(tmp_path):
    c = client(tmp_path)
    job = c.post("/api/generation-jobs", json={
        "mode": "text_to_image",
        "provider": "manual_upload",
        "model": "standalone-model",
        "prompt_language": "en",
        "prompt_text": "A standalone glowing library",
    }).json()
    c.post(f"/api/generation-jobs/{job['id']}/result", files={"file": ("generated.png", png_bytes("cyan"), "image/png")})

    accepted = c.post(f"/api/generation-jobs/{job['id']}/accept-as-new-item", json={"title": "Standalone generated item"})

    assert accepted.status_code == 200
    item = accepted.json()["item"]
    assert item["title"] == "Standalone generated item"
    assert item["images"][0]["role"] == "result_image"
    provenance = item["prompts"][0]["provenance"]
    assert provenance["kind"] == "generation_standalone"
    assert provenance["source_item_id"] is None
    assert provenance["source_generation_job_id"] == job["id"]


def test_generation_failure_classifies_policy_and_rate_limit_errors(tmp_path):
    c = client(tmp_path)
    source_item = create_source_item(c)
    policy_job = c.post("/api/generation-jobs", json={"source_item_id": source_item["id"], "prompt_text": "blocked prompt"}).json()
    rate_job = c.post("/api/generation-jobs", json={"source_item_id": source_item["id"], "prompt_text": "busy prompt"}).json()
    repo = GenerationJobRepository(tmp_path / "library")

    policy_failed = repo.mark_failed(policy_job["id"], "Policy violated: request was refused by safety system")
    rate_failed = repo.mark_failed(rate_job["id"], "429 too many requests, retry later")

    assert policy_failed.metadata["error_kind"] == "policy_violation"
    assert rate_failed.metadata["error_kind"] == "rate_limited"


def test_generation_job_discard_does_not_attach_result(tmp_path):
    c = client(tmp_path)
    source_item = create_source_item(c)
    job = c.post("/api/generation-jobs", json={
        "source_item_id": source_item["id"],
        "prompt_text": "A cinematic moonlit robot",
    }).json()
    c.post(
        f"/api/generation-jobs/{job['id']}/result",
        files={"file": ("generated.png", png_bytes("blue"), "image/png")},
    )

    discarded = c.post(f"/api/generation-jobs/{job['id']}/discard")

    assert discarded.status_code == 200
    assert discarded.json()["status"] == "discarded"
    item = c.get(f"/api/items/{source_item['id']}").json()
    assert item["images"] == []
    assert c.post(f"/api/generation-jobs/{job['id']}/accept").status_code == 409


def test_generation_job_discard_deletes_transient_result_file_and_hides_path(tmp_path):
    c = client(tmp_path)
    source_item = create_source_item(c)
    job = c.post("/api/generation-jobs", json={
        "source_item_id": source_item["id"],
        "prompt_text": "A cinematic moonlit robot",
    }).json()
    result = c.post(
        f"/api/generation-jobs/{job['id']}/result",
        files={"file": ("generated.png", png_bytes("blue"), "image/png")},
    ).json()
    result_file = tmp_path / "library" / result["result_path"]
    assert result_file.is_file()

    discarded = c.post(f"/api/generation-jobs/{job['id']}/discard")

    assert discarded.status_code == 200
    payload = discarded.json()
    assert payload["status"] == "discarded"
    assert payload["result_path"] is None
    assert not result_file.exists()


def test_generation_job_discard_rejects_accepted_or_unsafe_result_paths(tmp_path):
    c = client(tmp_path)
    source_item = create_source_item(c)
    saved = c.post("/api/generation-jobs", json={"source_item_id": source_item["id"], "prompt_text": "saved"}).json()
    c.post(f"/api/generation-jobs/{saved['id']}/result", files={"file": ("generated.png", png_bytes("red"), "image/png")})
    c.post(f"/api/generation-jobs/{saved['id']}/accept")
    assert c.post(f"/api/generation-jobs/{saved['id']}/discard").status_code == 409

    unsafe = c.post("/api/generation-jobs", json={"source_item_id": source_item["id"], "prompt_text": "unsafe"}).json()
    c.post(f"/api/generation-jobs/{unsafe['id']}/result", files={"file": ("generated.png", png_bytes("yellow"), "image/png")})
    with connect(tmp_path / "library") as conn:
        conn.execute("UPDATE generation_jobs SET result_path=? WHERE id=?", ("originals/not-transient.png", unsafe["id"]))
        conn.commit()

    response = c.post(f"/api/generation-jobs/{unsafe['id']}/discard")

    assert response.status_code == 409
    assert "transient" in response.json()["detail"].lower() or "safe" in response.json()["detail"].lower()


def test_generation_job_clones_generation_result_inputs_so_source_stays_discardable(tmp_path, monkeypatch):
    c = client(tmp_path)

    monkeypatch.setattr("backend.routers.generation_jobs.enqueue_generation_jobs", lambda library_path, *, provider: None)

    source = c.post("/api/generation-jobs", json={
        "provider": "manual_upload",
        "prompt_text": "first draft",
    }).json()
    c.post(
        f"/api/generation-jobs/{source['id']}/result",
        files={"file": ("source.png", png_bytes("blue"), "image/png")},
    )
    source = c.get(f"/api/generation-jobs/{source['id']}").json()
    source_path = source["result_path"]

    downstream = c.post("/api/generation-jobs", json={
        "provider": "manual_upload",
        "prompt_text": "refine first draft",
        "parameters": {
            "input_images": [{"result_path": source_path, "name": "source.png"}],
        },
    }).json()

    cloned_input = downstream["parameters"]["input_images"][0]
    assert cloned_input["result_path"] != source_path
    assert cloned_input["result_path"].startswith(f"generation-references/{downstream['id']}/")
    assert (tmp_path / "library" / cloned_input["result_path"]).is_file()
    assert (tmp_path / "library" / cloned_input["result_path"]).read_bytes() == (tmp_path / "library" / source_path).read_bytes()
    assert downstream["metadata"]["reference_image_copies"][0]["source_generation_job_id"] == source["id"]
    assert downstream["metadata"]["reference_image_copies"][0]["source_result_path"] == source_path
    assert downstream["metadata"]["reference_image_copies"][0]["copied_path"] == cloned_input["result_path"]

    discard = c.post(f"/api/generation-jobs/{source['id']}/discard")
    assert discard.status_code == 200
    assert discard.json()["status"] == "discarded"
    assert not (tmp_path / "library" / source_path).exists()
    assert (tmp_path / "library" / cloned_input["result_path"]).is_file()


def test_generated_result_reference_keeps_source_job_provenance_when_saved(tmp_path):
    repo = GenerationJobRepository(tmp_path / "library")
    source = repo.create_job(GenerationJobCreate(
        provider="openai_codex_oauth_native",
        model="gpt-image-2",
        prompt_text="first draft",
    ))
    source = repo.stage_result(source.id, png_bytes("blue"), "source.png")
    downstream = repo.create_job(GenerationJobCreate(
        provider="manual_upload",
        model="manual-test-model",
        prompt_text="refine first draft",
        parameters={"input_images": [{"result_path": source.result_path, "name": "source.png"}]},
    ))
    repo.stage_result(downstream.id, png_bytes("green"), "generated.png")

    accepted = repo.accept_result_as_new_item(downstream.id)

    assert [image.role for image in accepted.item.images] == ["result_image", "reference_image"]
    reference = accepted.item.images[1]
    assert reference.generation_provider == "openai_codex_oauth_native"
    assert reference.generation_model == "gpt-image-2"


def test_generation_job_uses_ordered_library_image_references_without_duplicate_attach(tmp_path):
    c = client(tmp_path)
    source_item = create_source_item(c)
    first = c.post(
        f"/api/items/{source_item['id']}/images",
        files={"file": ("first.png", png_bytes("red"), "image/png")},
        data={"role": "result_image"},
    ).json()
    second = c.post(
        f"/api/items/{source_item['id']}/images",
        files={"file": ("second.png", png_bytes("blue"), "image/png")},
        data={"role": "reference_image"},
    ).json()

    response = c.post("/api/generation-jobs", json={
        "source_item_id": source_item["id"],
        "provider": "manual_upload",
        "prompt_text": "Use both saved references",
        "parameters": {"input_images": [
            {"source": "library", "image_id": second["id"], "name": "Second"},
            {"source": "library", "image_id": first["id"], "name": "First"},
        ]},
    })

    assert response.status_code == 200
    job = response.json()
    assert job["reference_image_ids"] == [second["id"], first["id"]]
    assert [image["image_id"] for image in job["parameters"]["input_images"]] == [second["id"], first["id"]]
    assert [image["role"] for image in job["parameters"]["input_images"]] == ["reference_image", "result_image"]
    assert c.get(f"/media/{job['parameters']['input_images'][0]['preview_path']}").status_code == 200

    c.post(f"/api/generation-jobs/{job['id']}/result", files={"file": ("generated.png", png_bytes("green"), "image/png")})
    accepted = c.post(f"/api/generation-jobs/{job['id']}/accept")

    assert accepted.status_code == 200
    images = accepted.json()["item"]["images"]
    assert len(images) == 3
    assert {image["id"] for image in images}.issuperset({first["id"], second["id"]})


def test_generation_job_attach_copies_library_reference_from_another_item(tmp_path):
    c = client(tmp_path)
    target_item = create_source_item(c)
    reference_item = create_source_item(c)
    reference = c.post(
        f"/api/items/{reference_item['id']}/images",
        files={"file": ("external-reference.png", png_bytes("purple"), "image/png")},
        data={"role": "reference_image"},
    ).json()
    job = c.post("/api/generation-jobs", json={
        "source_item_id": target_item["id"],
        "provider": "manual_upload",
        "prompt_text": "Use a reference from another item",
        "parameters": {"input_images": [{"source": "library", "image_id": reference["id"], "name": "External reference"}]},
    }).json()
    c.post(f"/api/generation-jobs/{job['id']}/result", files={"file": ("generated.png", png_bytes("green"), "image/png")})

    accepted = c.post(f"/api/generation-jobs/{job['id']}/accept")

    assert accepted.status_code == 200
    images = accepted.json()["item"]["images"]
    assert [image["role"] for image in images] == ["result_image", "reference_image"]
    assert images[1]["id"] != reference["id"]


def test_generation_job_rejects_missing_library_reference(tmp_path):
    c = client(tmp_path)

    response = c.post("/api/generation-jobs", json={
        "provider": "manual_upload",
        "prompt_text": "Missing reference",
        "parameters": {"input_images": [{"source": "library", "image_id": "img_missing"}]},
    })

    assert response.status_code == 409
    assert "not found" in response.json()["detail"].lower()


def test_generation_job_uses_preserved_library_clone_when_image_is_missing(tmp_path):
    c = client(tmp_path)
    clone_path = tmp_path / "library" / "generation-references" / "old-job" / "reference.png"
    clone_path.parent.mkdir(parents=True, exist_ok=True)
    clone_path.write_bytes(png_bytes("purple"))

    response = c.post("/api/generation-jobs", json={
        "provider": "manual_upload",
        "prompt_text": "Use the preserved reference clone",
        "parameters": {"input_images": [{
            "source": "library",
            "image_id": "img_deleted",
            "result_path": "generation-references/old-job/reference.png",
            "name": "Preserved reference",
        }]},
    })

    assert response.status_code == 200
    assert response.json()["parameters"]["input_images"][0]["result_path"] == "generation-references/old-job/reference.png"


def test_generation_job_save_as_new_copies_library_reference_and_keeps_provenance(tmp_path):
    c = client(tmp_path)
    source_item = create_source_item(c)
    reference = c.post(
        f"/api/items/{source_item['id']}/images",
        files={"file": ("reference.png", png_bytes("purple"), "image/png")},
        data={"role": "reference_image"},
    ).json()
    with connect(tmp_path / "library") as conn:
        conn.execute(
            "UPDATE images SET generation_provider=?, generation_model=? WHERE id=?",
            ("openai_codex_oauth_native", "gpt-image-2", reference["id"]),
        )
        conn.commit()
    job = c.post("/api/generation-jobs", json={
        "source_item_id": source_item["id"],
        "provider": "manual_upload",
        "prompt_text": "Save with its reference",
        "parameters": {"input_images": [{"source": "library", "image_id": reference["id"], "name": "Source prompt"}]},
    }).json()
    c.post(f"/api/generation-jobs/{job['id']}/result", files={"file": ("generated.png", png_bytes("green"), "image/png")})

    accepted = c.post(f"/api/generation-jobs/{job['id']}/accept-as-new-item")

    assert accepted.status_code == 200
    item = accepted.json()["item"]
    assert [image["role"] for image in item["images"]] == ["result_image", "reference_image"]
    assert item["images"][1]["generation_provider"] == "openai_codex_oauth_native"
    assert item["images"][1]["generation_model"] == "gpt-image-2"
    provenance = item["prompts"][0]["provenance"]
    assert provenance["source_generation_job_id"] == job["id"]
    assert provenance["parameters"]["input_images"][0]["image_id"] == reference["id"]


def test_generation_job_rejects_more_than_four_mixed_inputs(tmp_path):
    c = client(tmp_path)
    image_data_url = "data:image/png;base64," + base64.b64encode(png_bytes()).decode()

    response = c.post("/api/generation-jobs", json={
        "provider": "manual_upload",
        "prompt_text": "Too many references",
        "parameters": {"input_images": [
            {"source": "uploaded", "name": f"reference-{index}.png", "data_url": image_data_url}
            for index in range(5)
        ]},
    })

    assert response.status_code == 409
    assert "up to 4" in response.json()["detail"]


def test_generation_job_rejects_unsafe_result_path_inputs_on_create(tmp_path):
    c = client(tmp_path)
    source_item = create_source_item(c)

    unsafe_paths = [
        "/tmp/secret.png",
        "../secret.png",
        "originals/not-a-generation-reference.png",
        "generation-results/missing-job/missing.png",
    ]
    for result_path in unsafe_paths:
        response = c.post("/api/generation-jobs", json={
            "source_item_id": source_item["id"],
            "provider": "manual_upload",
            "prompt_text": "refine unsafe input",
            "parameters": {"input_images": [{"result_path": result_path, "name": "unsafe.png"}]},
        })

        assert response.status_code == 409
        assert "input image" in response.json()["detail"].lower()

    bad_image = tmp_path / "library" / "generation-results" / "gen_source" / "not-image.png"
    bad_image.parent.mkdir(parents=True, exist_ok=True)
    bad_image.write_text("not really an image", encoding="utf-8")
    response = c.post("/api/generation-jobs", json={
        "source_item_id": source_item["id"],
        "provider": "manual_upload",
        "prompt_text": "refine invalid image input",
        "parameters": {"input_images": [{"result_path": "generation-results/gen_source/not-image.png", "name": "not-image.png"}]},
    })

    assert response.status_code == 409
    assert "input image" in response.json()["detail"].lower()


def test_generation_job_rejects_symlinked_generation_root_inputs_on_create(tmp_path):
    c = client(tmp_path)
    source_item = create_source_item(c)
    outside_root = tmp_path / "outside-results"
    outside_image = outside_root / "gen_source" / "source.png"
    outside_image.parent.mkdir(parents=True)
    outside_image.write_bytes(png_bytes("red"))
    symlink_or_skip(tmp_path / "library" / "generation-results", outside_root)

    response = c.post("/api/generation-jobs", json={
        "source_item_id": source_item["id"],
        "provider": "manual_upload",
        "prompt_text": "refine symlinked input",
        "parameters": {"input_images": [{"result_path": "generation-results/gen_source/source.png", "name": "source.png"}]},
    })

    assert response.status_code == 409
    assert "input image" in response.json()["detail"].lower()
    assert outside_image.is_file()


def test_generation_job_rejects_in_library_symlinked_generation_roots_on_create(tmp_path):
    c = client(tmp_path)
    source_item = create_source_item(c)
    library = tmp_path / "library"
    wrong_results = library / "wrong-results"
    wrong_results_image = wrong_results / "gen_source" / "source.png"
    wrong_results_image.parent.mkdir(parents=True)
    wrong_results_image.write_bytes(png_bytes("red"))
    symlink_or_skip(library / "generation-results", wrong_results)

    response = c.post("/api/generation-jobs", json={
        "source_item_id": source_item["id"],
        "provider": "manual_upload",
        "prompt_text": "refine symlinked in-library result root",
        "parameters": {"input_images": [{"result_path": "generation-results/gen_source/source.png", "name": "source.png"}]},
    })

    assert response.status_code == 409
    assert wrong_results_image.is_file()

    (library / "generation-results").unlink()
    wrong_references = library / "wrong-references"
    wrong_reference_image = wrong_references / "gen_source" / "source.png"
    wrong_reference_image.parent.mkdir(parents=True)
    wrong_reference_image.write_bytes(png_bytes("green"))
    symlink_or_skip(library / "generation-references", wrong_references)

    response = c.post("/api/generation-jobs", json={
        "source_item_id": source_item["id"],
        "provider": "manual_upload",
        "prompt_text": "refine symlinked in-library reference root",
        "parameters": {"input_images": [{"result_path": "generation-references/gen_source/source.png", "name": "source.png"}]},
    })

    assert response.status_code == 409
    assert wrong_reference_image.is_file()


def test_stage_result_rejects_symlinked_generation_result_root_before_write(tmp_path):
    c = client(tmp_path)
    job = c.post("/api/generation-jobs", json={"provider": "manual_upload", "prompt_text": "unsafe result write"}).json()
    outside_root = tmp_path / "outside-results"
    outside_root.mkdir()
    symlink_or_skip(tmp_path / "library" / "generation-results", outside_root)

    response = c.post(
        f"/api/generation-jobs/{job['id']}/result",
        files={"file": ("generated.png", png_bytes("green"), "image/png")},
    )

    assert response.status_code == 409
    assert list(outside_root.rglob("*")) == []
    assert c.get(f"/api/generation-jobs/{job['id']}").json()["status"] == "queued"


def test_stage_result_rejects_generation_result_root_alias_to_library(tmp_path):
    c = client(tmp_path)
    job = c.post("/api/generation-jobs", json={"provider": "manual_upload", "prompt_text": "unsafe root alias"}).json()
    library = tmp_path / "library"
    symlink_or_skip(library / "generation-results", library)

    response = c.post(
        f"/api/generation-jobs/{job['id']}/result",
        files={"file": ("generated.png", png_bytes("green"), "image/png")},
    )

    assert response.status_code == 409
    assert not (library / job["id"]).exists()
    assert c.get(f"/api/generation-jobs/{job['id']}").json()["status"] == "queued"


def test_stage_result_rejects_nested_generation_result_symlink_before_write(tmp_path):
    c = client(tmp_path)
    existing = c.post("/api/generation-jobs", json={"provider": "manual_upload", "prompt_text": "existing result"}).json()
    c.post(f"/api/generation-jobs/{existing['id']}/result", files={"file": ("existing.png", png_bytes("blue"), "image/png")})
    existing_dir = tmp_path / "library" / "generation-results" / existing["id"]
    before = sorted(path.relative_to(existing_dir).as_posix() for path in existing_dir.rglob("*"))
    job = c.post("/api/generation-jobs", json={"provider": "manual_upload", "prompt_text": "unsafe nested result write"}).json()
    symlink_or_skip(tmp_path / "library" / "generation-results" / job["id"], existing_dir)

    response = c.post(
        f"/api/generation-jobs/{job['id']}/result",
        files={"file": ("generated.png", png_bytes("green"), "image/png")},
    )

    assert response.status_code == 409
    assert sorted(path.relative_to(existing_dir).as_posix() for path in existing_dir.rglob("*")) == before
    assert c.get(f"/api/generation-jobs/{job['id']}").json()["status"] == "queued"


def test_generation_job_rejects_symlinked_generation_reference_clone_destination(tmp_path):
    c = client(tmp_path)
    source = c.post("/api/generation-jobs", json={"provider": "manual_upload", "prompt_text": "source result"}).json()
    c.post(f"/api/generation-jobs/{source['id']}/result", files={"file": ("source.png", png_bytes("blue"), "image/png")})
    source_path = c.get(f"/api/generation-jobs/{source['id']}").json()["result_path"]
    outside_root = tmp_path / "outside-references"
    outside_root.mkdir()
    symlink_or_skip(tmp_path / "library" / "generation-references", outside_root)

    response = c.post("/api/generation-jobs", json={
        "provider": "manual_upload",
        "prompt_text": "clone into unsafe reference root",
        "parameters": {"input_images": [{"result_path": source_path, "name": "source.png"}]},
    })

    assert response.status_code == 409
    assert list(outside_root.rglob("*")) == []


def test_generation_job_rejects_nested_generation_reference_clone_symlink_destination(tmp_path):
    from backend.services.generation_jobs import GenerationJobConflict, GenerationJobRepository

    c = client(tmp_path)
    source = c.post("/api/generation-jobs", json={"provider": "manual_upload", "prompt_text": "source result"}).json()
    c.post(f"/api/generation-jobs/{source['id']}/result", files={"file": ("source.png", png_bytes("blue"), "image/png")})
    source_path = c.get(f"/api/generation-jobs/{source['id']}").json()["result_path"]
    library = tmp_path / "library"
    wrong_reference_dir = library / "generation-references" / "other-job"
    wrong_reference_dir.mkdir(parents=True)
    symlink_or_skip(library / "generation-references" / "dest-job", wrong_reference_dir)

    try:
        GenerationJobRepository(library)._clone_generation_result_input(job_id="dest-job", result_path=source_path)
    except GenerationJobConflict:
        pass
    else:
        raise AssertionError("expected nested reference symlink clone destination to be rejected")

    assert list(wrong_reference_dir.rglob("*")) == []


def test_generation_reference_clone_recovers_partial_deterministic_destination(tmp_path):
    library = tmp_path / "library"
    repo = GenerationJobRepository(library)
    source = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="source result"))
    source = repo.stage_result(source.id, png_bytes("blue"), "source.png")
    downstream = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="downstream"))
    clone_path = (
        library
        / "generation-references"
        / downstream.id
        / f"from-{source.id}-{source.result_sha256[:12]}.png"
    )
    clone_path.parent.mkdir(parents=True)
    clone_path.write_bytes(b"partial")

    copied_path, _ = repo._clone_generation_result_input(
        job_id=downstream.id,
        result_path=source.result_path,
        name="source.png",
    )

    assert copied_path == clone_path.relative_to(library).as_posix()
    assert clone_path.read_bytes() == png_bytes("blue")
    assert list(clone_path.parent.glob("*.tmp")) == []


def test_discard_rejects_symlinked_generation_result_root_before_delete(tmp_path):
    c = client(tmp_path)
    job = c.post("/api/generation-jobs", json={"provider": "manual_upload", "prompt_text": "unsafe symlink result"}).json()
    outside_root = tmp_path / "outside-results"
    outside_file = outside_root / job["id"] / "generated.png"
    outside_file.parent.mkdir(parents=True)
    outside_file.write_bytes(png_bytes("purple"))
    symlink_or_skip(tmp_path / "library" / "generation-results", outside_root)
    result_path = f"generation-results/{job['id']}/generated.png"
    with connect(tmp_path / "library") as conn:
        conn.execute(
            """UPDATE generation_jobs
               SET status='succeeded', result_path=?, result_width=18, result_height=12, result_sha256='abc'
               WHERE id=?""",
            (result_path, job["id"]),
        )
        conn.commit()

    response = c.post(f"/api/generation-jobs/{job['id']}/discard")

    assert response.status_code == 409
    assert outside_file.is_file()
    assert c.get(f"/api/generation-jobs/{job['id']}").json()["status"] == "succeeded"


def test_discard_rejects_nested_generation_result_file_symlink_before_delete(tmp_path):
    c = client(tmp_path)
    target = c.post("/api/generation-jobs", json={"provider": "manual_upload", "prompt_text": "target result"}).json()
    c.post(f"/api/generation-jobs/{target['id']}/result", files={"file": ("target.png", png_bytes("purple"), "image/png")})
    target = c.get(f"/api/generation-jobs/{target['id']}").json()
    target_file = tmp_path / "library" / target["result_path"]
    job = c.post("/api/generation-jobs", json={"provider": "manual_upload", "prompt_text": "symlinked victim result"}).json()
    c.post(f"/api/generation-jobs/{job['id']}/result", files={"file": ("victim.png", png_bytes("orange"), "image/png")})
    job = c.get(f"/api/generation-jobs/{job['id']}").json()
    victim_file = tmp_path / "library" / job["result_path"]
    victim_file.unlink()
    symlink_or_skip(victim_file, target_file, target_is_directory=False)

    response = c.post(f"/api/generation-jobs/{job['id']}/discard")

    assert response.status_code == 409
    assert target_file.is_file()
    assert victim_file.is_symlink()
    assert c.get(f"/api/generation-jobs/{job['id']}").json()["status"] == "succeeded"


def test_accept_rejects_legacy_invalid_input_reference_without_mutating_source_item(tmp_path):
    c = client(tmp_path)
    source_item = create_source_item(c)
    job = c.post("/api/generation-jobs", json={
        "source_item_id": source_item["id"],
        "provider": "manual_upload",
        "prompt_text": "accept invalid reference",
    }).json()
    c.post(f"/api/generation-jobs/{job['id']}/result", files={"file": ("generated.png", png_bytes("blue"), "image/png")})
    staged = c.get(f"/api/generation-jobs/{job['id']}").json()
    result_file = tmp_path / "library" / staged["result_path"]
    legacy_parameters = {"input_images": [{"result_path": "generation-results/missing-job/missing.png", "name": "missing.png"}]}
    with connect(tmp_path / "library") as conn:
        conn.execute("UPDATE generation_jobs SET parameters=? WHERE id=?", (json.dumps(legacy_parameters), job["id"]))
        conn.commit()

    response = c.post(f"/api/generation-jobs/{job['id']}/accept")

    assert response.status_code == 409
    assert result_file.is_file()
    item = c.get(f"/api/items/{source_item['id']}").json()
    assert item["images"] == []
    after = c.get(f"/api/generation-jobs/{job['id']}").json()
    assert after["status"] == "succeeded"
    assert after["accepted_image_id"] is None


def test_accept_as_new_rejects_legacy_invalid_input_reference_without_creating_item(tmp_path):
    c = client(tmp_path)
    source_item = create_source_item(c)
    job = c.post("/api/generation-jobs", json={
        "source_item_id": source_item["id"],
        "provider": "manual_upload",
        "prompt_text": "accept invalid reference as new item",
    }).json()
    c.post(f"/api/generation-jobs/{job['id']}/result", files={"file": ("generated.png", png_bytes("blue"), "image/png")})
    staged = c.get(f"/api/generation-jobs/{job['id']}").json()
    result_file = tmp_path / "library" / staged["result_path"]
    legacy_parameters = {"input_images": [{"result_path": "generation-results/missing-job/missing.png", "name": "missing.png"}]}
    with connect(tmp_path / "library") as conn:
        conn.execute("UPDATE generation_jobs SET parameters=? WHERE id=?", (json.dumps(legacy_parameters), job["id"]))
        conn.commit()
    initial_total = c.get("/api/items").json()["total"]

    response = c.post(f"/api/generation-jobs/{job['id']}/accept-as-new-item")

    assert response.status_code == 409
    assert result_file.is_file()
    assert c.get("/api/items").json()["total"] == initial_total
    assert c.get(f"/api/items/{source_item['id']}").json()["images"] == []
    after = c.get(f"/api/generation-jobs/{job['id']}").json()
    assert after["status"] == "succeeded"
    assert after["accepted_image_id"] is None


def test_accept_as_new_rejects_result_changed_after_staging(tmp_path):
    c = client(tmp_path)
    job = c.post("/api/generation-jobs", json={
        "provider": "manual_upload",
        "prompt_text": "staged result integrity",
    }).json()
    staged = c.post(
        f"/api/generation-jobs/{job['id']}/result",
        files={"file": ("generated.png", png_bytes("blue"), "image/png")},
    ).json()
    result_file = tmp_path / "library" / staged["result_path"]
    result_file.write_bytes(png_bytes("purple"))
    initial_total = c.get("/api/items").json()["total"]

    response = c.post(f"/api/generation-jobs/{job['id']}/accept-as-new-item")

    assert response.status_code == 409
    assert "changed after it was staged" in response.json()["detail"]
    assert c.get("/api/items").json()["total"] == initial_total
    after = c.get(f"/api/generation-jobs/{job['id']}").json()
    assert after["status"] == "succeeded"
    assert after["accepted_image_id"] is None
    assert result_file.read_bytes() == png_bytes("purple")


def test_accept_as_new_rejects_missing_result_integrity_record(tmp_path):
    c = client(tmp_path)
    job = c.post(
        "/api/generation-jobs",
        json={"provider": "manual_upload", "prompt_text": "missing staged integrity"},
    ).json()
    staged = c.post(
        f"/api/generation-jobs/{job['id']}/result",
        files={"file": ("generated.png", png_bytes("blue"), "image/png")},
    ).json()
    with connect(tmp_path / "library") as conn:
        conn.execute("UPDATE generation_jobs SET result_sha256=NULL WHERE id=?", (job["id"],))
        conn.commit()
    initial_total = c.get("/api/items").json()["total"]

    response = c.post(f"/api/generation-jobs/{job['id']}/accept-as-new-item")

    assert response.status_code == 409
    assert "integrity record is missing" in response.json()["detail"]
    assert c.get("/api/items").json()["total"] == initial_total
    assert (tmp_path / "library" / staged["result_path"]).is_file()


def test_accept_rejects_invalid_data_url_reference_without_mutating_source_item(tmp_path):
    c = client(tmp_path)
    source_item = create_source_item(c)
    bad_data_url = "data:image/png;base64," + base64.b64encode(b"not an image").decode()
    job = c.post("/api/generation-jobs", json={
        "source_item_id": source_item["id"],
        "provider": "manual_upload",
        "prompt_text": "accept invalid data url reference",
        "parameters": {"input_images": [{"data_url": bad_data_url, "name": "bad.png"}]},
    }).json()
    c.post(f"/api/generation-jobs/{job['id']}/result", files={"file": ("generated.png", png_bytes("blue"), "image/png")})
    staged = c.get(f"/api/generation-jobs/{job['id']}").json()
    result_file = tmp_path / "library" / staged["result_path"]

    response = c.post(f"/api/generation-jobs/{job['id']}/accept")

    assert response.status_code == 409
    assert result_file.is_file()
    assert c.get(f"/api/items/{source_item['id']}").json()["images"] == []
    after = c.get(f"/api/generation-jobs/{job['id']}").json()
    assert after["status"] == "succeeded"
    assert after["accepted_image_id"] is None


def test_accept_rejects_malformed_data_url_reference_without_mutating_source_item(tmp_path):
    c = client(tmp_path)
    source_item = create_source_item(c)
    job = c.post("/api/generation-jobs", json={
        "source_item_id": source_item["id"],
        "provider": "manual_upload",
        "prompt_text": "accept malformed data url reference",
        "parameters": {"input_images": [{"data_url": "https://example.invalid/image.png", "name": "bad.png"}]},
    }).json()
    c.post(f"/api/generation-jobs/{job['id']}/result", files={"file": ("generated.png", png_bytes("blue"), "image/png")})
    staged = c.get(f"/api/generation-jobs/{job['id']}").json()
    result_file = tmp_path / "library" / staged["result_path"]

    response = c.post(f"/api/generation-jobs/{job['id']}/accept")

    assert response.status_code == 409
    assert result_file.is_file()
    assert c.get(f"/api/items/{source_item['id']}").json()["images"] == []
    after = c.get(f"/api/generation-jobs/{job['id']}").json()
    assert after["status"] == "succeeded"
    assert after["accepted_image_id"] is None


@pytest.mark.parametrize("save_as_new", [False, True])
def test_result_renditions_do_not_block_another_media_writer(tmp_path, monkeypatch, save_as_new):
    from backend.services.image_store import media_write_lock

    library = tmp_path / "library"
    repo = GenerationJobRepository(library)
    item = repo.items.create_item(ItemCreate(title="Result", prompts=[PromptIn(text="source")]))
    job = repo.create_job(GenerationJobCreate(source_item_id=item.id, prompt_text="source"))
    repo.stage_result(job.id, png_bytes("orange", (128, 95)), "result.png")
    original = Image.Image.save
    encodes = []

    def another_writer():
        with media_write_lock(library, wait_seconds=0):
            return True

    def save(image, fp, format=None, **options):
        if format == "WEBP":
            with ThreadPoolExecutor(max_workers=1) as pool:
                assert pool.submit(another_writer).result(timeout=3)
            encodes.append(options["quality"])
        return original(image, fp, format, **options)

    monkeypatch.setattr(Image.Image, "save", save)
    accepted = repo.accept_result_as_new_item(job.id) if save_as_new else repo.accept_result(job.id)
    assert accepted.job.status == "accepted"
    assert encodes == [82, 88]


def test_accept_as_new_prevalidates_storeable_result_before_creating_item(tmp_path, monkeypatch):
    c = client(tmp_path)
    source_item = create_source_item(c)
    job = c.post("/api/generation-jobs", json={
        "source_item_id": source_item["id"],
        "provider": "manual_upload",
        "prompt_text": "oversized accept as new",
    }).json()
    c.post(f"/api/generation-jobs/{job['id']}/result", files={"file": ("generated.png", png_bytes("blue"), "image/png")})
    staged = c.get(f"/api/generation-jobs/{job['id']}").json()
    result_file = tmp_path / "library" / staged["result_path"]
    initial_total = c.get("/api/items").json()["total"]
    monkeypatch.setattr("backend.services.generation_jobs.MAX_IMAGE_PIXELS", 1)

    response = c.post(f"/api/generation-jobs/{job['id']}/accept-as-new-item")

    assert response.status_code == 409
    assert result_file.is_file()
    assert c.get("/api/items").json()["total"] == initial_total
    assert c.get(f"/api/items/{source_item['id']}").json()["images"] == []
    after = c.get(f"/api/generation-jobs/{job['id']}").json()
    assert after["status"] == "succeeded"
    assert after["accepted_image_id"] is None


def test_discard_lazily_repairs_legacy_generation_job_references(tmp_path, monkeypatch):
    c = client(tmp_path)
    monkeypatch.setattr("backend.routers.generation_jobs.enqueue_generation_jobs", lambda library_path, *, provider: None)

    source = c.post("/api/generation-jobs", json={"provider": "manual_upload", "prompt_text": "legacy source"}).json()
    c.post(f"/api/generation-jobs/{source['id']}/result", files={"file": ("source.png", png_bytes("blue"), "image/png")})
    source = c.get(f"/api/generation-jobs/{source['id']}").json()
    source_path = source["result_path"]

    downstream = c.post("/api/generation-jobs", json={"provider": "manual_upload", "prompt_text": "legacy downstream"}).json()
    legacy_parameters = {
        "input_images": [{"result_path": source_path, "preview_path": source_path, "name": "legacy-source.png"}]
    }
    with connect(tmp_path / "library") as conn:
        conn.execute("UPDATE generation_jobs SET parameters=? WHERE id=?", (json.dumps(legacy_parameters), downstream["id"]))
        conn.commit()

    response = c.post(f"/api/generation-jobs/{source['id']}/discard")

    assert response.status_code == 200
    discarded = response.json()
    assert discarded["status"] == "discarded"
    assert not (tmp_path / "library" / source_path).exists()

    repaired = c.get(f"/api/generation-jobs/{downstream['id']}").json()
    repaired_spec = repaired["parameters"]["input_images"][0]
    assert repaired_spec["result_path"] != source_path
    assert repaired_spec["preview_path"] == repaired_spec["result_path"]
    assert repaired_spec["result_path"].startswith(f"generation-references/{downstream['id']}/")
    assert (tmp_path / "library" / repaired_spec["result_path"]).is_file()
    assert repaired["metadata"]["reference_image_copies"][0]["source_result_path"] == source_path
    assert repaired["metadata"]["reference_image_repair"]["repaired_from_discard_job_id"] == source["id"]


def test_discard_status_conflict_does_not_repair_downstream_reference(tmp_path, monkeypatch):
    repo = GenerationJobRepository(tmp_path / "library")
    source = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="discard race source"))
    source = repo.stage_result(source.id, png_bytes("black"), "source.png")
    downstream = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="discard race downstream"))
    legacy_parameters = {
        "input_images": [{"result_path": source.result_path, "preview_path": source.result_path, "name": "source.png"}]
    }
    with connect(tmp_path / "library") as conn:
        conn.execute("UPDATE generation_jobs SET parameters=? WHERE id=?", (json.dumps(legacy_parameters), downstream.id))
        conn.commit()

    started = Event()
    release = Event()
    original_check = repo._result_path_is_discardable

    def gated_check(job):
        result = original_check(job)
        started.set()
        assert release.wait(5)
        return result

    monkeypatch.setattr(repo, "_result_path_is_discardable", gated_check)
    with ThreadPoolExecutor(max_workers=1) as pool:
        pending = pool.submit(repo.discard_job, source.id)
        assert started.wait(5)
        with connect(tmp_path / "library") as conn:
            conn.execute("UPDATE generation_jobs SET status='failed' WHERE id=?", (source.id,))
            conn.commit()
        release.set()
        with pytest.raises(GenerationJobConflict):
            pending.result()

    assert repo.get_job(source.id).status == "failed"
    assert repo.get_job(downstream.id).parameters == legacy_parameters
    assert repo.get_job(downstream.id).metadata.get("reference_image_copies") is None


def test_discard_retry_status_conflict_does_not_repair_downstream_reference(tmp_path, monkeypatch):
    repo = GenerationJobRepository(tmp_path / "library")
    source = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="retry race source"))
    source = repo.stage_result(source.id, png_bytes("silver"), "source.png")
    downstream = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="retry race downstream"))
    legacy_parameters = {"input_images": [{"result_path": source.result_path, "name": "source.png"}]}
    with connect(tmp_path / "library") as conn:
        conn.execute("UPDATE generation_jobs SET parameters=? WHERE id=?", (json.dumps(legacy_parameters), downstream.id))
        conn.commit()

    started = Event()
    release = Event()
    original_check = repo._result_path_is_discardable

    def gated_check(job):
        result = original_check(job)
        started.set()
        assert release.wait(5)
        return result

    monkeypatch.setattr(repo, "_result_path_is_discardable", gated_check)
    with ThreadPoolExecutor(max_workers=1) as pool:
        pending = pool.submit(repo.discard_and_retry_job, source.id)
        assert started.wait(5)
        with connect(tmp_path / "library") as conn:
            conn.execute("UPDATE generation_jobs SET status='failed' WHERE id=?", (source.id,))
            conn.commit()
        release.set()
        with pytest.raises(GenerationJobConflict):
            pending.result()

    assert repo.get_job(source.id).status == "failed"
    assert repo.get_job(downstream.id).parameters == legacy_parameters
    assert repo.get_job(downstream.id).metadata.get("reference_image_copies") is None


def test_discard_repair_and_failed_retry_snapshot_reference_before_source_cleanup(tmp_path, monkeypatch):
    repo = GenerationJobRepository(tmp_path / "library")
    source = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="repair source"))
    source = repo.stage_result(source.id, png_bytes("olive"), "source.png")
    downstream = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="repair downstream"))
    legacy_parameters = {
        "input_images": [{"result_path": source.result_path, "preview_path": source.result_path, "name": "source.png"}]
    }
    with connect(tmp_path / "library") as conn:
        conn.execute(
            "UPDATE generation_jobs SET parameters=?, status='failed', error=? WHERE id=?",
            (json.dumps(legacy_parameters), "failed downstream", downstream.id),
        )
        conn.commit()

    started = Event()
    release = Event()
    original_repair = repo._repair_generation_job_references_to_result

    def gated_repair(job):
        started.set()
        assert release.wait(5)
        return original_repair(job)

    monkeypatch.setattr(repo, "_repair_generation_job_references_to_result", gated_repair)
    with ThreadPoolExecutor(max_workers=2) as pool:
        discard_future = pool.submit(repo.discard_job, source.id)
        assert started.wait(5)
        retry_future = pool.submit(repo.retry_failed_job, downstream.id)
        retry = retry_future.result()
        release.set()
        discarded = discard_future.result()

    retry_spec = retry.parameters["input_images"][0]
    assert discarded.status == "discarded"
    assert retry_spec["result_path"].startswith(f"generation-references/{retry.id}/")
    assert retry_spec["preview_path"] == retry_spec["result_path"]
    assert (tmp_path / "library" / retry_spec["result_path"]).is_file()
    assert not (tmp_path / "library" / source.result_path).exists()


def test_discard_repair_failure_leaves_pending_marker_for_idempotent_resume(tmp_path, monkeypatch):
    repo = GenerationJobRepository(tmp_path / "library")
    source = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="pending source"))
    source = repo.stage_result(source.id, png_bytes("plum"), "source.png")
    downstream = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="pending downstream"))
    legacy_parameters = {"input_images": [{"result_path": source.result_path, "name": "source.png"}]}
    with connect(tmp_path / "library") as conn:
        conn.execute("UPDATE generation_jobs SET parameters=? WHERE id=?", (json.dumps(legacy_parameters), downstream.id))
        conn.commit()

    original_repair = repo._repair_generation_job_references_to_result

    def fail_once(_job):
        raise GenerationJobConflict("repair unavailable")

    monkeypatch.setattr(repo, "_repair_generation_job_references_to_result", fail_once)
    with pytest.raises(GenerationJobConflict, match="repair unavailable"):
        repo.discard_job(source.id)

    pending = repo.get_job(source.id)
    assert pending.status == "discarded"
    assert pending.metadata["discard_repair_pending"] is True
    assert (tmp_path / "library" / source.result_path).is_file()

    monkeypatch.setattr(repo, "_repair_generation_job_references_to_result", original_repair)
    resumed = repo.discard_job(source.id)

    assert resumed.status == "discarded"
    assert resumed.metadata.get("discard_repair_pending") is None
    repaired = repo.get_job(downstream.id)
    repaired_path = repaired.parameters["input_images"][0]["result_path"]
    assert repaired_path.startswith(f"generation-references/{downstream.id}/")
    assert not (tmp_path / "library" / source.result_path).exists()


def test_concurrent_discards_merge_two_source_repairs_into_one_downstream_job(tmp_path):
    library = tmp_path / "library"
    repo = GenerationJobRepository(library)
    first = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="first source"))
    second = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="second source"))
    first = repo.stage_result(first.id, png_bytes("red"), "first.png")
    second = repo.stage_result(second.id, png_bytes("blue"), "second.png")
    downstream = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="two source downstream"))
    parameters = {
        "input_images": [
            {"result_path": first.result_path, "preview_path": first.result_path, "name": "first.png"},
            {"result_path": second.result_path, "preview_path": second.result_path, "name": "second.png"},
        ]
    }
    with connect(library) as conn:
        conn.execute("UPDATE generation_jobs SET parameters=? WHERE id=?", (json.dumps(parameters), downstream.id))
        conn.commit()

    with ThreadPoolExecutor(max_workers=2) as pool:
        discarded = list(pool.map(repo.discard_job, [first.id, second.id]))

    assert {job.status for job in discarded} == {"discarded"}
    repaired_specs = repo.get_job(downstream.id).parameters["input_images"]
    assert all(spec["result_path"].startswith(f"generation-references/{downstream.id}/") for spec in repaired_specs)
    assert all(spec["preview_path"] == spec["result_path"] for spec in repaired_specs)
    assert not (library / first.result_path).exists()
    assert not (library / second.result_path).exists()


@pytest.mark.parametrize("retry", [False, True])
def test_discard_file_removal_failure_keeps_pending_repair_for_retry(tmp_path, monkeypatch, retry):
    repo = GenerationJobRepository(tmp_path / "library")
    source = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="locked result"))
    source = repo.stage_result(source.id, png_bytes("green"), "source.png")
    original_remove = repo._remove_discarded_result_file

    def fail_remove(_path):
        raise GenerationJobConflict("Generation result could not be removed. Retry the discard.")

    monkeypatch.setattr(repo, "_remove_discarded_result_file", fail_remove)
    with pytest.raises(GenerationJobConflict, match="could not be removed"):
        if retry:
            repo.discard_and_retry_job(source.id)
        else:
            repo.discard_job(source.id)

    pending = repo.get_job(source.id)
    assert pending.metadata["discard_repair_pending"] is True
    assert (repo.library_path / source.result_path).is_file()

    monkeypatch.setattr(repo, "_remove_discarded_result_file", original_remove)
    if retry:
        recovered = repo.discard_and_retry_job(source.id)
        resumed = recovered.discarded_job
        assert recovered.retry_job.id == pending.metadata["retried_by_generation_job_id"]
    else:
        resumed = repo.discard_job(source.id)
    assert resumed.metadata.get("discard_repair_pending") is None
    assert not (repo.library_path / source.result_path).exists()


def test_backend_restart_resumes_pending_discard_repair(tmp_path, monkeypatch):
    from backend.services.generation_queue import recover_interrupted_generation_jobs

    library = tmp_path / "library"
    repo = GenerationJobRepository(library)
    source = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="restart repair source"))
    source = repo.stage_result(source.id, png_bytes("navy"), "source.png")
    downstream = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="restart repair downstream"))
    legacy_parameters = {"input_images": [{"result_path": source.result_path, "name": "source.png"}]}
    with connect(library) as conn:
        conn.execute("UPDATE generation_jobs SET parameters=? WHERE id=?", (json.dumps(legacy_parameters), downstream.id))
        conn.commit()

    original_repair = GenerationJobRepository._repair_generation_job_references_to_result

    def fail_repair(_job):
        raise GenerationJobConflict("repair unavailable")

    monkeypatch.setattr(repo, "_repair_generation_job_references_to_result", fail_repair)
    with pytest.raises(GenerationJobConflict, match="repair unavailable"):
        repo.discard_job(source.id)

    monkeypatch.setattr(GenerationJobRepository, "_repair_generation_job_references_to_result", original_repair)
    recover_interrupted_generation_jobs(library)

    resumed = GenerationJobRepository(library).get_job(source.id)
    repaired = GenerationJobRepository(library).get_job(downstream.id)
    assert resumed.metadata.get("discard_repair_pending") is None
    assert repaired.parameters["input_images"][0]["result_path"].startswith(
        f"generation-references/{downstream.id}/"
    )
    assert not (library / source.result_path).exists()


def test_generation_job_can_discard_unsaved_result_and_retry_same_settings(tmp_path, monkeypatch):
    c = client(tmp_path)
    source_item = create_source_item(c)
    enqueue_calls = []

    def fake_enqueue(library_path, *, provider):
        enqueue_calls.append((Path(library_path), provider))

    monkeypatch.setattr("backend.routers.generation_jobs.enqueue_generation_jobs", fake_enqueue)
    job = c.post("/api/generation-jobs", json={
        "source_item_id": source_item["id"],
        "mode": "text_to_image",
        "provider": "openai_codex_oauth_native",
        "model": "gpt-image-2",
        "prompt_language": "en",
        "prompt_text": "A cinematic moonlit robot",
        "edited_prompt_text": "A cinematic moonlit robot holding a lantern",
        "reference_image_ids": ["img_reference"],
        "parameters": {"requested_aspect_ratio": "1:1", "quality": "high"},
    }).json()
    c.post(
        f"/api/generation-jobs/{job['id']}/result",
        files={"file": ("generated.png", png_bytes("blue"), "image/png")},
    )
    staged = c.get(f"/api/generation-jobs/{job['id']}").json()
    result_path = staged["result_path"]
    result_file = tmp_path / "library" / result_path
    assert result_file.is_file()
    enqueue_calls.clear()

    response = c.post(f"/api/generation-jobs/{job['id']}/discard-and-retry")

    assert response.status_code == 200
    payload = response.json()
    discarded = payload["discarded_job"]
    retry = payload["retry_job"]
    assert discarded["id"] == job["id"]
    assert discarded["status"] == "discarded"
    assert discarded["result_path"] is None
    assert discarded["result_width"] is None
    assert discarded["result_height"] is None
    assert discarded["result_sha256"] is None
    assert discarded["metadata"]["discarded_result_path"] == result_path
    assert discarded["metadata"]["retried_by_generation_job_id"] == retry["id"]
    assert not result_file.exists()
    assert retry["id"] != job["id"]
    assert retry["status"] == "queued"
    assert retry["source_item_id"] == source_item["id"]
    assert retry["provider"] == "openai_codex_oauth_native"
    assert retry["model"] == "gpt-image-2"
    assert retry["prompt_text"] == "A cinematic moonlit robot"
    assert retry["edited_prompt_text"] == "A cinematic moonlit robot holding a lantern"
    assert retry["reference_image_ids"] == ["img_reference"]
    assert retry["parameters"] == {"requested_aspect_ratio": "1:1", "quality": "high"}
    assert retry["metadata"]["retry_of_generation_job_id"] == job["id"]
    assert retry["metadata"]["retry_reason"] == "discard_and_retry"
    assert enqueue_calls == [(tmp_path / "library", "openai_codex_oauth_native")]


def test_failed_generation_job_can_be_retried_without_rerunning_original(tmp_path, monkeypatch):
    c = client(tmp_path)
    source_item = create_source_item(c)
    enqueue_calls = []

    def fake_enqueue(library_path, *, provider):
        enqueue_calls.append((Path(library_path), provider))

    monkeypatch.setattr("backend.routers.generation_jobs.enqueue_generation_jobs", fake_enqueue)
    job = c.post("/api/generation-jobs", json={
        "source_item_id": source_item["id"],
        "mode": "text_to_image",
        "provider": "openai_codex_oauth_native",
        "model": "gpt-image-2",
        "prompt_language": "en",
        "prompt_text": "A failed robot portrait",
        "edited_prompt_text": "A failed robot portrait in rain",
        "reference_image_ids": ["img_reference"],
        "parameters": {"requested_aspect_ratio": "1:1", "quality": "high"},
    }).json()
    repo = GenerationJobRepository(tmp_path / "library")
    repo.mark_failed(job["id"], "Generation job was interrupted by backend restart. Retry to run it again.")
    enqueue_calls.clear()

    response = c.post(f"/api/generation-jobs/{job['id']}/retry")

    assert response.status_code == 200
    retry = response.json()
    original = c.get(f"/api/generation-jobs/{job['id']}").json()
    assert original["status"] == "failed"
    assert original["metadata"]["retried_by_generation_job_id"] == retry["id"]
    assert retry["id"] != job["id"]
    assert retry["status"] == "queued"
    assert retry["source_item_id"] == source_item["id"]
    assert retry["provider"] == "openai_codex_oauth_native"
    assert retry["model"] == "gpt-image-2"
    assert retry["prompt_text"] == "A failed robot portrait"
    assert retry["edited_prompt_text"] == "A failed robot portrait in rain"
    assert retry["reference_image_ids"] == ["img_reference"]
    assert retry["parameters"] == {"requested_aspect_ratio": "1:1", "quality": "high"}
    assert retry["metadata"]["retry_of_generation_job_id"] == job["id"]
    assert retry["metadata"]["retry_reason"] == "failed_retry"
    assert enqueue_calls == [(tmp_path / "library", "openai_codex_oauth_native")]

    second_retry = c.post(f"/api/generation-jobs/{job['id']}/retry")
    assert second_retry.status_code == 409
    assert "already been retried" in second_retry.json()["detail"]
    jobs = c.get("/api/generation-jobs", params={"limit": 10}).json()["jobs"]
    assert [candidate["metadata"].get("retry_of_generation_job_id") for candidate in jobs].count(job["id"]) == 1


def _concurrent_results(callable_, count=2):
    with ThreadPoolExecutor(max_workers=count) as pool:
        futures = [pool.submit(callable_) for _ in range(count)]
        return [future.result() for future in futures]


def test_concurrent_accept_result_creates_one_image_and_one_winner(tmp_path):
    c = client(tmp_path)
    source_item = create_source_item(c)
    repo = GenerationJobRepository(tmp_path / "library")
    job = repo.create_job(GenerationJobCreate(source_item_id=source_item["id"], provider="manual_upload", prompt_text="concurrent accept"))
    repo.stage_result(job.id, png_bytes("blue"), "generated.png")

    def accept():
        try:
            return ("ok", repo.accept_result(job.id))
        except GenerationJobConflict as exc:
            return ("conflict", str(exc))

    results = _concurrent_results(accept)

    assert [result[0] for result in results].count("ok") == 1
    assert [result[0] for result in results].count("conflict") == 1
    assert repo.get_job(job.id).status == "accepted"
    assert len(repo.items.get_item(source_item["id"]).images) == 1


def test_concurrent_accept_as_new_item_creates_one_item_and_one_winner(tmp_path):
    c = client(tmp_path)
    source_item = create_source_item(c)
    repo = GenerationJobRepository(tmp_path / "library")
    job = repo.create_job(GenerationJobCreate(source_item_id=source_item["id"], provider="manual_upload", prompt_text="concurrent variant"))
    repo.stage_result(job.id, png_bytes("purple"), "generated.png")

    def accept_as_new():
        try:
            return ("ok", repo.accept_result_as_new_item(job.id))
        except GenerationJobConflict as exc:
            return ("conflict", str(exc))

    results = _concurrent_results(accept_as_new)

    successful = [result[1] for result in results if result[0] == "ok"]
    assert successful
    assert len({result.item.id for result in successful}) == 1
    assert repo.get_job(job.id).status == "accepted"
    assert repo.items.list_items(limit=10).total == 2


def test_accept_as_new_replays_committed_save_after_lost_response(tmp_path):
    c = client(tmp_path)
    repo = GenerationJobRepository(tmp_path / "library")
    job = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="keep this prompt"))
    repo.stage_result(job.id, png_bytes("blue"), "generated.png")
    endpoint = f"/api/generation-jobs/{job.id}/accept-as-new-item"
    first = c.post(endpoint, json={"title": "Saved before connection dropped"})
    assert first.status_code == 200
    for updates in [
        {"title": "Later title"}, {"notes": "Edited after timeout"}, {"tags": ["local"]},
        {"include_reference_images": True}, {"prompts": [{"language": "en", "text": "Later prompt"}]},
    ]:
        changed = c.post(endpoint, json={"title": "Saved before connection dropped", **updates})
        assert changed.status_code == 409
        assert changed.headers["X-Library-Conflict"] == "generation-save-changed"
        assert "already saved" in changed.json()["detail"]
    # An identical retry confirms the original commit, with no duplicate item.
    replay = c.post(endpoint, json={"title": "Saved before connection dropped"})
    assert replay.status_code == 200
    assert replay.json()["item"]["id"] == first.json()["item"]["id"]
    assert replay.json()["job"]["accepted_image_id"] == first.json()["job"]["accepted_image_id"]
    assert replay.json()["item"]["title"] == "Saved before connection dropped"
    assert repo.items.list_items(limit=10).total == 1
    assert len(replay.json()["item"]["images"]) == 1
    assert repo.get_job(job.id).metadata["_generation_accept_mode"] == "new_item"
    assert not any(key.startswith("_generation_accept_") for key in replay.json()["job"]["metadata"])
    assert not any(key.startswith("_generation_accept_") for key in c.get(f"/api/generation-jobs/{job.id}").json()["metadata"])
    from backend.services.library_archives import backup_library, restore_library
    backup = backup_library(tmp_path / "library", tmp_path / "receipt.tar.gz")
    restored = restore_library(backup, tmp_path / "restored", confirm=True)
    with TestClient(create_app(restored)) as reopened:
        assert reopened.post(endpoint, json={"title": "Changed later"}).status_code == 409
        assert reopened.post(endpoint, json={"title": "Saved before connection dropped"}).status_code == 200


def test_batch_acceptance_destination_survives_reopen_until_deleted(tmp_path):
    c = client(tmp_path)
    repo = GenerationJobRepository(tmp_path / "library")
    group = repo.create_job_set(
        GenerationJobCreate(provider="openai_codex_oauth_native", prompt_text="A blue square"), count=3,
    )
    first, second, _ = group.jobs
    for job, color in ((first, "orange"), (second, "blue")):
        repo.stage_result(job.id, png_bytes(color), "result.png", {})
    accepted = repo.accept_result_as_new_item(first.id)
    destination = {"id": accepted.item.id, "title": accepted.item.title, "created_as_new": True}

    def get_group():
        return c.get(f"/api/generation-jobs/sets/{group.generation_group_id}").json()["jobs"]

    assert get_group()[0]["accepted_destination"] == destination
    assert c.get(f"/api/generation-jobs/{first.id}").json()["accepted_destination"] == destination
    listed = c.get("/api/generation-jobs").json()
    assert next(job for job in listed["jobs"] if job["id"] == first.id)["accepted_destination"] == destination
    second_save = c.post(f"/api/generation-jobs/{second.id}/accept-into-item", json={"item_id": accepted.item.id})
    assert second_save.status_code == 200
    grouped_replay = c.post(f"/api/generation-jobs/{second.id}/accept-into-item", json={"item_id": accepted.item.id})
    assert grouped_replay.status_code == 200
    assert len(grouped_replay.json()["item"]["images"]) == len(second_save.json()["item"]["images"]) == 2
    assert get_group()[1]["accepted_destination"] == {**destination, "created_as_new": False}
    repo.items.delete_item(accepted.item.id)
    assert get_group()[0]["accepted_destination"] is None


def test_failed_new_save_preserves_another_tabs_edits(tmp_path, monkeypatch):
    from backend.schemas import ItemUpdate

    repo = GenerationJobRepository(tmp_path / "library")
    job = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="Scene"))
    repo.stage_result(job.id, png_bytes(), "generated.png")
    target = None

    def concurrent_edit(_job_id, image_id, _token, *, new_item_request_hash):
        nonlocal target
        assert len(new_item_request_hash) == 64
        target = repo.items.get_image(image_id).item_id
        repo.items.update_item(target, ItemUpdate(title="Renamed from a different tab"))
        raise RuntimeError("Simulated save failure")

    monkeypatch.setattr(repo, "_finalize_acceptance", concurrent_edit)
    with pytest.raises(RuntimeError, match="Simulated save failure"):
        repo.accept_result_as_new_item(job.id)
    assert target is not None
    card = repo.items.get_item(target)
    assert card.title == "Renamed from a different tab"
    assert len(card.images) == 1
    assert (tmp_path / "library" / card.images[0].original_path).is_file()
    assert repo.get_job(job.id).status == "succeeded"
    monkeypatch.undo()
    recovered = repo.accept_result_as_new_item(job.id)
    assert recovered.item.id == card.id
    assert len(recovered.item.images) == 1
    assert recovered.item.title == card.title


def test_prompt_change_during_source_attachment_cannot_commit(tmp_path, monkeypatch):
    from backend.schemas import ItemUpdate

    repo = GenerationJobRepository(tmp_path / "library")
    source = repo.items.create_item(ItemCreate(
        title="Source", prompts=[PromptIn(language="en", text="Original", is_original=True)],
    ))
    job = repo.create_job(GenerationJobCreate(
        source_item_id=source.id, prompt_text="Original", prompt_language="en",
    ))
    repo.stage_result(job.id, png_bytes("purple"), "matching.png", {})
    finish = repo._finalize_acceptance

    def change_source_before_final_commit(*args, **kwargs):
        repo.items.update_item(source.id, ItemUpdate(prompts=[
            PromptIn(language="en", text="Revised in another tab", is_original=True),
        ]))
        return finish(*args, **kwargs)

    monkeypatch.setattr(repo, "_finalize_acceptance", change_source_before_final_commit)
    with pytest.raises(GenerationJobConflict, match="no longer matches"):
        repo.accept_result(job.id, require_matching_prompt=True)

    current = repo.items.get_item(source.id)
    assert current.prompts[0].text == "Revised in another tab"
    assert current.images == []
    assert repo.get_job(job.id).status == "succeeded"
    monkeypatch.setattr(repo, "_finalize_acceptance", finish)
    saved = repo.accept_result_as_new_item(job.id)
    assert saved.item.id != source.id
    assert saved.item.prompts[0].text == "Original"


def test_strict_source_attachment_checks_effective_prompt_but_explicit_attachment_still_works(tmp_path):
    c = client(tmp_path)
    repo = GenerationJobRepository(tmp_path / "library")
    source = repo.items.create_item(ItemCreate(
        title="Source", prompts=[PromptIn(language="en", text="Original", is_original=True)],
    ))
    different = repo.create_job(GenerationJobCreate(
        source_item_id=source.id, prompt_text="Original", edited_prompt_text="Different scene", prompt_language="en",
    ))
    repo.stage_result(different.id, png_bytes("red"), "different.png", {})
    rejected = c.post(f"/api/generation-jobs/{different.id}/accept?require_matching_prompt=true")
    assert rejected.status_code == 409
    assert repo.get_job(different.id).status == "succeeded"
    assert not repo.items.get_item(source.id).images
    explicit = c.post(f"/api/generation-jobs/{different.id}/accept-into-item", json={"item_id": source.id})
    assert explicit.status_code == 200
    assert explicit.json()["item"]["prompts"][0]["text"] == "Original"

    matching = repo.create_job(GenerationJobCreate(
        source_item_id=source.id, prompt_text="Original", prompt_language="en",
    ))
    repo.stage_result(matching.id, png_bytes("blue"), "matching.png", {})
    assert c.post(f"/api/generation-jobs/{matching.id}/accept?require_matching_prompt=true").status_code == 200


def test_accept_as_new_retry_does_not_recreate_deleted_target(tmp_path):
    c = client(tmp_path)
    repo = GenerationJobRepository(tmp_path / "library")
    job = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="deleted target"))
    repo.stage_result(job.id, png_bytes("blue"), "generated.png")
    accepted = repo.accept_result_as_new_item(job.id)
    repo.items.delete_item(accepted.item.id)
    replay = c.post(f"/api/generation-jobs/{job.id}/accept-as-new-item")
    assert replay.status_code == 409
    assert repo.items.list_items(limit=10).total == 0


@pytest.mark.parametrize("first_action", ["accept", "accept-into-item", "accept-as-new-item"])
def test_completed_save_rejects_other_destinations_without_creating_a_copy(tmp_path, first_action):
    c = client(tmp_path)
    source_item = create_source_item(c)
    repo = GenerationJobRepository(tmp_path / "library")
    job = repo.create_job(GenerationJobCreate(source_item_id=source_item["id"], provider="manual_upload", prompt_text="existing target"))
    repo.stage_result(job.id, png_bytes("blue"), "generated.png")
    base = f"/api/generation-jobs/{job.id}/"
    existing = {"item_id": source_item["id"]}
    new = {"title": "Separate work"}
    saved = c.post(base + first_action, json={
        "accept": None, "accept-into-item": existing, "accept-as-new-item": new,
    }[first_action])
    assert saved.status_code == 200
    as_new = first_action == "accept-as-new-item"
    target = saved.json()["item"]["id"]
    assert (target != source_item["id"]) == as_new
    other_actions = [("accept", None), ("accept-into-item", existing)] if as_new else [("accept-as-new-item", new)]
    for action, payload in other_actions:
        conflict = c.post(base + action, json=payload)
        assert conflict.status_code == 409
        assert conflict.headers.get("X-Library-Conflict") == "generation-save-changed"
    assert repo.items.list_items(limit=10).total == (2 if as_new else 1)
    assert [image.id for image in repo.items.get_item(target).images] == [saved.json()["job"]["accepted_image_id"]]
    if as_new:
        assert repo.items.get_item(source_item["id"]).images == []


def test_accept_as_new_replay_cannot_be_enabled_by_prompt_provenance(tmp_path):
    repo = GenerationJobRepository(tmp_path / "library")
    job = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="existing target"))
    target = repo.items.create_item(ItemCreate(title="Existing item", prompts=[
        PromptIn(language="en", text="Editable marker", is_original=True, provenance={"source_generation_job_id": job.id}),
    ]))
    repo.stage_result(job.id, png_bytes("blue"), "generated.png")
    repo.accept_result(job.id, target_item_id=target.id)
    with pytest.raises(GenerationJobConflict):
        repo.accept_result_as_new_item(job.id)
    assert repo.items.list_items(limit=10).total == 1


def test_stale_accept_claim_only_recovers_the_same_acceptance_mode(tmp_path):
    c = client(tmp_path)
    source_item = create_source_item(c)
    repo = GenerationJobRepository(tmp_path / "library")
    job = repo.create_job(
        GenerationJobCreate(
            source_item_id=source_item["id"],
            provider="manual_upload",
            prompt_text="mode-safe recovery",
        )
    )
    repo.stage_result(job.id, png_bytes("purple"), "generated.png")
    stale_at = (datetime.now(timezone.utc) - timedelta(minutes=11)).isoformat()
    with connect(tmp_path / "library") as conn:
        conn.execute(
            "UPDATE generation_jobs SET metadata=?, updated_at=? WHERE id=?",
            (
                json.dumps({
                    "_generation_accept_claim": {
                        "token": "accept_crashed_process",
                        "mode": "existing_item",
                    },
                    "_generation_accept_claim_at": stale_at,
                }),
                stale_at,
                job.id,
            ),
        )
        conn.commit()

    with pytest.raises(GenerationJobConflict, match="interrupted save"):
        repo.accept_result_as_new_item(job.id)

    accepted = repo.accept_result(job.id)
    assert accepted.job.status == "accepted"
    assert repo.items.list_items(limit=10).total == 1
    assert len(repo.items.get_item(source_item["id"]).images) == 1


def test_stage_result_cannot_replace_result_during_acceptance(tmp_path, monkeypatch):
    source = GenerationJobRepository(tmp_path / "library").items.create_item(
        ItemCreate(title="Stage race source", prompts=[PromptIn(language="en", text="source", is_original=True)])
    )
    repo = GenerationJobRepository(tmp_path / "library")
    job = repo.create_job(
        GenerationJobCreate(
            source_item_id=source.id,
            provider="manual_upload",
            prompt_text="stage accept race",
        )
    )
    staged = repo.stage_result(job.id, png_bytes("blue"), "first.png")
    store_started = Event()
    release_store = Event()
    original_store = repo._store_prepared_image

    def gated_store(prepared):
        store_started.set()
        assert release_store.wait(5)
        return original_store(prepared)

    monkeypatch.setattr(repo, "_store_prepared_image", gated_store)
    with ThreadPoolExecutor(max_workers=1) as pool:
        pending = pool.submit(repo.accept_result, job.id)
        assert store_started.wait(5)
        with pytest.raises(GenerationJobConflict, match="currently being accepted"):
            repo.stage_result(job.id, png_bytes("red"), "second.png")
        release_store.set()
        accepted = pending.result()

    final_job = repo.get_job(job.id)
    accepted_image = repo.items.get_image(accepted.job.accepted_image_id)
    with Image.open(repo.library_path / accepted_image.original_path) as image:
        assert image.getpixel((0, 0)) == (0, 0, 255)
    assert final_job.status == "accepted"
    assert final_job.result_path == staged.result_path
    assert final_job.result_sha256 == staged.result_sha256
    result_directory = repo.library_path / "generation-results" / job.id
    assert not any(
        path.name.startswith("result-") and path != repo.library_path / staged.result_path
        for path in result_directory.iterdir()
    )


@pytest.mark.parametrize("file_type,missing", [("PNG", 12), ("JPEG", 2), ("JPEG", 100)])
def test_stage_result_rejects_truncated_image_before_marking_job_succeeded(tmp_path, file_type, missing):
    repo = GenerationJobRepository(tmp_path / "library")
    job = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="truncated result"))
    source = BytesIO()
    Image.new("RGB", (128, 128), "blue").save(source, file_type)
    truncated = source.getvalue()[:-missing]

    with pytest.raises(GenerationJobConflict, match="invalid"):
        repo.stage_result(job.id, truncated, f"truncated.{file_type.lower()}")

    current = repo.get_job(job.id)
    assert current.status == "queued"
    assert current.result_path is None
    result_directory = repo.library_path / "generation-results" / job.id
    assert not result_directory.exists()


def test_accept_and_discard_race_does_not_resurrect_discarded_job(tmp_path, monkeypatch):
    c = client(tmp_path)
    source_item = create_source_item(c)
    repo = GenerationJobRepository(tmp_path / "library")
    job = repo.create_job(GenerationJobCreate(source_item_id=source_item["id"], provider="manual_upload", prompt_text="accept discard race"))
    repo.stage_result(job.id, png_bytes("green"), "generated.png")
    claim_started = Event()
    release_claim = Event()
    claim = repo._claim_acceptance

    def delayed_claim(*args, **kwargs):
        claim_started.set()
        assert release_claim.wait(5)
        return claim(*args, **kwargs)

    monkeypatch.setattr(repo, "_claim_acceptance", delayed_claim)
    with ThreadPoolExecutor(max_workers=1) as pool:
        pending = pool.submit(repo.accept_result, job.id)
        assert claim_started.wait(5)
        discarded = repo.discard_job(job.id)
        release_claim.set()
        with pytest.raises(GenerationJobConflict):
            pending.result()

    assert discarded.status == "discarded"
    assert repo.get_job(job.id).status == "discarded"
    assert repo.items.get_item(source_item["id"]).images == []


def test_accept_side_effect_failure_releases_claim_and_compensates_image(tmp_path, monkeypatch):
    c = client(tmp_path)
    source_item = create_source_item(c)
    repo = GenerationJobRepository(tmp_path / "library")
    job = repo.create_job(GenerationJobCreate(source_item_id=source_item["id"], provider="manual_upload", prompt_text="accept cleanup"))
    staged = repo.stage_result(job.id, png_bytes("orange"), "generated.png")
    result_path = tmp_path / "library" / staged.result_path

    def fail_reference_storage(*_args, **_kwargs):
        raise RuntimeError("reference side effect failed")

    monkeypatch.setattr(repo, "_store_input_reference_images", fail_reference_storage)
    with pytest.raises(RuntimeError, match="reference side effect failed"):
        repo.accept_result(job.id)

    assert repo.get_job(job.id).status == "succeeded"
    assert repo.get_job(job.id).metadata.get("_generation_accept_claim") is None
    assert repo.items.get_item(source_item["id"]).images == []
    assert result_path.is_file()


def test_stale_legacy_accept_claim_is_recovered_for_accept(tmp_path):
    c = client(tmp_path)
    source_item = create_source_item(c)
    repo = GenerationJobRepository(tmp_path / "library")
    job = repo.create_job(GenerationJobCreate(source_item_id=source_item["id"], provider="manual_upload", prompt_text="recover stale claim"))
    repo.stage_result(job.id, png_bytes("yellow"), "generated.png")
    stale_at = (datetime.now(timezone.utc) - timedelta(minutes=11)).isoformat()
    with connect(tmp_path / "library") as conn:
        conn.execute(
            "UPDATE generation_jobs SET metadata=?, updated_at=? WHERE id=?",
            (json.dumps({"_generation_accept_claim": "accept_crashed_process"}), stale_at, job.id),
        )
        conn.commit()

    accepted = repo.accept_result(job.id)

    assert accepted.job.status == "accepted"
    assert accepted.job.metadata.get("_generation_accept_claim") is None


def test_accept_reuses_side_effects_after_crash_before_finalize_and_legacy_claim_recovery(tmp_path, monkeypatch):
    repo = GenerationJobRepository(tmp_path / "library")
    source = repo.items.create_item(ItemCreate(title="Crash source", prompts=[PromptIn(language="en", text="source", is_original=True)]))
    job = repo.create_job(GenerationJobCreate(source_item_id=source.id, provider="manual_upload", prompt_text="crash accept"))
    repo.stage_result(job.id, png_bytes("navy"), "generated.png")

    class SimulatedCrash(BaseException):
        pass

    finalize = repo._finalize_acceptance
    monkeypatch.setattr(repo, "_finalize_acceptance", lambda *_args, **_kwargs: (_ for _ in ()).throw(SimulatedCrash()))
    with pytest.raises(SimulatedCrash):
        repo.accept_result(job.id)

    crashed = repo.get_job(job.id)
    stale_at = (datetime.now(timezone.utc) - timedelta(minutes=11)).isoformat()
    legacy_metadata = dict(crashed.metadata)
    legacy_metadata.pop("_generation_accept_artifacts", None)
    legacy_metadata.pop("_generation_accept_claim_at", None)
    legacy_metadata["_generation_accept_claim"] = "legacy-crashed-claim"
    with connect(tmp_path / "library") as conn:
        conn.execute(
            "UPDATE generation_jobs SET metadata=?, updated_at=? WHERE id=?",
            (json.dumps(legacy_metadata), stale_at, job.id),
        )
        conn.commit()

    monkeypatch.setattr(repo, "_finalize_acceptance", finalize)
    accepted = repo.accept_result(job.id)

    assert accepted.job.status == "accepted"
    assert len(repo.items.get_item(source.id).images) == 1
    assert accepted.job.accepted_image_id == repo.items.get_item(source.id).images[0].id
    assert not any(key.startswith("_generation_accept_") and key != "_generation_accept_mode" for key in accepted.job.metadata)


def test_accept_lease_loss_during_store_cleans_losing_claim_side_effects(tmp_path, monkeypatch):
    repo = GenerationJobRepository(tmp_path / "library")
    source = repo.items.create_item(ItemCreate(title="Lease source", prompts=[PromptIn(language="en", text="source", is_original=True)]))
    job = repo.create_job(GenerationJobCreate(source_item_id=source.id, provider="manual_upload", prompt_text="lease race"))
    repo.stage_result(job.id, png_bytes("maroon"), "generated.png")
    monkeypatch.setattr("backend.services.generation_jobs.ACCEPT_CLAIM_LEASE_AFTER", timedelta(0))
    started = Event()
    release = Event()
    original_store = repo._store_prepared_image

    def gated_store(prepared):
        started.set()
        assert release.wait(5)
        return original_store(prepared)

    monkeypatch.setattr(repo, "_store_prepared_image", gated_store)
    with ThreadPoolExecutor(max_workers=1) as pool:
        pending = pool.submit(repo.accept_result, job.id)
        assert started.wait(5)
        discarded = repo.discard_job(job.id)
        release.set()
        with pytest.raises(GenerationJobConflict):
            pending.result()

    assert discarded.status == "discarded"
    assert repo.items.get_item(source.id).images == []
    originals = tmp_path / "library" / "originals"
    assert not originals.exists() or not any(path.is_file() for path in originals.rglob("*"))


@pytest.mark.parametrize("copied", [False, True])
def test_missing_interrupted_card_is_not_recreated_or_redirected(tmp_path, monkeypatch, copied):
    library = tmp_path / "library"
    repo = GenerationJobRepository(library)
    job = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="interrupted card"))
    repo.stage_result(job.id, png_bytes(), "generated.png")

    class SimulatedCrash(BaseException):
        pass

    with monkeypatch.context() as patch:
        patch.setattr(repo, "_append_claimed_result", lambda *a, **kw: (_ for _ in ()).throw(SimulatedCrash()))
        with pytest.raises(SimulatedCrash):
            repo.accept_result_as_new_item(job.id)
    metadata = repo.get_job(job.id).metadata
    card_id = metadata["_generation_accept_artifacts"]["item_id"]
    card = repo.items.delete_item(card_id)
    if copied:
        other = repo.items.create_item(ItemCreate(title="Independent", prompts=card.prompts))
    metadata["_generation_accept_claim_at"] = (datetime.now(timezone.utc) - timedelta(minutes=12)).isoformat()
    with connect(library) as conn:
        conn.execute("UPDATE generation_jobs SET metadata=? WHERE id=?", (json.dumps(metadata), job.id))
    for _ in range(2):
        with pytest.raises(GenerationJobConflict, match="target item"):
            repo.accept_result_as_new_item(job.id)
        assert repo.get_job(job.id).status == "succeeded"
        assert repo.items.list_items().total == int(copied)
        if copied:
            assert repo.items.get_item(other.id).images == []


def test_fresh_save_ignores_copied_prompt_provenance(tmp_path):
    repo = GenerationJobRepository(tmp_path / "library")
    job = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="new result"))
    repo.stage_result(job.id, png_bytes(), "generated.png")
    other = repo.items.create_item(ItemCreate(title="Independent", prompts=[PromptIn(
        language="en", text="copied", is_original=True, provenance={"source_generation_job_id": job.id},
    )]))
    accepted = repo.accept_result_as_new_item(job.id)
    assert accepted.item.id != other.id
    assert repo.items.get_item(other.id).images == []


@pytest.mark.parametrize("phase", ["before_journal", "no_image", "result_only", "one_reference", "complete"])
def test_resume_v012_save_preserves_reference_progress(tmp_path, monkeypatch, phase):
    """v0.12.0 always copied inputs, without an include_references flag or a request fingerprint."""
    library = tmp_path / "library"
    repo = GenerationJobRepository(library)
    inputs = []
    for color in ("pink", "blue"):
        source = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text=color))
        source = repo.stage_result(source.id, png_bytes(color), color + ".png")
        inputs.append({"result_path": source.result_path, "name": color + ".png"})
    job = repo.create_job(GenerationJobCreate(
        provider="manual_upload", prompt_text="old save", parameters={"input_images": inputs},
    ))
    repo.stage_result(job.id, png_bytes("indigo"), "generated.png")

    class SimulatedCrash(BaseException):
        pass

    add = repo.items._append_image

    def stop_after_partial_write(conn, card_id, image):
        if len(repo.items._get_item(conn, card_id).images) == {"result_only": 1, "one_reference": 2}[phase]:
            raise SimulatedCrash()
        return add(conn, card_id, image)

    with monkeypatch.context() as patch:
        if phase == "complete":
            patch.setattr(repo, "_finalize_acceptance", lambda *a, **kw: (_ for _ in ()).throw(SimulatedCrash()))
        elif phase in {"before_journal", "no_image"}:
            patch.setattr(repo, "_append_claimed_result", lambda *a, **kw: (_ for _ in ()).throw(SimulatedCrash()))
        else:
            patch.setattr(repo.items, "_append_image", stop_after_partial_write)
        with pytest.raises(SimulatedCrash):
            repo.accept_result_as_new_item(job.id)

    metadata = repo.get_job(job.id).metadata
    journal = metadata["_generation_accept_artifacts"]
    metadata["_generation_accept_claim"].pop("atomic")
    journal.pop("include_references")
    journal.pop("request_hash")
    journal.pop("reference_copies", None)
    assert journal["references_complete"] == (phase == "complete")
    if phase == "before_journal":
        metadata.pop("_generation_accept_artifacts")
    card_id = journal["item_id"]
    original_ids = {image.id for image in repo.items.get_item(card_id).images}
    metadata["_generation_accept_claim_at"] = (datetime.now(timezone.utc) - timedelta(minutes=12)).isoformat()
    with connect(library) as conn:
        conn.execute("UPDATE generation_jobs SET metadata=? WHERE id=?", (json.dumps(metadata), job.id))
    if phase == "complete":
        # Reference files already copied to the card must not require the original inputs again.
        monkeypatch.setattr(repo, "_prepare_input_reference_images", lambda *a, **kw: pytest.fail("re-read inputs"))
    if phase in {"before_journal", "result_only"}:
        # A failed recovery releases its lease, but the partial card still exists.
        with monkeypatch.context() as patch:
            patch.setattr(repo, "_prepare_input_reference_images", lambda *a, **kw: (_ for _ in ()).throw(OSError("offline")))
            with pytest.raises(OSError, match="offline"):
                repo.accept_result_as_new_item(job.id)
        with pytest.raises(GenerationJobConflict, match="interrupted save"):
            repo.accept_result(job.id, card_id)
        with pytest.raises(GenerationJobConflict, match="interrupted save"):
            repo.discard_job(job.id)
    # Retry under a new monthly storage directory. Existing images and files
    # from the previous month still belong to this save.
    monkeypatch.setattr("backend.services.image_store._rel", lambda kind, sha, ext: Path(kind) / "2099" / "12" / (sha + ext))
    recovered = repo.accept_result_as_new_item(job.id)
    assert recovered.job.status == "accepted"
    assert recovered.item.id == card_id
    assert repo.items.list_items().total == 1
    assert original_ids <= {image.id for image in recovered.item.images}
    assert sorted(image.role for image in recovered.item.images) == ["reference_image", "reference_image", "result_image"]
    assert {(library / image.original_path).read_bytes() for image in recovered.item.images} == {
        png_bytes(color) for color in ("pink", "blue", "indigo")
    }
    if phase in {"result_only", "one_reference", "complete"}:
        assert len(list((library / "originals" / "2099").rglob("*.png"))) == 3 - len(original_ids)


@pytest.mark.parametrize("legacy", [False, True])
def test_interrupted_new_save_never_acknowledges_newer_fields(tmp_path, monkeypatch, legacy):
    c = client(tmp_path)
    library = tmp_path / "library"
    repo = GenerationJobRepository(library)
    source = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="reference"))
    source = repo.stage_result(source.id, png_bytes("pink"), "reference.png")
    job = repo.create_job(GenerationJobCreate(
        provider="manual_upload", prompt_text="save recovery",
        parameters={"input_images": [{"result_path": source.result_path, "name": "reference.png"}]},
    ))
    repo.stage_result(job.id, png_bytes("indigo"), "generated.png")
    original = {"title": "Saved before interruption", "include_reference_images": False}

    class SimulatedCrash(BaseException):
        pass

    with monkeypatch.context() as patch:
        patch.setattr(repo, "_finalize_acceptance", lambda *a, **kw: (_ for _ in ()).throw(SimulatedCrash()))
        with pytest.raises(SimulatedCrash):
            repo.accept_result_as_new_item(job.id, GenerationJobAcceptAsNewItemRequest(**original))

    metadata = repo.get_job(job.id).metadata
    card_id = metadata["_generation_accept_artifacts"]["item_id"]
    if legacy:
        metadata.pop("_generation_accept_artifacts")
        metadata["_generation_accept_claim"].pop("atomic")
    metadata["_generation_accept_claim_at"] = (datetime.now(timezone.utc) - timedelta(minutes=12)).isoformat()
    with connect(library) as conn:
        conn.execute("UPDATE generation_jobs SET metadata=? WHERE id=?", (json.dumps(metadata), job.id))
        conn.commit()
    assert c.patch(f"/api/items/{card_id}", json={"notes": "Other tab"}).status_code == 200
    endpoint = f"/api/generation-jobs/{job.id}/accept-as-new-item"
    for _ in range(2):
        attempt = c.post(endpoint, json={"title": "Edited later", "include_reference_images": True})
        assert attempt.status_code == 409
        assert attempt.headers["X-Library-Conflict"] == "generation-save-changed"
    assert repo.get_job(job.id).status == "accepted"
    card = repo.items.get_item(card_id)
    assert card.title == original["title"]
    assert card.notes == "Other tab"
    assert [image.role for image in card.images] == ["result_image"]
    assert repo.items.list_items().total == 1
    replay = c.post(endpoint, json=original)
    assert replay.status_code == (409 if legacy else 200)


def test_accept_as_new_reuses_item_and_image_after_crash_before_finalize(tmp_path, monkeypatch):
    repo = GenerationJobRepository(tmp_path / "library")
    source = repo.items.create_item(ItemCreate(title="Crash source", prompts=[PromptIn(language="en", text="source", is_original=True)]))
    job = repo.create_job(GenerationJobCreate(source_item_id=source.id, provider="manual_upload", prompt_text="crash variant"))
    repo.stage_result(job.id, png_bytes("indigo"), "generated.png")

    class SimulatedCrash(BaseException):
        pass

    finalize = repo._finalize_acceptance
    monkeypatch.setattr(repo, "_finalize_acceptance", lambda *_args, **_kwargs: (_ for _ in ()).throw(SimulatedCrash()))
    with pytest.raises(SimulatedCrash):
        repo.accept_result_as_new_item(job.id)

    crashed = repo.get_job(job.id)
    stale_at = (datetime.now(timezone.utc) - timedelta(minutes=11)).isoformat()
    legacy_metadata = dict(crashed.metadata)
    legacy_metadata.pop("_generation_accept_artifacts", None)
    legacy_metadata.pop("_generation_accept_claim_at", None)
    legacy_metadata["_generation_accept_claim"] = "legacy-crashed-claim"
    with connect(tmp_path / "library") as conn:
        conn.execute(
            "UPDATE generation_jobs SET metadata=?, updated_at=? WHERE id=?",
            (json.dumps(legacy_metadata), stale_at, job.id),
        )
        conn.commit()

    monkeypatch.setattr(repo, "_finalize_acceptance", finalize)
    accepted = repo.accept_result_as_new_item(job.id)

    assert accepted.job.status == "accepted"
    assert accepted.item.id != source.id
    assert repo.items.list_items(limit=10).total == 2
    assert len(accepted.item.images) == 1
    # No request fingerprint survives in a legacy save. Do not backfill one
    # from the later request as it may describe different edits.
    assert {key for key in accepted.job.metadata if key.startswith("_generation_accept_")} == {"_generation_accept_mode"}


def test_stale_timestamped_accept_claim_is_recovered_for_discard_and_retry(tmp_path):
    repo = GenerationJobRepository(tmp_path / "library")
    job = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="recover stale discard"))
    repo.stage_result(job.id, png_bytes("teal"), "generated.png")
    stale_at = (datetime.now(timezone.utc) - timedelta(minutes=11)).isoformat()
    with connect(tmp_path / "library") as conn:
        conn.execute(
            "UPDATE generation_jobs SET metadata=?, updated_at=? WHERE id=?",
            (json.dumps({
                "_generation_accept_claim": "accept_crashed_process",
                "_generation_accept_claim_at": stale_at,
            }), stale_at, job.id),
        )
        conn.commit()

    retried = repo.discard_and_retry_job(job.id)

    assert retried.discarded_job.status == "discarded"
    assert retried.retry_job.status == "queued"


def test_stale_timestamped_accept_claim_is_recovered_for_discard(tmp_path):
    repo = GenerationJobRepository(tmp_path / "library")
    job = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="recover stale discard only"))
    repo.stage_result(job.id, png_bytes("gray"), "generated.png")
    stale_at = (datetime.now(timezone.utc) - timedelta(minutes=11)).isoformat()
    with connect(tmp_path / "library") as conn:
        conn.execute(
            "UPDATE generation_jobs SET metadata=?, updated_at=? WHERE id=?",
            (json.dumps({
                "_generation_accept_claim": "accept_crashed_process",
                "_generation_accept_claim_at": stale_at,
            }), stale_at, job.id),
        )
        conn.commit()

    discarded = repo.discard_job(job.id)

    assert discarded.status == "discarded"


@pytest.mark.parametrize("retry", [False, True])
def test_discard_rechecks_a_save_journal_written_after_preflight(tmp_path, monkeypatch, retry):
    library = tmp_path / "library"
    repo = GenerationJobRepository(library)
    job = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="save while discarding"))
    staged = repo.stage_result(job.id, png_bytes(), "generated.png")
    eligible = repo._result_path_is_discardable

    class Crash(BaseException):
        pass

    def interrupt(*args, **kwargs):
        raise Crash()

    def concurrent_save(record):
        assert eligible(record)
        other = GenerationJobRepository(library)
        monkeypatch.setattr(other, "_finalize_acceptance", interrupt)
        with pytest.raises(Crash):
            other.accept_result_as_new_item(job.id)
        claim = other.get_job(job.id).metadata["_generation_accept_claim"]
        other._release_acceptance(job.id, claim["token"])
        return True

    monkeypatch.setattr(repo, "_result_path_is_discardable", concurrent_save)
    with pytest.raises(GenerationJobConflict, match="interrupted save"):
        (repo.discard_and_retry_job if retry else repo.discard_job)(job.id)
    assert repo.get_job(job.id).status == "succeeded"
    assert (library / staged.result_path).read_bytes() == png_bytes()
    assert repo.accept_result_as_new_item(job.id).job.status == "accepted"
    assert repo.items.list_items().total == 1


def test_failed_save_preserves_the_only_result_chosen_in_another_tab(tmp_path, monkeypatch):
    repo = GenerationJobRepository(tmp_path / "library")
    first = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="first"))
    repo.stage_result(first.id, png_bytes("red"), "first.png")
    card = repo.accept_result_as_new_item(first.id).item
    second = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="second"))
    repo.stage_result(second.id, png_bytes("green"), "second.png")

    def reclassify_then_fail(_job_id, image_id, _token, **kwargs):
        repo.items.update_images(card.id, ItemImagesUpdate(images=[
            ItemImageUpdate(id=card.images[0].id, role="reference_image"),
            ItemImageUpdate(id=image_id, role="result_image"),
        ]))
        raise RuntimeError("late failure")

    with monkeypatch.context() as patch:
        patch.setattr(repo, "_finalize_acceptance", reclassify_then_fail)
        with pytest.raises(RuntimeError, match="late failure"):
            repo.accept_result(second.id, card.id)
    current = repo.items.get_item(card.id)
    pending = repo.get_job(second.id).metadata["_generation_accept_artifacts"]["result_image_id"]
    assert {im.id: im.role for im in current.images} == {card.images[0].id: "reference_image", pending: "result_image"}
    assert repo.accept_result(second.id, card.id).job.accepted_image_id == pending
    saved = repo.items.get_item(card.id)
    assert [(im.id, im.role, im.file_sha256) for im in saved.images] == [
        (im.id, im.role, im.file_sha256) for im in current.images
    ]


def test_existing_save_resume_does_not_restore_removed_complete_reference(tmp_path, monkeypatch):
    repo = GenerationJobRepository(tmp_path / "library")
    card = repo.items.create_item(ItemCreate(title="Card", prompts=[PromptIn(language="en", text="first")]))
    reference = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="input"))
    stored = repo.stage_result(reference.id, png_bytes("red"), "input.png")
    job = repo.create_job(GenerationJobCreate(
        source_item_id=card.id, provider="manual_upload", prompt_text="output",
        parameters={"input_images": [{"result_path": stored.result_path, "name": "input.png"}]},
    ))
    repo.stage_result(job.id, png_bytes("blue"), "output.png")

    class Crash(BaseException):
        pass

    with monkeypatch.context() as patch:
        patch.setattr(repo, "_finalize_acceptance", lambda *a, **k: (_ for _ in ()).throw(Crash()))
        with pytest.raises(Crash):
            repo.accept_result(job.id)
    result, copied = repo.items.get_item(card.id).images
    assert copied.role == "reference_image"
    repo.items.update_images(card.id, ItemImagesUpdate(images=[ItemImageUpdate(id=result.id)]))
    monkeypatch.setattr("backend.services.generation_jobs.ACCEPT_CLAIM_LEASE_AFTER", timedelta(0))
    monkeypatch.setattr(repo, "_prepare_input_reference_images", lambda *a, **k: pytest.fail("already copied"))
    recovered = repo.accept_result(job.id)
    assert recovered.job.accepted_image_id == result.id
    assert [im.id for im in recovered.item.images] == [result.id]


@pytest.mark.parametrize("new_card", [False, True])
def test_reference_progress_survives_crash_and_user_deletion(tmp_path, monkeypatch, new_card):
    repo = GenerationJobRepository(tmp_path / "library")
    card = repo.items.create_item(ItemCreate(title="Original", prompts=[PromptIn(language="en", text="first")]))
    inputs = []
    for color in ("red", "blue"):
        ref = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text=color))
        stored = repo.stage_result(ref.id, png_bytes(color), color + ".png")
        inputs.append({"result_path": stored.result_path, "name": color + ".png"})
    job = repo.create_job(GenerationJobCreate(
        source_item_id=card.id, provider="manual_upload", prompt_text="both", parameters={"input_images": inputs},
    ))
    repo.stage_result(job.id, png_bytes("green"), "green.png")
    save = repo.accept_result_as_new_item if new_card else repo.accept_result
    append = repo.items._append_image

    class Crash(BaseException):
        pass

    def stop_at_second(conn, item_id, image):
        if len(repo.items._get_item(conn, item_id).images) == 2:
            raise Crash()
        return append(conn, item_id, image)

    with monkeypatch.context() as patch:
        patch.setattr(repo.items, "_append_image", stop_at_second)
        with pytest.raises(Crash):
            save(job.id)
    journal = repo.get_job(job.id).metadata["_generation_accept_artifacts"]
    result, first = repo.items.get_item(journal["item_id"]).images
    assert journal["reference_copies"] == {"0": {"image_id": first.id, "sha256": first.file_sha256}}
    assert not journal["references_complete"]
    repo.items.update_images(result.item_id, ItemImagesUpdate(images=[ItemImageUpdate(id=result.id)]))
    monkeypatch.setattr("backend.services.generation_jobs.ACCEPT_CLAIM_LEASE_AFTER", timedelta(0))
    recovered = save(job.id)
    assert recovered.job.accepted_image_id == result.id
    assert [(tmp_path / "library" / im.original_path).read_bytes() for im in recovered.item.images] == [
        png_bytes("green"), png_bytes("blue"),
    ]


@pytest.mark.parametrize("origin", ["same_item", "legacy_same_item", "same_bytes", "duplicate"])
def test_reused_input_is_not_reintroduced_after_user_removal(tmp_path, monkeypatch, origin):
    c = client(tmp_path)
    target = create_source_item(c)["id"]
    repo = GenerationJobRepository(tmp_path / "library")

    def staged(color):
        ref = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text=color))
        stored = repo.stage_result(ref.id, png_bytes(color), color + ".png")
        return {"result_path": stored.result_path, "name": color + ".png"}

    first = staged("red")
    if origin != "duplicate":
        reused = c.post(
            f"/api/items/{target}/images",
            files={"file": ("existing.png", png_bytes("red"), "image/png")},
            data={"role": "reference_image"},
        ).json()
        if origin == "legacy_same_item":
            with connect(tmp_path / "library") as conn:
                conn.execute("UPDATE images SET file_sha256=NULL WHERE id=?", (reused["id"],))
                conn.commit()
        if origin in {"same_item", "legacy_same_item"}:
            first = {"source": "library", "image_id": reused["id"], "name": "existing.png"}
    inputs = [first, staged("red" if origin == "duplicate" else "blue")]
    job = repo.create_job(GenerationJobCreate(
        source_item_id=target, provider="manual_upload", prompt_text="two inputs", parameters={"input_images": inputs},
    ))
    repo.stage_result(job.id, png_bytes("green"), "green.png")

    def remove_reference():
        result, = [im for im in repo.items.get_item(target).images if im.role == "result_image"]
        repo.items.update_images(target, ItemImagesUpdate(images=[ItemImageUpdate(id=result.id)]))
        return result

    if origin == "duplicate":
        # Remove the first copy between inputs without interrupting the claim.
        store = repo._store_input_reference_images

        def remove_between_inputs(prepared, *args, **kwargs):
            def inputs_in_order():
                yield prepared[0]
                remove_reference()
                yield from prepared[1:]
            return store(inputs_in_order(), *args, **kwargs)

        monkeypatch.setattr(repo, "_store_input_reference_images", remove_between_inputs)
        assert [im.role for im in repo.accept_result(job.id).item.images] == ["result_image"]
        return

    class Crash(BaseException):
        pass

    append = repo.items._append_image

    def interrupt_next_copy(conn, item_id, image):
        if image.role == "reference_image":
            raise Crash()
        return append(conn, item_id, image)

    with monkeypatch.context() as patch:
        patch.setattr(repo.items, "_append_image", interrupt_next_copy)
        with pytest.raises(Crash):
            repo.accept_result(job.id)
    if origin == "legacy_same_item":
        assert repo.items.get_image(reused["id"]).file_sha256 is None
    result = remove_reference()
    monkeypatch.setattr("backend.services.generation_jobs.ACCEPT_CLAIM_LEASE_AFTER", timedelta(0))
    recovered = repo.accept_result(job.id)
    assert recovered.job.accepted_image_id == result.id
    assert [(tmp_path / "library" / im.original_path).read_bytes() for im in recovered.item.images] == [
        png_bytes("green"), png_bytes("blue"),
    ]


@pytest.mark.parametrize("after", ["discard", "discard_retry", "retry_save"])
def test_late_worker_cannot_undo_a_user_edit_or_lose_its_receipt(tmp_path, monkeypatch, after):
    library = tmp_path / "library"
    c = client(tmp_path)
    target = create_source_item(c)["id"]
    other = create_source_item(c)["id"]
    original = c.post(
        f"/api/items/{target}/images",
        files={"file": ("original.png", png_bytes("black"), "image/png")},
        data={"role": "result_image"},
    ).json()
    external = c.post(
        f"/api/items/{other}/images",
        files={"file": ("external.png", png_bytes("purple"), "image/png")},
        data={"role": "reference_image"},
    ).json()
    repo = GenerationJobRepository(library)
    job = repo.create_job(GenerationJobCreate(
        source_item_id=target, provider="manual_upload", prompt_text="copy the reference",
        parameters={"input_images": [{"source": "library", "image_id": external["id"], "name": "other"}]},
    ))
    repo.stage_result(job.id, png_bytes("green"), "green.png")
    finalize = repo._finalize_acceptance
    ready, resume = Event(), Event()

    def pause(*args, **kwargs):
        ready.set()
        assert resume.wait(10)
        return finalize(*args, **kwargs)

    monkeypatch.setattr(repo, "_finalize_acceptance", pause)
    with ThreadPoolExecutor(max_workers=1) as pool:
        pending = pool.submit(repo.accept_result, job.id)
        try:
            assert ready.wait(10)
            _, result, copied = repo.items.get_item(target).images
            keep = [ItemImageUpdate(id=copied.id, role="reference_image")]
            if after != "retry_save":
                keep.insert(0, ItemImageUpdate(id=result.id, role="reference_image"))
            keep.insert(0, ItemImageUpdate(id=original["id"]))
            repo.items.update_images(target, ItemImagesUpdate(images=keep))
            snapshot = repo.items.get_item(target)
            if after != "retry_save":
                monkeypatch.setattr("backend.services.generation_jobs.ACCEPT_CLAIM_LEASE_AFTER", timedelta(0))
                if after == "discard_retry":
                    repo.discard_and_retry_job(job.id)
                else:
                    repo.discard_job(job.id)
        finally:
            resume.set()
        with pytest.raises(GenerationJobConflict):
            pending.result()
    if after == "retry_save":
        response = c.post(f"/api/generation-jobs/{job.id}/accept")
        assert response.status_code == 409
        assert response.headers["X-Library-Conflict"] == "generation-save-target-lost"
        repo.discard_job(job.id)
    assert repo.get_job(job.id).status == "discarded"
    assert repo.items.get_item(target) == snapshot
    assert (library / copied.original_path).read_bytes() == png_bytes("purple")


@pytest.mark.parametrize("extra", [
    {}, {"request_hash": {"not": "a hash"}}, {"result_image_id": []},
    {"result_image_id": ""}, {"request_hash": "wrong"}, {"image_ids": ["unexpected"]},
])
def test_discard_only_recognizes_known_deleted_partial_card(tmp_path, extra):
    repo = GenerationJobRepository(tmp_path / "library")
    job = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="partial card"))
    repo.stage_result(job.id, png_bytes("gold"), "result.png")
    card = repo.items.create_item(ItemCreate(title="draft", prompts=[PromptIn(language="en", text="test")]))
    meta = repo.get_job(job.id).metadata
    meta["_generation_accept_artifacts"] = {
        "mode": "new_item", "item_id": card.id, "image_ids": [], "references_complete": False, **extra,
    }
    with connect(tmp_path / "library") as conn:
        conn.execute("UPDATE generation_jobs SET metadata=? WHERE id=?", (json.dumps(meta), job.id))
    with pytest.raises(GenerationJobConflict):
        repo.discard_job(job.id)
    repo.items.delete_item(card.id)
    if extra:
        with pytest.raises(GenerationJobConflict):
            repo.discard_job(job.id)
    else:
        assert repo.discard_job(job.id).status == "discarded"


@pytest.mark.parametrize("change", ["deleted", "removed", "reference"])
@pytest.mark.parametrize("retry", [False, True])
@pytest.mark.parametrize("released", [False, True])
def test_discard_lost_interrupted_save_preserves_library(tmp_path, monkeypatch, change, retry, released):
    library = tmp_path / "library"
    c = client(tmp_path)
    repo = GenerationJobRepository(library)
    # A different result with identical bytes must never be borrowed or removed.
    first = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="keep"))
    repo.stage_result(first.id, png_bytes(), "first.png")
    target = repo.accept_result_as_new_item(first.id).item
    original = target.images[0]
    job = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="second"))
    repo.stage_result(job.id, png_bytes(), "second.png")

    class Crash(BaseException):
        pass

    def crash(*args, **kwargs):
        raise Crash()

    with monkeypatch.context() as patch:
        patch.setattr(repo, "_finalize_acceptance", crash)
        with pytest.raises(Crash):
            if change == "deleted":
                repo.accept_result_as_new_item(job.id)
            else:
                repo.accept_result(job.id, target.id)
    saved = repo.get_job(job.id)
    meta = saved.metadata
    journal = meta["_generation_accept_artifacts"]
    if change == "deleted":
        repo.items.delete_item(journal["item_id"])
    else:
        keep = [ItemImageUpdate(id=original.id)]
        if change == "reference":
            keep.append(ItemImageUpdate(id=journal["result_image_id"], role="reference_image"))
        repo.items.update_images(target.id, ItemImagesUpdate(images=keep))
    endpoint = f"/api/generation-jobs/{job.id}"
    action = endpoint + ("/discard-and-retry" if retry else "/discard")
    assert c.post(action).status_code == 409  # A writer still owns the result.
    if released:
        repo._release_acceptance(job.id, meta["_generation_accept_claim"]["token"])
    else:
        meta["_generation_accept_claim_at"] = (datetime.now(timezone.utc) - timedelta(minutes=15)).isoformat()
        with connect(library) as conn:
            conn.execute("UPDATE generation_jobs SET metadata=? WHERE id=?", (json.dumps(meta), job.id))

    before = repo.items.get_item(target.id)
    attempt = c.post(endpoint + "/accept-as-new-item", json={})
    assert attempt.status_code == 409
    assert attempt.headers["X-Library-Conflict"] == "generation-save-target-lost"
    assert (library / saved.result_path).read_bytes() == png_bytes()
    response = c.post(action)
    assert response.status_code == 200, response.text
    result = repo.get_job(job.id)
    assert result.status == "discarded"
    assert all(not key.startswith("_generation_accept_") for key in result.metadata)
    assert repo.items.get_item(target.id) == before
    assert repo.items.list_items().total == 1
    assert all((library / image.original_path).read_bytes() == png_bytes() for image in before.images)
    with connect(library) as conn:
        assert conn.execute("SELECT count(*) FROM generation_jobs WHERE status='queued'").fetchone()[0] == int(retry)
    assert c.post(action).status_code == 409


@pytest.mark.parametrize("as_new", [False, True])
def test_stale_acceptance_artifacts_must_resume_before_discard(tmp_path, monkeypatch, as_new):
    library = tmp_path / "library"
    repo = GenerationJobRepository(library)
    source = repo.items.create_item(
        ItemCreate(title="Interrupted save source", prompts=[PromptIn(language="en", text="source", is_original=True)])
    )
    job = repo.create_job(
        GenerationJobCreate(source_item_id=source.id, provider="manual_upload", prompt_text="interrupted save")
    )
    repo.stage_result(job.id, png_bytes("purple"), "generated.png")

    class SimulatedCrash(BaseException):
        pass

    accept = repo.accept_result_as_new_item if as_new else repo.accept_result
    finalize = repo._finalize_acceptance

    def crash_before_finalize(*_args, **_kwargs):
        raise SimulatedCrash()

    monkeypatch.setattr(repo, "_finalize_acceptance", crash_before_finalize)
    with pytest.raises(SimulatedCrash):
        accept(job.id)

    crashed = repo.get_job(job.id)
    assert crashed.metadata.get("_generation_accept_artifacts")
    stale_at = (datetime.now(timezone.utc) - timedelta(minutes=11)).isoformat()
    stale_metadata = dict(crashed.metadata)
    stale_metadata["_generation_accept_claim_at"] = stale_at
    with connect(library) as conn:
        conn.execute(
            "UPDATE generation_jobs SET metadata=?, updated_at=? WHERE id=?",
            (json.dumps(stale_metadata), stale_at, job.id),
        )
        conn.commit()

    with pytest.raises(GenerationJobConflict, match="interrupted save"):
        repo.discard_job(job.id)
    with pytest.raises(GenerationJobConflict, match="interrupted save"):
        repo.discard_and_retry_job(job.id)

    monkeypatch.setattr(repo, "_finalize_acceptance", finalize)
    monkeypatch.setattr("backend.services.generation_jobs.prepare_image",
                        lambda *args: pytest.fail("Recovery must not re-encode a journaled result"))
    accepted = accept(job.id)
    assert accepted.job.status == "accepted"
    assert (accepted.item.id != source.id) is as_new
    assert len(repo.items.get_item(accepted.item.id).images) == 1


def test_stale_new_item_without_artifact_marker_must_resume_before_discard(tmp_path, monkeypatch):
    library = tmp_path / "library"
    repo = GenerationJobRepository(library)
    source = repo.items.create_item(
        ItemCreate(title="Interrupted variant source", prompts=[PromptIn(language="en", text="source", is_original=True)])
    )
    job = repo.create_job(
        GenerationJobCreate(source_item_id=source.id, provider="manual_upload", prompt_text="interrupted variant")
    )
    repo.stage_result(job.id, png_bytes("plum"), "generated.png")

    class SimulatedCrash(BaseException):
        pass

    record_artifacts = repo._record_acceptance_artifacts
    monkeypatch.setattr(
        repo,
        "_record_acceptance_artifacts",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(SimulatedCrash()),
    )
    with pytest.raises(SimulatedCrash):
        repo.accept_result_as_new_item(job.id)

    crashed = repo.get_job(job.id)
    assert repo.items.list_items(limit=10).total == 2
    stale_at = (datetime.now(timezone.utc) - timedelta(minutes=11)).isoformat()
    stale_metadata = dict(crashed.metadata)
    # New versions persist the marker and item together. Simulate the old
    # crash window where only prompt provenance was available.
    assert stale_metadata.pop("_generation_accept_artifacts")["request_hash"]
    stale_metadata["_generation_accept_claim"].pop("atomic")
    stale_metadata["_generation_accept_claim_at"] = stale_at
    with connect(library) as conn:
        conn.execute(
            "UPDATE generation_jobs SET metadata=?, updated_at=? WHERE id=?",
            (json.dumps(stale_metadata), stale_at, job.id),
        )
        conn.commit()

    with pytest.raises(GenerationJobConflict, match="interrupted save"):
        repo.discard_job(job.id)
    with pytest.raises(GenerationJobConflict, match="interrupted save"):
        repo.discard_and_retry_job(job.id)

    monkeypatch.setattr(repo, "_record_acceptance_artifacts", record_artifacts)
    accepted = repo.accept_result_as_new_item(job.id)
    assert accepted.job.status == "accepted"
    assert repo.items.list_items(limit=10).total == 2
    assert accepted.item.id != source.id


def test_stale_existing_item_without_artifact_marker_must_resume_before_discard(tmp_path, monkeypatch):
    library = tmp_path / "library"
    repo = GenerationJobRepository(library)
    source = repo.items.create_item(
        ItemCreate(title="Interrupted attach source", prompts=[PromptIn(language="en", text="source", is_original=True)])
    )
    job = repo.create_job(
        GenerationJobCreate(source_item_id=source.id, provider="manual_upload", prompt_text="interrupted attach")
    )
    repo.stage_result(job.id, png_bytes("orchid"), "generated.png")

    class SimulatedCrash(BaseException):
        pass

    record_artifacts = repo._record_acceptance_artifacts
    monkeypatch.setattr(
        repo,
        "_record_acceptance_artifacts",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(SimulatedCrash()),
    )
    with pytest.raises(SimulatedCrash):
        repo.accept_result(job.id)

    crashed = repo.get_job(job.id)
    assert len(repo.items.get_item(source.id).images) == 1
    stale_at = (datetime.now(timezone.utc) - timedelta(minutes=11)).isoformat()
    stale_metadata = dict(crashed.metadata)
    # Simulate the v0.12.0 gap before the first marker. Current writes are atomic.
    assert stale_metadata.pop("_generation_accept_artifacts")["result_image_id"] == repo.items.get_item(source.id).images[0].id
    stale_metadata["_generation_accept_claim"].pop("atomic")
    stale_metadata["_generation_accept_claim_at"] = stale_at
    with connect(library) as conn:
        conn.execute(
            "UPDATE generation_jobs SET metadata=?, updated_at=? WHERE id=?",
            (json.dumps(stale_metadata), stale_at, job.id),
        )
        conn.commit()

    with pytest.raises(GenerationJobConflict, match="interrupted save"):
        repo.discard_job(job.id)
    with pytest.raises(GenerationJobConflict, match="interrupted save"):
        repo.discard_and_retry_job(job.id)

    monkeypatch.setattr(repo, "_record_acceptance_artifacts", record_artifacts)
    accepted = repo.accept_result(job.id)
    assert accepted.job.status == "accepted"
    assert len(repo.items.get_item(source.id).images) == 1


def test_fresh_accept_claim_blocks_accept_discard_and_retry(tmp_path):
    c = client(tmp_path)
    repo = GenerationJobRepository(tmp_path / "library")
    job = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="fresh claim"))
    repo.stage_result(job.id, png_bytes("pink"), "generated.png")
    _, claim_token = repo._claim_acceptance(job.id, require_source_item=False)

    with pytest.raises(GenerationJobConflict, match="already being accepted"):
        repo._claim_acceptance(job.id, require_source_item=False)
    endpoint = f"/api/generation-jobs/{job.id}/accept-as-new-item"
    payload = {"title": "Keep this draft"}
    busy = c.post(endpoint, json=payload)
    assert busy.status_code == 409
    assert busy.headers["X-Library-Conflict"] == "generation-save-in-progress"
    assert repo.items.list_items(limit=5).total == 0
    with pytest.raises(GenerationJobConflict):
        repo.discard_job(job.id)
    with pytest.raises(GenerationJobConflict):
        repo.discard_and_retry_job(job.id)

    repo._release_acceptance(job.id, claim_token)
    saved = c.post(endpoint, json=payload)
    assert saved.status_code == 200
    assert saved.json()["item"]["title"] == payload["title"]
    assert repo.items.list_items(limit=5).total == 1


def test_stage_result_merges_provider_metadata_without_dropping_retry_provenance(tmp_path):
    repo = GenerationJobRepository(tmp_path / "library")
    original = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="retry metadata"))
    repo.mark_failed(original.id, "temporary failure")
    retry = repo.retry_failed_job(original.id)

    staged = repo.stage_result(retry.id, png_bytes("white"), "generated.png", {
        "provider_request_id": "req_123",
        "_generation_accept_claim": "forged-claim",
        "_generation_accept_artifacts": {"item_id": "forged-item"},
        "reference_image_copies": [{"copied_path": "forged-copy"}],
    })
    reloaded = repo.get_job(retry.id)

    assert staged.metadata["retry_of_generation_job_id"] == original.id
    assert staged.metadata["provider_request_id"] == "req_123"
    assert reloaded.metadata["retry_of_generation_job_id"] == original.id
    assert reloaded.metadata.get("_generation_accept_claim") is None
    assert reloaded.metadata.get("_generation_accept_artifacts") is None
    assert reloaded.metadata.get("reference_image_copies") is None


def test_retry_result_keeps_provider_and_model_when_saved(tmp_path):
    repo = GenerationJobRepository(tmp_path / "library")
    original = repo.create_job(GenerationJobCreate(
        provider="openai_codex_oauth_native",
        model="gpt-image-2",
        prompt_text="retry provenance",
    ))
    repo.mark_failed(original.id, "temporary failure")
    retry = repo.retry_failed_job(original.id)
    repo.stage_result(retry.id, png_bytes("white"), "generated.png")

    accepted = repo.accept_result_as_new_item(retry.id)

    image = accepted.item.images[0]
    assert image.generation_provider == "openai_codex_oauth_native"
    assert image.generation_model == "gpt-image-2"


def test_stage_result_sanitizes_provider_metadata_before_storage_and_api_output(tmp_path):
    c = client(tmp_path)
    job = c.post("/api/generation-jobs", json={"prompt_text": "metadata boundary"}).json()
    response = c.post(
        f"/api/generation-jobs/{job['id']}/result",
        files={"file": ("generated.png", png_bytes("white"), "image/png")},
        data={
            "metadata": json.dumps({
                "provider_request_id": "req_safe",
                "auth_mode": "codex_oauth_native",
                "tokenValue": "token-secret",
                "APIKey": "api-key-secret",
                "nested": {
                    "headers": {"Authorization": "Bearer secret"},
                    "data_url": "data:image/png;base64,private-metadata-image",
                    "safe": "kept",
                },
            }),
        },
    )

    assert response.status_code == 200
    expected = {
        "provider_request_id": "req_safe",
        "auth_mode": "codex_oauth_native",
        "generation_route": "upload",
        "nested": {"safe": "kept"},
    }
    assert response.json()["metadata"] == expected
    assert GenerationJobRepository(tmp_path / "library").get_job(job["id"]).metadata == expected


def test_generation_result_and_failure_updates_do_not_overwrite_terminal_outcomes(tmp_path):
    repo = GenerationJobRepository(tmp_path / "library")
    succeeded = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="success wins"))
    repo.stage_result(succeeded.id, png_bytes("white"), "generated.png")

    with pytest.raises(GenerationJobConflict, match="cannot be marked failed"):
        repo.mark_failed(succeeded.id, "late provider failure")
    assert repo.get_job(succeeded.id).status == "succeeded"

    failed = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="failure wins"))
    repo.mark_failed(failed.id, "provider failed")
    with pytest.raises(GenerationJobConflict, match="cannot be staged"):
        repo.stage_result(failed.id, png_bytes("black"), "late-result.png")
    assert repo.get_job(failed.id).status == "failed"


def test_concurrent_failed_retry_creates_one_replacement_and_preserves_batch_fields(tmp_path):
    repo = GenerationJobRepository(tmp_path / "library")
    generation_set = repo.create_job_set(GenerationJobCreate(provider="openai_codex_oauth_native", prompt_text="batch failed retry"), 3)
    job = generation_set.jobs[1]
    repo.mark_failed(job.id, "failed")

    def retry():
        try:
            return ("ok", repo.retry_failed_job(job.id))
        except GenerationJobConflict as exc:
            return ("conflict", str(exc))

    results = _concurrent_results(retry)

    assert [result[0] for result in results].count("ok") == 1
    assert [result[0] for result in results].count("conflict") == 1
    retry_job = next(result[1] for result in results if result[0] == "ok")
    assert retry_job.generation_group_id == job.generation_group_id
    assert retry_job.generation_group_index == job.generation_group_index
    assert retry_job.generation_group_size == job.generation_group_size
    with connect(tmp_path / "library") as conn:
        assert conn.execute(
            "SELECT COUNT(*) FROM generation_jobs WHERE metadata LIKE ?",
            (f'%"retry_of_generation_job_id": "{job.id}"%',),
        ).fetchone()[0] == 1


def test_discard_retry_in_progress_cannot_be_resumed_by_another_request(tmp_path, monkeypatch):
    library = tmp_path / "library"
    repo = GenerationJobRepository(library)
    job = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="retry once"))
    staged = repo.stage_result(job.id, png_bytes(), "source.png")
    independent = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="another result"))
    repo.stage_result(independent.id, png_bytes("blue"), "other.png")
    started, release = Event(), Event()
    unlink = Path.unlink

    def pause_first_removal(path, *args, **kwargs):
        if path == library / staged.result_path and not started.is_set():
            started.set()
            assert release.wait(10)
        return unlink(path, *args, **kwargs)

    monkeypatch.setattr(Path, "unlink", pause_first_removal)
    with ThreadPoolExecutor(max_workers=1) as pool:
        owner = pool.submit(repo.discard_and_retry_job, job.id)
        try:
            assert started.wait(10)
            other = GenerationJobRepository(library)
            with pytest.raises(GenerationJobConflict):
                other.discard_and_retry_job(job.id)
            with pytest.raises(GenerationJobConflict):
                other.discard_job(job.id)
            assert other.resume_pending_discard_repairs() == []
            assert other.discard_job(independent.id).status == "discarded"
            assert (library / staged.result_path).is_file()
        finally:
            release.set()
        result = owner.result()

    assert result.discarded_job.metadata["retried_by_generation_job_id"] == result.retry_job.id
    assert not (library / staged.result_path).exists()


def test_concurrent_discard_retry_creates_one_replacement_and_preserves_batch_fields(tmp_path):
    repo = GenerationJobRepository(tmp_path / "library")
    generation_set = repo.create_job_set(GenerationJobCreate(provider="openai_codex_oauth_native", prompt_text="batch discard retry"), 3)
    job = generation_set.jobs[1]
    staged = repo.stage_result(job.id, png_bytes("red"), "generated.png")

    def retry():
        try:
            return ("ok", repo.discard_and_retry_job(job.id))
        except GenerationJobConflict as exc:
            return ("conflict", str(exc))

    results = _concurrent_results(retry)

    assert [result[0] for result in results].count("ok") == 1
    assert [result[0] for result in results].count("conflict") == 1
    retry_job = next(result[1].retry_job for result in results if result[0] == "ok")
    assert retry_job.generation_group_id == job.generation_group_id
    assert retry_job.generation_group_index == job.generation_group_index
    assert retry_job.generation_group_size == job.generation_group_size
    assert not (tmp_path / "library" / staged.result_path).exists()


def test_running_generation_job_is_not_stale_before_ten_minutes(tmp_path):
    repo, job_id = _make_running_job(tmp_path, started_minutes_ago=9)

    try:
        repo.mark_stale_running_failed(job_id)
    except GenerationJobConflict as exc:
        assert "not stale yet" in str(exc)
    else:
        raise AssertionError("Expected job to remain running before ten minutes")


def test_stale_running_generation_job_fails_with_retryable_message(tmp_path):
    repo, job_id = _make_running_job(tmp_path, started_minutes_ago=11)
    with connect(tmp_path / "library") as conn:
        conn.execute(
            "UPDATE generation_jobs SET metadata=? WHERE id=?",
            (json.dumps({"note": "access_token=stale-canary", "safe": "kept"}), job_id),
        )
        conn.commit()

    failed = repo.mark_stale_running_failed(job_id)
    retry = repo.retry_failed_job(job_id)

    assert failed.status == "failed"
    assert failed.error == "Generation took too long and may have stalled. Retry to run it again."
    assert failed.metadata["stale_running_marked_failed"] is True
    assert failed.metadata["stale_running_threshold_minutes"] == 10
    assert failed.metadata["note"] == "[redacted credential data]"
    assert failed.metadata["safe"] == "kept"
    assert "stale-canary" not in json.dumps(failed.metadata)
    assert retry.status == "queued"
    assert retry.metadata["retry_of_generation_job_id"] == job_id


def test_discard_sanitizes_legacy_metadata_before_rewriting_job(tmp_path):
    library = tmp_path / "library"
    repo = GenerationJobRepository(library)
    job = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="discard boundary"))
    repo.stage_result(job.id, png_bytes("blue"), "generated.png")
    with connect(library) as conn:
        conn.execute(
            "UPDATE generation_jobs SET metadata=? WHERE id=?",
            (json.dumps({"note": "access_token=discard-canary", "safe": "kept"}), job.id),
        )
        conn.commit()

    discarded = repo.discard_job(job.id)

    assert discarded.metadata["note"] == "[redacted credential data]"
    assert discarded.metadata["safe"] == "kept"
    assert "discard-canary" not in json.dumps(discarded.metadata)


def test_queued_and_running_generation_jobs_can_be_cancelled(tmp_path):
    repo = GenerationJobRepository(tmp_path / "library")
    queued = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="queued"))
    running = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="running"))
    repo.mark_running(running.id)

    assert repo.cancel_job(queued.id).status == "cancelled"
    assert repo.cancel_job(running.id).status == "cancelled"


def test_bulk_cancel_cancels_more_than_default_list_page(tmp_path):
    repo = GenerationJobRepository(tmp_path / "library")
    jobs = [repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text=f"queued {index}")) for index in range(1005)]

    assert repo.cancel_active_jobs() == 1005
    assert all(repo.get_job(job.id).status == "cancelled" for job in jobs)


def test_recover_interrupted_generation_jobs_marks_only_provider_running_failed(tmp_path):
    from backend.services.generation_queue import INTERRUPTED_BY_BACKEND_RESTART_ERROR, recover_interrupted_generation_jobs
    from backend.services.openai_codex_native import PROVIDER_ID

    repo = GenerationJobRepository(tmp_path / "library")
    running_provider = repo.create_job(GenerationJobCreate(provider=PROVIDER_ID, prompt_text="provider running"))
    queued_provider = repo.create_job(GenerationJobCreate(provider=PROVIDER_ID, prompt_text="provider queued"))
    running_manual = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="manual running"))
    repo.mark_running(running_provider.id)
    repo.mark_running(running_manual.id)

    recovered = recover_interrupted_generation_jobs(tmp_path / "library")

    assert [job.id for job in recovered] == [running_provider.id]
    assert repo.get_job(running_provider.id).status == "failed"
    assert repo.get_job(running_provider.id).error == INTERRUPTED_BY_BACKEND_RESTART_ERROR
    assert repo.get_job(queued_provider.id).status == "queued"
    assert repo.get_job(running_manual.id).status == "running"


def test_generation_job_retry_rejects_saved_or_unfinished_jobs(tmp_path):
    c = client(tmp_path)
    source_item = create_source_item(c)
    queued = c.post("/api/generation-jobs", json={"source_item_id": source_item["id"], "prompt_text": "queued"}).json()
    assert c.post(f"/api/generation-jobs/{queued['id']}/discard-and-retry").status_code == 409

    saved = c.post("/api/generation-jobs", json={"source_item_id": source_item["id"], "prompt_text": "saved"}).json()
    c.post(f"/api/generation-jobs/{saved['id']}/result", files={"file": ("generated.png", png_bytes("blue"), "image/png")})
    c.post(f"/api/generation-jobs/{saved['id']}/accept")

    response = c.post(f"/api/generation-jobs/{saved['id']}/discard-and-retry")

    assert response.status_code == 409
    assert "Saved generation jobs cannot be retried" in response.json()["detail"]


def test_generation_job_rejects_accept_without_result(tmp_path):
    c = client(tmp_path)
    source_item = create_source_item(c)
    job = c.post("/api/generation-jobs", json={
        "source_item_id": source_item["id"],
        "prompt_text": "A cinematic moonlit robot",
    }).json()

    response = c.post(f"/api/generation-jobs/{job['id']}/accept")

    assert response.status_code == 409
    assert "succeeded" in response.json()["detail"]


def test_generation_job_tables_are_migrated(tmp_path):
    c = client(tmp_path)
    assert c.get("/api/health").status_code == 200
    with connect(tmp_path / "library") as conn:
        tables = {row["name"] for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        columns = {row["name"] for row in conn.execute("PRAGMA table_info(generation_jobs)")}
    assert "generation_jobs" in tables
    assert "cancelled_at" in columns


def test_generation_job_can_be_cancelled_before_result(tmp_path):
    c = client(tmp_path)
    job = c.post("/api/generation-jobs", json={"prompt_text": "cancel me"}).json()

    cancelled = c.post(f"/api/generation-jobs/{job['id']}/cancel")

    assert cancelled.status_code == 200
    payload = cancelled.json()
    assert payload["status"] == "cancelled"
    assert payload["cancelled_at"]
    assert payload["completed_at"]
    assert c.post(
        f"/api/generation-jobs/{job['id']}/result",
        files={"file": ("generated.png", png_bytes("red"), "image/png")},
    ).status_code == 409
    assert c.post(f"/api/generation-jobs/{job['id']}/cancel").status_code == 409


def test_native_generation_job_create_enqueues_background_runner(tmp_path, monkeypatch):
    c = client(tmp_path)
    calls = []

    def fake_enqueue(library_path, *, provider):
        calls.append((Path(library_path), provider))

    monkeypatch.setattr("backend.routers.generation_jobs.enqueue_generation_jobs", fake_enqueue)

    created = c.post("/api/generation-jobs", json={
        "provider": "openai_codex_oauth_native",
        "prompt_text": "start immediately",
    })

    assert created.status_code == 200
    assert calls == [(tmp_path / "library", "openai_codex_oauth_native")]


def test_app_startup_marks_interrupted_running_jobs_failed_and_drains_queued(tmp_path, monkeypatch):
    library = tmp_path / "library"
    repo = GenerationJobRepository(library)
    running = repo.create_job(GenerationJobCreate(
        provider="openai_codex_oauth_native",
        prompt_text="in-flight before restart",
    ))
    queued = repo.create_job(GenerationJobCreate(
        provider="openai_codex_oauth_native",
        prompt_text="queued before restart",
    ))
    manual_queued = repo.create_job(GenerationJobCreate(
        provider="manual_upload",
        prompt_text="manual upload should remain untouched",
    ))
    repo.mark_running(running.id)
    enqueue_calls = []

    def fake_enqueue(library_path, *, provider):
        enqueue_calls.append((Path(library_path), provider))

    monkeypatch.setattr("backend.main.enqueue_generation_jobs", fake_enqueue)

    with TestClient(create_app(library_path=library)) as c:
        assert c.get("/api/health").status_code == 200

    recovered_running = repo.get_job(running.id)
    recovered_queued = repo.get_job(queued.id)
    untouched_manual = repo.get_job(manual_queued.id)
    assert recovered_running.status == "failed"
    assert recovered_running.completed_at
    assert "interrupted by backend restart" in recovered_running.error
    assert "Retry" in recovered_running.error
    assert recovered_queued.status == "queued"
    assert untouched_manual.status == "queued"
    assert set(enqueue_calls) == {
        (library, "openai_codex_oauth_native"),
        (library, "xai_grok_oauth"),
    }


def test_local_edit_wait_is_opt_in_and_reads_the_persisted_result(tmp_path, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from backend.services import generation_queue

    c = client(tmp_path)
    library = (tmp_path / "library").resolve()
    repo = GenerationJobRepository(library)
    seed = repo.create_job(GenerationJobCreate(provider="manual_upload", prompt_text="source"))
    source = repo.stage_result(seed.id, png_bytes(), "source.png")
    job = repo.create_job(GenerationJobCreate(
        provider="openai_codex_oauth_native", prompt_text="resize",
        parameters={"image_edit": {"mode": "resize", "width": 12, "height": 8},
                    "input_images": [{"source": "generated", "result_path": source.result_path}]},
    ))
    url = f"/api/generation-jobs/{job.id}"
    started, release, watched = Event(), Event(), Event()

    class LocalEdit:
        def run_job(self, path, job_id):
            repo.mark_running(job_id)
            started.set()
            assert release.wait(5)
            repo.stage_result(job_id, png_bytes(size=(12, 8)), "resized.png")

    monkeypatch.setattr(generation_queue, "_provider_for", lambda _: LocalEdit())
    generation_queue.enqueue_generation_jobs(library)
    with ThreadPoolExecutor(max_workers=1) as pool:
        try:
            assert started.wait(5)
            event = generation_queue._local_edits[library, job.id]
            wait = event.wait

            def observed_wait(timeout):
                assert timeout == 1
                watched.set()
                return wait(timeout)

            monkeypatch.setattr(event, "wait", observed_wait)
            generation_queue.wait_for_local_edit(tmp_path / "different", job.id)
            assert c.get(url).json()["status"] == "running"
            assert not watched.is_set()
            result = pool.submit(c.get, url, headers={"Prefer": "wait=1"})
            assert watched.wait(5)
            assert not result.done()
            assert generation_queue._lock.acquire(blocking=False)
            generation_queue._lock.release()
        finally:
            release.set()
        assert result.result().json()["status"] == "succeeded"
    assert (library, job.id) not in generation_queue._local_edits
    assert c.get(url).json()["result_path"] == repo.get_job(job.id).result_path


def test_local_edit_wait_is_bounded_and_cannot_hold_the_queue(tmp_path, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from threading import BoundedSemaphore
    from backend.services import generation_queue

    events = []
    waiter = BoundedSemaphore(1)
    event = Event()
    monkeypatch.setattr(event, "wait", lambda timeout: events.append(timeout))
    monkeypatch.setattr(generation_queue, "_local_edits", {(tmp_path.resolve(), "active"): event})
    monkeypatch.setattr(generation_queue, "_edit_waiters", waiter)
    with ThreadPoolExecutor(max_workers=1) as pool:
        with generation_queue._lock:
            pool.submit(generation_queue.wait_for_local_edit, tmp_path, "active").result(timeout=1)
    with waiter:
        generation_queue.wait_for_local_edit(tmp_path, "active")
    generation_queue.wait_for_local_edit(tmp_path, "other")
    assert not events
    generation_queue.wait_for_local_edit(tmp_path, "active")
    assert events == [1]
    assert waiter.acquire(blocking=False)
    waiter.release()


def test_generation_queue_runs_at_most_five_native_jobs(tmp_path, monkeypatch):
    from backend.services import generation_queue

    deadline = time.time() + 3
    while generation_queue._active and time.time() < deadline:
        time.sleep(0.02)
    assert not generation_queue._active

    library = tmp_path / "library"
    repo = GenerationJobRepository(library)
    job_ids = [repo.create_job(GenerationJobCreate(
        provider="openai_codex_oauth_native",
        prompt_text=f"queued job {index}",
    )).id for index in range(6)]
    submitted = []
    isolated_active: set[str] = set()
    monkeypatch.setattr(generation_queue, "_active", isolated_active)
    monkeypatch.setattr(generation_queue, "_active_providers", {})
    monkeypatch.setattr(
        generation_queue._executor,
        "submit",
        lambda fn, *args: submitted.append((fn, args)),
    )

    generation_queue.enqueue_generation_jobs(library)

    assert len(submitted) == generation_queue.MAX_CONCURRENT_GENERATION_JOBS
    submitted_ids = {args[1] for _fn, args in submitted}
    assert len(submitted_ids) == generation_queue.MAX_CONCURRENT_GENERATION_JOBS
    assert submitted_ids < set(job_ids)
    assert isolated_active == submitted_ids
    assert [repo.get_job(job_id).status for job_id in job_ids] == ["queued"] * 6


def test_generation_queue_clears_drained_backoff_per_provider(tmp_path, monkeypatch):
    from backend.services import generation_queue

    library = tmp_path / "library"
    repo = GenerationJobRepository(library)
    codex_provider = "openai_codex_oauth_native"
    grok_provider = "xai_grok_oauth"
    repo.record_provider_rate_limit(grok_provider, 1)
    with connect(library) as conn:
        conn.execute(
            "UPDATE provider_queue_states SET paused_until=?, wave_active=1 WHERE provider=?",
            ("2000-01-01T00:00:00+00:00", grok_provider),
        )
        conn.commit()

    monkeypatch.setattr(generation_queue, "_active", {"codex-active"})
    monkeypatch.setattr(generation_queue, "_active_providers", {"codex-active": codex_provider})

    generation_queue.enqueue_generation_jobs(library, provider=grok_provider)

    state = repo.get_provider_queue_state(grok_provider)
    assert state.backoff_seconds == 0
    with connect(library) as conn:
        row = conn.execute(
            "SELECT wave_active, incident_count FROM provider_queue_states WHERE provider=?",
            (grok_provider,),
        ).fetchone()
    assert tuple(row) == (0, 0)


@pytest.mark.parametrize("count", (1, 3, 5, 10))
def test_generation_job_set_accepts_supported_counts(tmp_path, count):
    c = client(tmp_path)
    response = c.post("/api/generation-jobs/sets", json={
        "job": {"provider": "test_provider", "prompt_text": "variant"},
        "count": count,
    })
    assert response.status_code == 200
    payload = response.json()
    assert payload["total"] == count
    assert [job["generation_group_index"] for job in payload["jobs"]] == list(range(1, count + 1))
    assert {job["generation_group_size"] for job in payload["jobs"]} == {count}


def test_generation_job_set_rejects_unsupported_count(tmp_path):
    c = client(tmp_path)
    response = c.post("/api/generation-jobs/sets", json={
        "job": {"provider": "manual_upload", "prompt_text": "variant"},
        "count": 2,
    })
    assert response.status_code == 422


def test_generation_job_set_keeps_manual_upload_single(tmp_path):
    c = client(tmp_path)
    response = c.post("/api/generation-jobs/sets", json={
        "job": {"provider": "manual_upload", "prompt_text": "manual result"},
        "count": 3,
    })
    assert response.status_code == 409
    assert response.json()["detail"] == "Manual result upload supports one image at a time"
    assert c.get("/api/generation-jobs").json()["total"] == 0


def test_generation_job_set_create_and_cancel_retry_after_queue_database_lock(tmp_path, monkeypatch):
    import sqlite3
    from backend.services import generation_queue

    scheduled = []
    monkeypatch.setattr(
        generation_queue,
        "enqueue_generation_jobs",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(sqlite3.OperationalError("database is locked")),
    )
    monkeypatch.setattr(
        generation_queue,
        "_schedule_pause_wake",
        lambda library_path, provider, delay: scheduled.append((library_path, provider, delay)),
    )
    c = client(tmp_path)

    created = c.post("/api/generation-jobs/sets", json={
        "job": {"provider": "openai_codex_oauth_native", "prompt_text": "locked set"},
        "count": 3,
    })
    assert created.status_code == 200
    payload = created.json()
    assert payload["total"] == 3
    assert c.get("/api/generation-jobs").json()["total"] == 3

    cancelled = c.post(f"/api/generation-jobs/sets/{payload['generation_group_id']}/cancel-remaining")
    assert cancelled.status_code == 200
    assert cancelled.json()["cancelled"] == 3
    assert scheduled == [
        (tmp_path / "library", "openai_codex_oauth_native", generation_queue.QUEUE_RESUME_RETRY_SECONDS),
        (tmp_path / "library", "openai_codex_oauth_native", generation_queue.QUEUE_RESUME_RETRY_SECONDS),
    ]


def test_generation_job_set_rolls_back_rows_and_reference_clones(tmp_path, monkeypatch):
    library = tmp_path / "library"
    repo = GenerationJobRepository(library)
    calls = 0

    def prepare(job_id, parameters, *, paid=False):
        nonlocal calls
        assert paid is False
        calls += 1
        job_root = library / "generation-references" / job_id
        job_root.mkdir(parents=True, exist_ok=True)
        (job_root / "clone.png").write_bytes(png_bytes())
        if calls == 2:
            raise GenerationJobConflict("clone failed")
        return dict(parameters), []

    monkeypatch.setattr(repo, "_prepare_reference_input_clones", prepare)
    with pytest.raises(GenerationJobConflict, match="clone failed"):
        repo.create_job_set(GenerationJobCreate(provider="test_provider", prompt_text="variant"), 3)
    with connect(library) as conn:
        assert conn.execute("SELECT COUNT(*) FROM generation_jobs").fetchone()[0] == 0
        assert conn.execute("SELECT COUNT(*) FROM generation_sets").fetchone()[0] == 0
    assert not (library / "generation-references").exists() or not list((library / "generation-references").iterdir())


def test_generation_job_set_progress_and_cancel_preserve_terminal_results(tmp_path):
    repo = GenerationJobRepository(tmp_path / "library")
    created = repo.create_job_set(GenerationJobCreate(provider="test_provider", prompt_text="variant"), 3)
    repo.mark_running(created.jobs[0].id)
    repo.mark_failed(created.jobs[0].id, "safe failure")
    repo.stage_result(created.jobs[1].id, png_bytes(), "result.png")
    progress = repo.get_generation_set(created.generation_group_id)
    assert (progress.failed, progress.succeeded, progress.queued, progress.completed, progress.remaining) == (1, 1, 1, 2, 1)
    cancelled = repo.cancel_generation_set(created.generation_group_id)
    assert (cancelled.failed, cancelled.succeeded, cancelled.cancelled, cancelled.completed, cancelled.remaining) == (1, 1, 1, 3, 0)


def test_generation_job_set_retry_counts_only_the_current_slot_attempt(tmp_path):
    repo = GenerationJobRepository(tmp_path / "library")
    created = repo.create_job_set(GenerationJobCreate(provider="test_provider", prompt_text="variant"), 3)
    for job in created.jobs:
        repo.mark_failed(job.id, "safe failure")

    retry = repo.retry_failed_job(created.jobs[1].id)
    progress = repo.get_generation_set(created.generation_group_id)
    summary = next(group for group in repo.list_jobs().generation_sets if group.generation_group_id == created.generation_group_id)

    assert retry.generation_group_index == 2
    assert len(progress.jobs) == 4
    assert (progress.queued, progress.failed, progress.completed, progress.remaining) == (1, 2, 2, 1)
    assert (summary.queued, summary.failed, summary.completed, summary.remaining) == (1, 2, 2, 1)
    assert summary.jobs == []

    cancelled = repo.cancel_generation_set(created.generation_group_id)
    assert (cancelled.queued, cancelled.failed, cancelled.cancelled, cancelled.completed, cancelled.remaining) == (0, 2, 1, 3, 0)


def test_generation_job_set_multi_retry_chain_keeps_total_and_slot_position(tmp_path):
    repo = GenerationJobRepository(tmp_path / "library")
    created = repo.create_job_set(GenerationJobCreate(provider="test_provider", prompt_text="variant"), 3)
    for job in created.jobs:
        repo.mark_failed(job.id, "safe failure")

    first_retry = repo.retry_failed_job(created.jobs[1].id)
    repo.mark_failed(first_retry.id, "safe retry failure")
    second_retry = repo.retry_failed_job(first_retry.id)
    repo.stage_result(second_retry.id, png_bytes(), "result.png")

    progress = repo.get_generation_set(created.generation_group_id)
    summary = next(group for group in repo.list_jobs().generation_sets if group.generation_group_id == created.generation_group_id)
    assert len(progress.jobs) == 5
    assert second_retry.generation_group_index == created.jobs[1].generation_group_index
    assert (progress.succeeded, progress.failed, progress.completed, progress.remaining) == (1, 2, 3, 0)
    assert (summary.succeeded, summary.failed, summary.completed, summary.remaining) == (1, 2, 3, 0)


def test_generation_job_set_discard_retry_replaces_the_discarded_slot(tmp_path):
    repo = GenerationJobRepository(tmp_path / "library")
    created = repo.create_job_set(GenerationJobCreate(provider="test_provider", prompt_text="variant"), 3)
    staged = repo.stage_result(created.jobs[1].id, png_bytes(), "result.png")

    retried = repo.discard_and_retry_job(staged.id)
    progress = repo.get_generation_set(created.generation_group_id)

    assert retried.retry_job.generation_group_index == 2
    assert len(progress.jobs) == 4
    assert (progress.queued, progress.discarded, progress.completed, progress.remaining) == (3, 0, 0, 3)


def test_generation_job_set_keeps_terminal_slot_when_retry_link_is_dangling(tmp_path):
    library = tmp_path / "library"
    repo = GenerationJobRepository(library)
    created = repo.create_job_set(GenerationJobCreate(provider="test_provider", prompt_text="variant"), 3)
    failed = repo.mark_failed(created.jobs[1].id, "safe failure")
    with connect(library) as conn:
        metadata = {**failed.metadata, "retried_by_generation_job_id": "gen_missing"}
        conn.execute("UPDATE generation_jobs SET metadata=? WHERE id=?", (json.dumps(metadata), failed.id))
        conn.commit()

    progress = repo.get_generation_set(created.generation_group_id)
    assert (progress.queued, progress.failed, progress.completed, progress.remaining) == (2, 1, 1, 2)


def test_generation_job_set_does_not_hide_a_malformed_retry_cycle(tmp_path):
    library = tmp_path / "library"
    repo = GenerationJobRepository(library)
    created = repo.create_job_set(GenerationJobCreate(provider="test_provider", prompt_text="variant"), 3)
    original = repo.mark_failed(created.jobs[1].id, "safe failure")
    retry = repo.retry_failed_job(original.id)
    retry = repo.mark_failed(retry.id, "safe retry failure")
    with connect(library) as conn:
        original_metadata = {**repo.get_job(original.id).metadata, "retry_of_generation_job_id": retry.id}
        retry_metadata = {**retry.metadata, "retried_by_generation_job_id": original.id}
        conn.execute("UPDATE generation_jobs SET metadata=? WHERE id=?", (json.dumps(original_metadata), original.id))
        conn.execute("UPDATE generation_jobs SET metadata=? WHERE id=?", (json.dumps(retry_metadata), retry.id))
        conn.commit()

    progress = repo.get_generation_set(created.generation_group_id)
    assert len(progress.jobs) == 4
    assert (progress.queued, progress.failed, progress.completed, progress.remaining) == (2, 2, 2, 1)


def test_provider_rate_limit_backoff_is_durable_and_simultaneous_incidents_do_not_multiply(tmp_path):
    library = tmp_path / "library"
    repo = GenerationJobRepository(library)
    first = repo.record_provider_rate_limit("openai_codex_oauth_native")
    second = repo.record_provider_rate_limit("openai_codex_oauth_native")
    assert first.backoff_seconds == 60
    assert second.backoff_seconds == 60
    extended = repo.record_provider_rate_limit("openai_codex_oauth_native", 300)
    assert extended.retry_after_seconds >= 299
    assert extended.backoff_seconds == 300
    with connect(library) as conn:
        assert conn.execute(
            "SELECT incident_count FROM provider_queue_states WHERE provider=?",
            ("openai_codex_oauth_native",),
        ).fetchone()[0] == 1
    with connect(library) as conn:
        conn.execute(
            "UPDATE provider_queue_states SET paused_until=?, retry_after_seconds=0 WHERE provider=?",
            ("2000-01-01T00:00:00+00:00", "openai_codex_oauth_native"),
        )
        conn.commit()
    restarted = GenerationJobRepository(library)
    assert restarted.get_provider_queue_state("openai_codex_oauth_native").backoff_seconds == 300
    next_incident = restarted.record_provider_rate_limit("openai_codex_oauth_native")
    assert next_incident.backoff_seconds == 120


def test_synchronous_generation_guard_shares_production_cap(tmp_path):
    from backend.services import generation_queue

    held = [generation_queue._provider_slots.acquire(blocking=False) for _ in range(5)]
    assert all(held)
    try:
        with pytest.raises(GenerationJobConflict, match="concurrency limit"):
            generation_queue.run_generation_job_now(tmp_path / "library", "not-launched")
    finally:
        for acquired in held:
            if acquired:
                generation_queue._provider_slots.release()


def test_queue_worker_does_not_record_same_rate_limit_twice(tmp_path, monkeypatch):
    from backend.services import generation_queue
    from backend.services.openai_codex_native import CodexNativeRateLimitError

    library = tmp_path / "library"
    provider = "openai_codex_oauth_native"
    repo = GenerationJobRepository(library)
    job = repo.create_job(GenerationJobCreate(provider=provider, prompt_text="rate limited"))
    continued = []

    def raise_recorded_rate_limit(_self, library_path, job_id):
        worker_repo = GenerationJobRepository(library_path)
        worker_repo.mark_running(job_id)
        worker_repo.mark_failed(job_id, "429 too many requests", retry_after_seconds=0)
        worker_repo.record_provider_rate_limit(provider, 0)
        raise CodexNativeRateLimitError("Generation is temporarily rate limited", retry_after_seconds=0)

    monkeypatch.setattr(generation_queue.OpenAICodexNativeProvider, "run_job", raise_recorded_rate_limit)
    monkeypatch.setattr(
        generation_queue,
        "_continue_generation_queue",
        lambda library_path, queued_provider: continued.append((library_path, queued_provider)),
    )

    generation_queue._run_job_and_continue(library, job.id, provider)

    state = repo.get_provider_queue_state(provider)
    assert state.paused is False
    assert state.retry_after_seconds == 0
    assert state.backoff_seconds == 0
    with connect(library) as conn:
        assert conn.execute(
            "SELECT incident_count FROM provider_queue_states WHERE provider=?",
            (provider,),
        ).fetchone()[0] == 1
    assert continued == [
        (library, "xai_grok_oauth"),
        (library, provider),
    ]


def test_queue_worker_gives_other_provider_first_chance_at_released_slot(tmp_path, monkeypatch):
    from backend.services import generation_queue

    class SuccessfulProvider:
        def run_job(self, _library_path, _job_id):
            return None

    library = tmp_path / "library"
    provider = "openai_codex_oauth_native"
    other_provider = "xai_grok_oauth"
    GenerationJobRepository(library).create_job(GenerationJobCreate(
        provider=provider,
        prompt_text="new work competing for the released slot",
    ))
    other_job = GenerationJobRepository(library).create_job(GenerationJobCreate(
        provider=other_provider,
        prompt_text="waiting for a shared slot",
    ))
    active_jobs = {"finishing-job", "active-2", "active-3", "active-4", "active-5"}
    active_providers = {job_id: provider for job_id in active_jobs}
    submitted = []
    helper_started = Event()
    competing_enqueue_acquired_lock = Event()
    monkeypatch.setattr(generation_queue, "_active", active_jobs)
    monkeypatch.setattr(generation_queue, "_active_providers", active_providers)
    monkeypatch.setattr(generation_queue, "_provider_for", lambda _provider: SuccessfulProvider())
    monkeypatch.setattr(
        generation_queue._executor,
        "submit",
        lambda fn, *args: submitted.append((fn, args)),
    )

    continue_automated_queues = generation_queue._continue_automated_generation_queues

    def continue_after_competing_enqueue_attempt(library_path, *, completed_provider):
        helper_started.set()
        competing_enqueue_acquired_lock.wait(0.25)
        continue_automated_queues(library_path, completed_provider=completed_provider)

    def enqueue_competing_job():
        assert helper_started.wait(1)
        with generation_queue._lock:
            competing_enqueue_acquired_lock.set()
            generation_queue.enqueue_generation_jobs(library, provider=provider)

    monkeypatch.setattr(
        generation_queue,
        "_continue_automated_generation_queues",
        continue_after_competing_enqueue_attempt,
    )
    with ThreadPoolExecutor(max_workers=1) as executor:
        competing_enqueue = executor.submit(enqueue_competing_job)
        generation_queue._run_job_and_continue(library, "finishing-job", provider)
        competing_enqueue.result(timeout=2)

    assert submitted == [(
        generation_queue._run_job_and_continue,
        (library, other_job.id, other_provider),
    )]
    assert "finishing-job" not in active_jobs
    assert other_job.id in active_jobs


def test_synchronous_rate_limit_is_not_recorded_twice_and_schedules_resume(tmp_path, monkeypatch):
    from backend.routers import generation_jobs as generation_jobs_router
    from backend.services.openai_codex_native import CodexNativeRateLimitError

    c = client(tmp_path)
    repo = GenerationJobRepository(tmp_path / "library")
    job = repo.create_job(GenerationJobCreate(
        provider="openai_codex_oauth_native",
        prompt_text="rate limited",
    )).model_dump()
    enqueued = []

    def raise_rate_limit(library_path, _job_id):
        GenerationJobRepository(library_path).record_provider_rate_limit("openai_codex_oauth_native", 0)
        raise CodexNativeRateLimitError("Generation is temporarily rate limited", retry_after_seconds=0)

    monkeypatch.setattr(generation_jobs_router, "run_generation_job_now", raise_rate_limit)
    monkeypatch.setattr(
        generation_jobs_router,
        "_continue_generation_queue",
        lambda library_path, provider: enqueued.append((library_path, provider)),
    )
    response = c.post(f"/api/generation-jobs/{job['id']}/run")
    assert response.status_code == 409
    assert enqueued == [(tmp_path / "library", "openai_codex_oauth_native")]
    state = GenerationJobRepository(tmp_path / "library").get_provider_queue_state("openai_codex_oauth_native")
    assert state.paused is False
    assert state.retry_after_seconds == 0
    assert state.backoff_seconds == 0
    with connect(tmp_path / "library") as conn:
        assert conn.execute(
            "SELECT incident_count FROM provider_queue_states WHERE provider=?",
            ("openai_codex_oauth_native",),
        ).fetchone()[0] == 1


def test_synchronous_success_continues_queued_provider_jobs(tmp_path, monkeypatch):
    from backend.routers import generation_jobs as generation_jobs_router

    c = client(tmp_path)
    repo = GenerationJobRepository(tmp_path / "library")
    job = repo.create_job(GenerationJobCreate(
        provider="openai_codex_oauth_native",
        prompt_text="completed synchronously",
    )).model_dump()
    enqueued = []
    monkeypatch.setattr(generation_jobs_router, "run_generation_job_now", lambda *_args: repo.get_job(job["id"]))
    monkeypatch.setattr(
        generation_jobs_router,
        "_continue_generation_queue",
        lambda library_path, provider: enqueued.append((library_path, provider)),
    )

    response = c.post(f"/api/generation-jobs/{job['id']}/run")
    assert response.status_code == 200
    assert enqueued == [(tmp_path / "library", "openai_codex_oauth_native")]


def test_synchronous_rate_limit_preserves_409_when_queue_database_is_locked(tmp_path, monkeypatch):
    import sqlite3
    from backend.routers import generation_jobs as generation_jobs_router
    from backend.services import generation_queue
    from backend.services.openai_codex_native import CodexNativeRateLimitError

    c = client(tmp_path)
    job = GenerationJobRepository(tmp_path / "library").create_job(GenerationJobCreate(
        provider="openai_codex_oauth_native",
        prompt_text="rate limited with locked queue",
    )).model_dump()

    def raise_rate_limit(_library_path, _job_id):
        raise CodexNativeRateLimitError("Generation is temporarily rate limited", retry_after_seconds=0)

    scheduled = []
    monkeypatch.setattr(generation_jobs_router, "run_generation_job_now", raise_rate_limit)
    monkeypatch.setattr(
        generation_queue,
        "enqueue_generation_jobs",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(sqlite3.OperationalError("database is locked")),
    )
    monkeypatch.setattr(
        generation_queue,
        "_schedule_pause_wake",
        lambda library_path, provider, delay: scheduled.append((library_path, provider, delay)),
    )

    response = c.post(f"/api/generation-jobs/{job['id']}/run")
    assert response.status_code == 409
    assert response.json()["detail"] == "Generation is temporarily rate limited"
    assert scheduled == [(
        tmp_path / "library",
        "openai_codex_oauth_native",
        generation_queue.QUEUE_RESUME_RETRY_SECONDS,
    )]


def test_synchronous_success_preserves_result_when_queue_database_is_locked(tmp_path, monkeypatch):
    import sqlite3
    from backend.routers import generation_jobs as generation_jobs_router
    from backend.services import generation_queue

    c = client(tmp_path)
    repo = GenerationJobRepository(tmp_path / "library")
    job = repo.create_job(GenerationJobCreate(
        provider="openai_codex_oauth_native",
        prompt_text="completed with locked queue",
    )).model_dump()
    scheduled = []
    monkeypatch.setattr(generation_jobs_router, "run_generation_job_now", lambda *_args: repo.get_job(job["id"]))
    monkeypatch.setattr(
        generation_queue,
        "enqueue_generation_jobs",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(sqlite3.OperationalError("database is locked")),
    )
    monkeypatch.setattr(
        generation_queue,
        "_schedule_pause_wake",
        lambda library_path, provider, delay: scheduled.append((library_path, provider, delay)),
    )

    response = c.post(f"/api/generation-jobs/{job['id']}/run")
    assert response.status_code == 200
    assert response.json()["id"] == job["id"]
    assert scheduled == [(
        tmp_path / "library",
        "openai_codex_oauth_native",
        generation_queue.QUEUE_RESUME_RETRY_SECONDS,
    )]


def test_queue_resume_retries_after_transient_database_error(tmp_path, monkeypatch):
    import sqlite3
    from backend.services import generation_queue

    scheduled = []
    def fail_enqueue(*_args, **_kwargs):
        raise sqlite3.OperationalError("temporarily locked")

    monkeypatch.setattr(
        generation_queue,
        "enqueue_generation_jobs",
        fail_enqueue,
    )
    monkeypatch.setattr(
        generation_queue,
        "_schedule_pause_wake",
        lambda library_path, provider, delay: scheduled.append((library_path, provider, delay)),
    )

    generation_queue._continue_generation_queue(tmp_path / "library", "openai_codex_oauth_native")
    assert scheduled == [(
        tmp_path / "library",
        "openai_codex_oauth_native",
        generation_queue.QUEUE_RESUME_RETRY_SECONDS,
    )]


def test_generation_job_list_includes_all_active_sets_and_paused_providers(tmp_path):
    repo = GenerationJobRepository(tmp_path / "library")
    created = [
        repo.create_job_set(GenerationJobCreate(provider="test_provider", prompt_text=f"set {index}"), 10)
        for index in range(11)
    ]
    repo.record_provider_rate_limit("openai_codex_oauth_native", 60)

    listed = repo.list_jobs(limit=100)
    assert len(listed.jobs) == 100
    assert listed.status_counts.queued == 110
    assert {item.generation_group_id for item in listed.generation_sets} == {
        item.generation_group_id for item in created
    }
    assert all(item.jobs == [] for item in listed.generation_sets)
    assert [state.provider for state in listed.provider_queue_states] == ["openai_codex_oauth_native"]


def test_queue_pages_decode_only_visible_jobs_and_keep_active_summaries(tmp_path, monkeypatch):
    repo = GenerationJobRepository(tmp_path / "library")
    groups = [
        repo.create_job_set(GenerationJobCreate(provider="test_provider", prompt_text=f"set {n}"), 3)
        for n in range(3)
    ]
    with connect(repo.library_path) as conn:
        conn.execute("UPDATE generation_jobs SET created_at='same time'")
        conn.execute("UPDATE generation_sets SET created_at='same time'")
        conn.execute("UPDATE generation_jobs SET status='failed' WHERE generation_group_id=?",
                     (groups[1].generation_group_id,))
        ordered_ids = [row[0] for row in conn.execute("SELECT id FROM generation_jobs ORDER BY rowid")]

    decoded = []
    original = repo._record_from_row

    def record(row):
        decoded.append(row["id"])
        return original(row)

    monkeypatch.setattr(repo, "_record_from_row", record)
    page = repo.list_jobs(limit=2, offset=3)
    assert page.total == 9 and page.status_counts.queued == 6
    assert [job.id for job in page.jobs] == ordered_ids[3:5]
    assert [group.generation_group_id for group in page.generation_sets] == [
        group.generation_group_id for group in groups
    ]
    assert [(group.queued, group.failed) for group in page.generation_sets] == [(3, 0), (0, 3), (3, 0)]
    assert decoded == ordered_ids[3:5]
    empty = repo.list_jobs(limit=2, offset=20)
    assert not empty.jobs and empty.total == 9
    assert [group.generation_group_id for group in empty.generation_sets] == [
        groups[0].generation_group_id, groups[2].generation_group_id
    ]
    assert decoded == ordered_ids[3:5]


def test_generation_job_api_preserves_exact_global_status_counts(tmp_path):
    c = client(tmp_path)
    created = c.post("/api/generation-jobs", json={
        "provider": "manual_upload",
        "prompt_text": "queued result",
    })
    assert created.status_code == 200

    listed = c.get("/api/generation-jobs?limit=1")
    assert listed.status_code == 200
    assert listed.json()["status_counts"] == {
        "queued": 1,
        "running": 0,
        "succeeded": 0,
        "failed": 0,
        "accepted": 0,
        "discarded": 0,
        "cancelled": 0,
    }


def test_generation_job_source_filter_excludes_unrelated_active_generation_sets(tmp_path):
    c = client(tmp_path)
    source_item = create_source_item(c)
    other_source_item = create_source_item(c)
    repo = GenerationJobRepository(tmp_path / "library")
    source_set = repo.create_job_set(GenerationJobCreate(
        source_item_id=source_item["id"],
        provider="test_provider",
        prompt_text="source set",
    ), 3)
    repo.create_job_set(GenerationJobCreate(
        source_item_id=other_source_item["id"],
        provider="test_provider",
        prompt_text="other source set",
    ), 3)

    response = c.get(
        "/api/generation-jobs",
        params={"source_item_id": source_item["id"]},
    )

    assert response.status_code == 200
    assert {
        item["generation_group_id"] for item in response.json()["generation_sets"]
    } == {source_set.generation_group_id}


def test_generation_job_api_filters_by_source_item_with_status_and_pagination(tmp_path):
    c = client(tmp_path)
    source_item = create_source_item(c)
    other_source_item = create_source_item(c)
    repo = GenerationJobRepository(tmp_path / "library")

    older_failed = repo.create_job(GenerationJobCreate(
        source_item_id=source_item["id"],
        provider="manual_upload",
        prompt_text="older failed",
    ))
    newer_failed = repo.create_job(GenerationJobCreate(
        source_item_id=source_item["id"],
        provider="manual_upload",
        prompt_text="newer failed",
    ))
    queued = repo.create_job(GenerationJobCreate(
        source_item_id=source_item["id"],
        provider="manual_upload",
        prompt_text="queued",
    ))
    other_failed = repo.create_job(GenerationJobCreate(
        source_item_id=other_source_item["id"],
        provider="manual_upload",
        prompt_text="other failed",
    ))
    for job in (older_failed, newer_failed, other_failed):
        repo.mark_failed(job.id, "test failure")
    with connect(tmp_path / "library") as conn:
        conn.execute(
            "UPDATE generation_jobs SET created_at=? WHERE id=?",
            ("2026-01-01T00:00:00+00:00", older_failed.id),
        )
        conn.execute(
            "UPDATE generation_jobs SET created_at=? WHERE id=?",
            ("2026-01-02T00:00:00+00:00", newer_failed.id),
        )
        conn.commit()

    source_only = c.get(
        "/api/generation-jobs",
        params={"source_item_id": source_item["id"]},
    )
    assert source_only.status_code == 200
    assert source_only.json()["total"] == 3
    assert {job["id"] for job in source_only.json()["jobs"]} == {
        older_failed.id,
        newer_failed.id,
        queued.id,
    }

    filtered_page = c.get(
        "/api/generation-jobs",
        params={
            "source_item_id": source_item["id"],
            "status": "failed",
            "limit": 1,
            "offset": 1,
        },
    )
    assert filtered_page.status_code == 200
    payload = filtered_page.json()
    assert payload["total"] == 2
    assert [job["id"] for job in payload["jobs"]] == [older_failed.id]
    assert payload["status_counts"] == {
        "queued": 1,
        "running": 0,
        "succeeded": 0,
        "failed": 3,
        "accepted": 0,
        "discarded": 0,
        "cancelled": 0,
    }


def test_queue_view_filters_before_paging_and_keeps_mixed_batches(tmp_path):
    repo = GenerationJobRepository(tmp_path / "library")
    job = GenerationJobCreate(provider="test_provider", prompt_text="variant")
    single = repo.create_job(job)
    repo.mark_failed(single.id, "retry me")
    retry = repo.retry_failed_job(single.id)
    repo.stage_result(retry.id, png_bytes(), "result.png")
    group = repo.create_job_set(job, 3)
    repo.mark_failed(group.jobs[1].id, "retry me")
    replacement = repo.retry_failed_job(group.jobs[1].id)
    repo.stage_result(replacement.id, png_bytes(), "result.png")
    cancelled = repo.cancel_generation_set(group.generation_group_id)
    assert cancelled.cancelled_now == 2
    assert repo.cancel_generation_set(group.generation_group_id).cancelled_now == 0
    for _ in range(11):
        done = repo.create_job_set(job, 10)
        repo.cancel_generation_set(done.generation_group_id)
    assert repo.list_jobs().status_counts.failed == 2
    latest = repo.list_jobs(queue_view="all")
    assert latest.status_counts.failed == 0
    assert latest.total == 114
    assert latest.status_counts.succeeded == 2
    assert all(row.status == "cancelled" for row in latest.jobs)
    pages = [repo.list_jobs(queue_view="pending", limit=2, offset=offset) for offset in [0, 2]]
    assert [page.total for page in pages] == [4, 4]
    assert {j.id for page in pages for j in page.jobs} == {
        retry.id, group.jobs[0].id, replacement.id, group.jobs[2].id,
    }
    assert len(repo.get_generation_set(group.generation_group_id).jobs) == 4
    assert repo.list_jobs().total == 116


def test_queue_view_keeps_unfinished_discard_repair(tmp_path, monkeypatch):
    repo = GenerationJobRepository(tmp_path / "library")
    job = repo.create_job(GenerationJobCreate(provider="test_provider", prompt_text="cleanup"))
    repo.stage_result(job.id, png_bytes(), "result.png")
    with monkeypatch.context() as mp:
        def locked(*_):
            raise PermissionError("busy")
        mp.setattr(repo, "_remove_discarded_result_file", locked)
        with pytest.raises(PermissionError):
            repo.discard_job(job.id)
    # A later page can be the only place with an unfinished cleanup.
    payload = GenerationJobCreate(provider="test_provider", prompt_text="newer")
    for _ in range(11):
        repo.cancel_generation_set(repo.create_job_set(payload, 10).generation_group_id)
    first = repo.list_jobs(queue_view="all")
    assert first.pending_cleanup_count == 1 and len(first.jobs) == 100
    assert all(candidate.id != job.id for candidate in first.jobs)
    pending = repo.list_jobs(queue_view="pending")
    assert pending.total == 1 and pending.jobs[0].metadata["discard_repair_pending"]
    repairs = repo.list_jobs(queue_view="repairs")
    assert [row.id for row in repairs.jobs] == [job.id]
    assert repairs.pending_cleanup_count == 1
    api = client(tmp_path)
    assert api.get("/api/generation-jobs?queue_view=all").json()["pending_cleanup_count"] == 1
    assert [row["id"] for row in api.get("/api/generation-jobs?queue_view=repairs").json()["jobs"]] == [job.id]
    repo.discard_job(job.id)
    assert repo.list_jobs(queue_view="pending").total == 0
    assert repo.list_jobs(queue_view="repairs").total == 0
    assert repo.list_jobs(queue_view="all").pending_cleanup_count == 0
    assert repo.list_jobs().total == 111


@pytest.mark.parametrize("count", [None, 3])
@pytest.mark.parametrize("retry", [True, False])
def test_draft_reference_survives_another_tab_discard(tmp_path, count, retry):
    root = tmp_path / "library"
    repo = GenerationJobRepository(root)
    job = repo.create_job(GenerationJobCreate(provider="test_provider", prompt_text="source"))
    original = png_bytes()
    result = repo.stage_result(job.id, original, "result.png")
    draft = {"source": "generated_result", "draft_result_path": result.result_path,
             "data_url": "data:image/png;base64," + base64.b64encode(original).decode()}
    if retry:
        repo.discard_and_retry_job(job.id)
    else:
        repo.discard_job(job.id)
    assert not (root / result.result_path).exists()
    payload = GenerationJobCreate(provider="test_provider", prompt_text="draft", parameters={"input_images": [draft]})
    created, inserted = repo.create_once(payload, "draft", count)
    assert inserted
    for row in (created.jobs if count else [created]):
        spec = row.parameters["input_images"][0]
        assert (root / spec["result_path"]).read_bytes() == original
        assert row.id in spec["result_path"]
        assert "data_url" not in spec and "draft_result_path" not in spec
        assert spec["source_generation_job_id"] == job.id
        assert spec["source_result_path"] == result.result_path
        assert row.metadata["reference_image_copies"][0]["sha256"] == result.result_sha256
    assert repo.create_once(payload, "draft", count)[1] is False
    payload.parameters["input_images"].append({
        **draft, "data_url": "data:image/png;base64," + base64.b64encode(png_bytes("blue")).decode(),
    })
    with pytest.raises(GenerationJobConflict) as conflict:
        repo.create_once(payload, "changed", count)
    assert conflict.value.conflict_code == "generation-reference-2"
    assert repo.list_jobs().total == 1 + int(retry) + (count or 1)


def test_missing_reference_reports_one_based_position(tmp_path):
    payload = {"provider": "test_provider", "prompt_text": "two", "parameters": {"input_images": [
        {"source": "uploaded", "data_url": "data:image/png;base64," + base64.b64encode(png_bytes()).decode()},
        {"source": "generated_result", "result_path": "generation-results/no-longer-there/result.png"},
    ]}}
    api = client(tmp_path)
    for route, request in [("", payload), ("/sets", {"job": payload, "count": 3})]:
        response = api.post("/api/generation-jobs" + route, json=request)
        assert response.status_code == 409
        assert response.headers["X-Library-Conflict"] == "generation-reference-2"
    assert api.get("/api/generation-jobs?queue_view=pending").json()["total"] == 0

@pytest.mark.parametrize("regenerate", [False, True])
def test_discard_cleanup_wakes_only_the_existing_queued_replacement(tmp_path, monkeypatch, regenerate):
    api = client(tmp_path)
    repo = GenerationJobRepository(tmp_path / "library")
    job = repo.create_job(GenerationJobCreate(provider="openai_codex_oauth_native", prompt_text="repair"))
    ready = repo.stage_result(job.id, png_bytes(), "ready.png")
    attempted = []
    wakes = []
    remove = GenerationJobRepository._remove_discarded_result_file

    def fail_once(self, path):
        attempted.append(path)
        if len(attempted) == 1:
            raise GenerationJobConflict("Image file is busy")
        remove(self, path)

    monkeypatch.setattr(GenerationJobRepository, "_remove_discarded_result_file", fail_once)
    monkeypatch.setattr("backend.routers.generation_jobs._continue_generation_queue",
                        lambda library, provider: wakes.append(provider))
    monkeypatch.setattr("backend.routers.generation_jobs.enqueue_generation_jobs",
                        lambda library, *, provider: wakes.append(provider))
    url = f"/api/generation-jobs/{ready.id}/discard"
    assert api.post(url + ("-and-retry" if regenerate else "")).status_code == 409
    assert not wakes
    before = repo.list_jobs().jobs
    assert len(before) == 1 + int(regenerate)
    if regenerate:
        assert repo.get_job(repo.get_job(job.id).metadata["retried_by_generation_job_id"]).status == "queued"
    done = api.post(url)
    assert done.status_code == 200
    assert not done.json()["metadata"].get("discard_repair_pending")
    assert wakes == ([job.provider] if regenerate else [])
    assert {row.id for row in repo.list_jobs().jobs} == {row.id for row in before}
    assert api.post(url).status_code == 409
    assert len(wakes) == int(regenerate)



def test_recorded_reference_rejects_changed_original(tmp_path):
    root = tmp_path / "library"
    repo = GenerationJobRepository(root)
    source = repo.create_job(GenerationJobCreate(provider="test_provider", prompt_text="source"))
    buf = BytesIO()
    Image.new("RGB", (8, 6), "navy").save(buf, format="TIFF")
    result = repo.stage_result(source.id, buf.getvalue(), "output.tiff")
    ref = {"source": "generated_result", "result_path": result.result_path, "source_sha256": result.result_sha256}
    payload = GenerationJobCreate(provider="test_provider", prompt_text="draft", parameters={"input_images": [ref]})
    created, _ = repo.create_once(payload, "recorded", None)
    assert (root / created.parameters["input_images"][0]["result_path"]).read_bytes() == buf.getvalue()
    (root / result.result_path).write_bytes(png_bytes())
    with pytest.raises(GenerationJobConflict, match="changed"):
        repo.create_once(payload, "changed", None)


def test_native_bmp_draft_keeps_original_bytes_after_discard(tmp_path):
    root = tmp_path / "library"
    repo = GenerationJobRepository(root)
    job = repo.create_job(GenerationJobCreate(provider="test_provider", prompt_text="source"))
    buf = BytesIO()
    Image.new("RGB", (8, 6), "olive").save(buf, format="BMP")
    result = repo.stage_result(job.id, buf.getvalue(), "old.bmp")
    draft = {"source": "generated_result", "draft_result_path": result.result_path,
             "data_url": "data:image/bmp;base64," + base64.b64encode(buf.getvalue()).decode()}
    repo.discard_job(job.id)
    payload = GenerationJobCreate(provider="test_provider", prompt_text="draft", parameters={"input_images": [draft]})
    created, _ = repo.create_once(payload, "draft", None)
    assert (root / created.parameters["input_images"][0]["result_path"]).read_bytes() == buf.getvalue()
    with pytest.raises(GenerationJobConflict, match="type"):
        repo._verified_sources(payload, None)


def test_draft_snapshots_preserve_queued_formats_and_per_file_budget(tmp_path, monkeypatch):
    root = tmp_path / "library"
    repo = GenerationJobRepository(root)
    buf = BytesIO()
    Image.new("RGB", (8, 6), "olive").save(buf, format="GIF")
    images = [(png_bytes(), "png"), (png_bytes("red"), "png"), (buf.getvalue(), "gif")]
    references = []
    for data, ext in images:
        job = repo.create_job(GenerationJobCreate(provider="test_provider", prompt_text="source"))
        result = repo.stage_result(job.id, data, f"result.{ext}")
        references.append({"source": "generated_result", "draft_result_path": result.result_path,
                           "data_url": f"data:image/{ext};base64," + base64.b64encode(data).decode()})
    monkeypatch.setattr("backend.services.generation_jobs.MAX_API_UPLOAD_BYTES", max(len(d) for d, _ in images))
    payload = GenerationJobCreate(provider="test_provider", prompt_text="draft", parameters={"input_images": references})
    for index, group in enumerate((references[:2], references[2:], references)):
        payload.parameters["input_images"] = group
        created, _ = repo.create_once(payload, f"queue-{index}", None)
        files = [root / spec["result_path"] for spec in created.parameters["input_images"]]
        assert [file.read_bytes() for file in files] == [
            (root / ref["draft_result_path"]).read_bytes() for ref in group
        ]
        # The direct API keeps its original combined budget and allowed formats.
        with pytest.raises(GenerationJobConflict, match="type|limit"):
            repo._verified_sources(payload, None)



def test_legacy_retry_keeps_its_slot_across_queue_pages_without_rewriting_history(tmp_path):
    repo = GenerationJobRepository(tmp_path / "library")
    payload = GenerationJobCreate(provider="test_provider", prompt_text="a batch with an old retry")
    batch = repo.create_job_set(payload, 3)
    parent = batch.jobs[1]
    repo.mark_failed(parent.id, "retry me")
    first = repo.retry_failed_job(parent.id)
    repo.mark_failed(first.id, "try again")
    latest = repo.retry_failed_job(first.id)
    repo.stage_result(latest.id, png_bytes(), "preview.png")
    repo.cancel_generation_set(batch.generation_group_id)
    # Old hosts wrote the two-way links but not the batch columns on retries.
    with connect(repo.library_path) as conn:
        conn.execute("""UPDATE generation_jobs SET generation_group_id=NULL, generation_group_index=NULL,
                        generation_group_size=NULL WHERE id IN (?,?)""", (first.id, latest.id))
    for _ in range(11):
        repo.cancel_generation_set(repo.create_job_set(payload, 10).generation_group_id)

    raw = repo.list_jobs(offset=110)
    assert raw.total == 115 and raw.status_counts.failed == 2
    current = repo.list_jobs(queue_view="all", offset=110)
    assert current.total == 113 and current.status_counts.failed == 0
    assert next(job for job in current.jobs if job.id == latest.id).generation_group_index == 2
    pending = repo.list_jobs(queue_view="pending")
    assert {j.id for j in pending.jobs} == {batch.jobs[0].id, latest.id, batch.jobs[2].id}
    assert pending.generation_sets[0].failed == 0 and pending.generation_sets[0].succeeded == 1
    detail = repo.get_generation_set(batch.generation_group_id)
    assert detail.failed == 0 and detail.succeeded == 1
    assert [job.generation_group_index for job in detail.jobs if job.id in {first.id, latest.id}] == [2, 2]
    assert repo.get_job(latest.id).generation_group_id is None
    assert repo.get_job(latest.id, project_retry=True).generation_group_index == 2
    raw_latest = next(job for job in raw.jobs if job.id == latest.id)
    assert raw_latest.generation_group_index == 2
    repo.discard_job(latest.id)
    assert repo.list_jobs(queue_view="pending").total == 0


@pytest.mark.parametrize("link", ["verified", "missing", "conflict"])
def test_legacy_retry_cancellation_follows_only_verified_links(tmp_path, link):
    valid = link == "verified"
    repo = GenerationJobRepository(tmp_path / "library")
    batch = repo.create_job_set(GenerationJobCreate(provider="test_provider", prompt_text="batch"), 3)
    parent = batch.jobs[1]
    repo.mark_failed(parent.id, "retry")
    child = repo.retry_failed_job(parent.id)
    with connect(repo.library_path) as conn:
        conn.execute("""UPDATE generation_jobs SET generation_group_id=NULL, generation_group_index=NULL,
                        generation_group_size=NULL WHERE id=?""", (child.id,))
        if link == "missing":
            conn.execute("UPDATE generation_jobs SET metadata='{}' WHERE id=?", (child.id,))
        elif link == "conflict":
            conn.execute("UPDATE generation_jobs SET metadata=? WHERE id=?",
                         (json.dumps({**child.metadata, "retry_generation_group_index": 1}), child.id))
    page = repo.list_jobs(queue_view="pending", limit=1)
    assert page.status_counts.failed == int(not valid)
    child_in_list = next(row for row in repo.list_jobs(queue_view="all").jobs if row.id == child.id)
    assert bool(child_in_list.generation_group_id) == valid
    api = client(tmp_path)
    detail = api.get(f"/api/generation-jobs/{child.id}").json()
    assert bool(detail["generation_group_id"]) == valid
    if link == "conflict":
        assert detail["metadata"]["retry_group_unverified"] is True
        listed = api.get("/api/generation-jobs?queue_view=all").json()["jobs"]
        assert next(row for row in listed if row["id"] == child.id)["metadata"]["retry_group_unverified"] is True
    updated = repo.cancel_generation_set(batch.generation_group_id)
    assert updated.cancelled_now == (3 if valid else 2)
    assert repo.get_job(child.id).status == ("cancelled" if valid else "queued")


@pytest.mark.parametrize("action", ["discard", "discard-and-retry"])
@pytest.mark.parametrize("change", ["digest", "path", "referenced", "wrong-slot", "wrong-batch", "none"])
def test_batch_discard_commits_only_the_confirmed_unused_image(tmp_path, change, action):
    root = tmp_path / "library"
    repo = GenerationJobRepository(root)
    api = client(tmp_path)
    payload = GenerationJobCreate(provider="test_provider", prompt_text="batch")
    group = repo.create_job_set(payload, 3)
    job = repo.stage_result(group.jobs[1].id, png_bytes(), "preview.png")
    selection = {"result_path": job.result_path, "result_sha256": job.result_sha256,
                 "generation_group_id": job.generation_group_id, "generation_group_index": 2}
    if change == "digest":
        selection["result_sha256"] = "0" * 64
    elif change == "path":
        selection["result_path"] = job.result_path + ".old"
    elif change == "wrong-batch":
        selection["generation_group_id"] = "unrelated"
    elif change == "wrong-slot":
        selection["generation_group_index"] = 3
    elif change == "referenced":
        # A reference was attached after review opened, potentially on another page.
        repo.create_job(GenerationJobCreate(provider="test_provider", prompt_text="use this image", parameters={
            "input_images": [{"source": "generated_result", "result_path": job.result_path}],
        }))
    before = repo.list_jobs().total
    response = api.post(f"/api/generation-jobs/{job.id}/{action}", json=selection)
    assert repo.list_jobs().total == before + int(change == "none" and action == "discard-and-retry")
    if change == "none":
        assert response.status_code == 200
        assert repo.get_job(job.id).status == "discarded"
        assert not (root / job.result_path).exists()
    else:
        assert response.status_code == 409
        assert response.headers["X-Library-Conflict"] == "generation-selection-changed"
        assert repo.get_job(job.id).status == "succeeded"
        assert (root / job.result_path).read_bytes() == png_bytes()
