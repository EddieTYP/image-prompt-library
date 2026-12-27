import asyncio
from concurrent.futures import ThreadPoolExecutor
import json
from threading import Event

from fastapi.testclient import TestClient
import pytest

from backend.main import create_app
from backend.schemas import GenerationJobCreate
from backend.services import generation_queue, import_sample_bundle
from backend.services.generation_jobs import GenerationJobRepository
from backend.services.library_archives import (
    LibraryArchiveError, LibraryOperationLock, backup_library, restore_library,
)


@pytest.mark.parametrize("operation", ["backup", "restore"])
def test_archive_cannot_split_a_standalone_import(tmp_path, monkeypatch, operation):
    library = tmp_path / "library"
    manifest = tmp_path / "samples.json"
    manifest.write_text(json.dumps({
        "schema_version": 2, "id": "test", "collections": [],
        "items": [
            {"title": title, "prompts": [{"language": "en", "text": "Test"}]}
            for title in ["One", "Two"]
        ],
    }), encoding="utf-8")
    create_app(library)
    prior = backup_library(library, tmp_path / "before.tar.gz")
    prompts = import_sample_bundle._prompts
    checked = []

    def between_items(item):
        if item["title"] == "Two":
            # The first item has committed and its per-image lock is gone.
            with pytest.raises(LibraryArchiveError, match="busy"):
                if operation == "backup":
                    backup_library(library, tmp_path / "partial.tar.gz")
                else:
                    restore_library(prior, library, confirm=True)
            checked.append(operation)
        return prompts(item)

    with monkeypatch.context() as patch:
        patch.setattr(import_sample_bundle, "_prompts", between_items)
        result = import_sample_bundle.import_sample_bundle(manifest, tmp_path, library)
    assert result.item_count == 2
    assert checked == [operation]
    assert not (tmp_path / "partial.tar.gz").exists()
    after = backup_library(library, tmp_path / "complete.tar.gz")
    restore_library(after, library, confirm=True)
    # Sample installs alongside the app remain supported.
    with TestClient(create_app(library)):
        assert import_sample_bundle.import_sample_bundle(manifest, tmp_path, library).item_count == 0


def test_shutdown_holds_library_until_worker_finishes_without_restarting_queue(tmp_path, monkeypatch):
    library = tmp_path / "library"
    app = create_app(library)
    provider = generation_queue.CODEX_PROVIDER_ID
    repo = GenerationJobRepository(library)
    first = repo.create_job(GenerationJobCreate(provider=provider, prompt_text="first"))
    started = Event()
    released = Event()
    exiting = Event()
    calls = []
    timers = []

    class BlockedProvider:
        def run_job(self, path, job_id):
            calls.append(job_id)
            repo.mark_running(job_id)
            started.set()
            released.wait(10)
            repo.mark_failed(job_id, "simulated finish")

    monkeypatch.setattr(generation_queue, "_provider_for", lambda _: BlockedProvider())

    def serve():
        try:
            with TestClient(app):
                assert started.wait(5)
                second = repo.create_job(GenerationJobCreate(provider=provider, prompt_text="waiting"))
                generation_queue._schedule_pause_wake(library, provider, 120)
                timer = generation_queue._pause_timers[(str(library.resolve()), provider)]
                timers.append(timer)
                cancel = timer.cancel

                def stop_timer():
                    cancel()
                    exiting.set()

                timer.cancel = stop_timer
                return second.id
        finally:
            exiting.set()

    with ThreadPoolExecutor(max_workers=1) as server:
        closed = server.submit(serve)
        try:
            assert exiting.wait(8)
            with pytest.raises(LibraryArchiveError, match="busy"):
                with LibraryOperationLock(library):
                    pass
            assert not closed.done()
        finally:
            released.set()
            for timer in timers:
                timer.cancel()
        second_id = closed.result(timeout=8)

    # A wake-up already entering its callback cannot restart a closed queue.
    timers[0].function()
    generation_queue._continue_generation_queue(library, provider)
    with pytest.raises(generation_queue.GenerationJobConflict, match="stopping"):
        generation_queue.run_generation_job_now(library, second_id)
    with LibraryOperationLock(library):
        assert calls == [first.id]
        assert repo.get_job(first.id).status == "failed"
        assert repo.get_job(second_id).status == "queued"
    started.clear()
    with TestClient(app):
        assert started.wait(5)
    assert calls == [first.id, second_id]


def test_cancelled_shutdown_still_waits_for_maintenance(tmp_path, monkeypatch):
    from backend import main

    library = tmp_path / "library"
    app = create_app(library)
    started = Event()
    release = Event()

    def maintain(path):
        started.set()
        release.wait(8)

    monkeypatch.setattr(main, "_maintain_library", maintain)

    async def exercise():
        stopping = asyncio.Event()
        drained = asyncio.Event()
        original_stop = main.stop_generation_queue

        async def stop(path):
            await original_stop(path)
            drained.set()

        monkeypatch.setattr(main, "stop_generation_queue", stop)

        async def serve():
            async with app.router.lifespan_context(app):
                await stopping.wait()

        server = asyncio.create_task(serve())
        try:
            assert await asyncio.to_thread(started.wait, 5)
            stopping.set()
            await asyncio.wait_for(drained.wait(), 5)
            server.cancel()
            done, _ = await asyncio.wait({server}, timeout=0.1)
            assert not done
            with pytest.raises(LibraryArchiveError, match="busy"):
                with LibraryOperationLock(library):
                    pass
        finally:
            release.set()
            with pytest.raises(asyncio.CancelledError):
                await server

    asyncio.run(exercise())
    with LibraryOperationLock(library):
        pass


def test_two_drains_cannot_submit_the_same_queued_job_twice(tmp_path, monkeypatch):
    library = tmp_path / "library"
    repo = GenerationJobRepository(library)
    job = repo.create_job(GenerationJobCreate(provider=generation_queue.CODEX_PROVIDER_ID, prompt_text="first"))
    submitted = []
    monkeypatch.setattr(generation_queue, "_pending", generation_queue._pending.copy())
    monkeypatch.setattr(generation_queue, "_active", set())
    monkeypatch.setattr(generation_queue, "_active_providers", {})
    monkeypatch.setattr(generation_queue._executor, "submit", lambda fn, *args: submitted.append(args[1]))
    generation_queue.enqueue_generation_jobs(library)
    generation_queue.enqueue_generation_jobs(library)
    assert submitted == [job.id]
