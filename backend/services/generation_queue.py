from __future__ import annotations

import asyncio
import os
import sqlite3
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import BoundedSemaphore, Condition, Event, RLock, Timer

from backend.services.generation_jobs import LOCAL_EDIT_MODES, GenerationJobConflict, GenerationJobRepository, is_subject_cutout
from backend.services.openai_codex_native import (
    PROVIDER_ID as CODEX_PROVIDER_ID,
    OpenAICodexNativeProvider,
)
from backend.services.openai_images_api import ImageAPISessions, run_confirmed_image
from backend.services.xai_grok_oauth import PROVIDER_ID as GROK_PROVIDER_ID, XaiGrokOAuthProvider

AUTOMATED_PROVIDER_IDS = frozenset({CODEX_PROVIDER_ID, GROK_PROVIDER_ID})

MAX_CONCURRENT_GENERATION_JOBS = 5
QUEUE_RESUME_RETRY_SECONDS = 5
INTERRUPTED_BY_BACKEND_RESTART_ERROR = (
    "Generation job was interrupted by backend restart. Retry to run it again."
)

_executor = ThreadPoolExecutor(max_workers=MAX_CONCURRENT_GENERATION_JOBS, thread_name_prefix="generation-job")
_lock = RLock()
_active: set[str] = set()
_active_providers: dict[str, str] = {}
_local_edits: dict[tuple[Path, str], Event] = {}
_edit_waiters = BoundedSemaphore(MAX_CONCURRENT_GENERATION_JOBS)
_subject_jobs: dict[Path, str] = {}
_pause_timers: dict[tuple[str, str], Timer] = {}
_provider_slots = BoundedSemaphore(MAX_CONCURRENT_GENERATION_JOBS)
_idle = Condition(_lock)
_pending: Counter[Path] = Counter()
_stopping: set[Path] = set()


def wait_for_local_edit(library_path: Path | str, job_id: str) -> None:
    """Coalesce a short edit and its first status read when possible."""
    library = Path(library_path).resolve()
    if not _lock.acquire(blocking=False):
        return  # Dispatch may be waiting on SQLite. Read the current status now.
    try:
        done = _local_edits.get((library, job_id))
    finally:
        _lock.release()
    # Wait outside both the queue lock and SQLite. Leave other request
    # threads free even when multiple clients watch the same job.
    if done is not None and _edit_waiters.acquire(blocking=False):
        try:
            done.wait(timeout=1)
        finally:
            _edit_waiters.release()


def _finished(library: Path) -> None:
    # Called under _lock for both background and synchronous provider runs.
    if _pending[library] <= 1:
        _pending.pop(library, None)
        _idle.notify_all()
    else:
        _pending[library] -= 1


def start_generation_queue(library_path: Path | str) -> None:
    """Reopen dispatch only after the app has reacquired its library lock."""
    with _lock:
        _stopping.discard(Path(library_path).resolve())


async def stop_generation_queue(library_path: Path | str) -> None:
    """Quiesce one app's workers before releasing its library for backup/restore."""
    library = Path(library_path).resolve()
    with _lock:
        _stopping.add(library)
        for key in list(_pause_timers):
            if key[0] == str(library):
                _pause_timers.pop(key).cancel()

    def wait_until_idle() -> None:
        with _idle:
            _idle.wait_for(lambda: not _pending[library])

    try:
        await asyncio.to_thread(wait_until_idle)
    finally:
        # Even cancellation of ASGI shutdown must not leave live writers
        # after the enclosing library lease is released.
        wait_until_idle()


def recover_interrupted_generation_jobs(library_path: Path | str, *, provider: str = CODEX_PROVIDER_ID):
    """Fail persisted running jobs left behind by a prior backend process.

    The queue runner is process-local, so running jobs from a previous backend
    process do not have a live provider request or worker in this process.
    Mark them failed instead of silently rerunning paid/non-idempotent generation.
    Persisted queued jobs are still safe to drain because they have not started.
    """
    repo = GenerationJobRepository(Path(library_path))
    repo.resume_pending_discard_repairs()
    return repo.mark_running_provider_jobs_failed(provider, INTERRUPTED_BY_BACKEND_RESTART_ERROR)


def enqueue_generation_jobs(library_path: Path | str, *, provider: str = CODEX_PROVIDER_ID) -> None:
    """Start queued provider jobs up to the local concurrency cap.

    This is intentionally in-process/local-first. Queued jobs persist in SQLite; the
    active set only protects the current app process from launching more than five
    provider calls at once.
    """
    library = Path(library_path).resolve()
    with _lock:
        if library in _stopping:
            return
        repo = GenerationJobRepository(library)
        state = repo.get_provider_queue_state(provider)
        if state.paused:
            _schedule_pause_wake(library, provider, state.retry_after_seconds)
            if provider != CODEX_PROVIDER_ID:
                return
        available = MAX_CONCURRENT_GENERATION_JOBS - len(_active)
        if available <= 0:
            return
        # A submitted worker can still be waiting to mark its SQLite row as
        # running. Do not dispatch that same row again during a second drain.
        queued = [
            job for job in repo.next_queued_provider_jobs(
                provider, limit=available + len(_active), local_only=state.paused,
                subject_available=library not in _subject_jobs,
            )
            if job.id not in _active
        ][:available]
        if not queued:
            if state.paused:
                return
            active_count = sum(active_provider == provider for active_provider in _active_providers.values())
            repo.clear_provider_backoff_if_drained(provider, active_count=active_count)
            return
        if not state.paused:
            repo.mark_provider_wave_started(provider)
        for job in queued:
            _active.add(job.id)
            _active_providers[job.id] = provider
            if is_subject_cutout(job):
                _subject_jobs[library] = job.id
            edit = job.parameters.get("image_edit")
            if isinstance(edit, dict) and edit.get("mode") in LOCAL_EDIT_MODES:
                _local_edits[library, job.id] = Event()
            _pending[library] += 1
            try:
                _executor.submit(_run_job_and_continue, library, job.id, provider)
            except Exception:
                _active.discard(job.id)
                _active_providers.pop(job.id, None)
                _local_edits.pop((library, job.id), None)
                if _subject_jobs.get(library) == job.id:
                    _subject_jobs.pop(library)
                _finished(library)
                raise


def _run_job_and_continue(library_path: Path, job_id: str, provider: str) -> None:
    try:
        _provider_slots.acquire()
        try:
            with _lock:
                if library_path in _stopping:
                    return
            _provider_for(provider).run_job(library_path, job_id)
        finally:
            _provider_slots.release()
    except Exception:
        # Provider/repository code records failed/cancelled state where possible.
        # The queue runner must never die because one job failed.
        pass
    finally:
        with _lock:
            _active.discard(job_id)
            _active_providers.pop(job_id, None)
            done = _local_edits.pop((library_path, job_id), None)
            if done is not None:
                done.set()
            if _subject_jobs.get(library_path) == job_id:
                _subject_jobs.pop(library_path)
            _finished(library_path)
            if library_path not in _stopping:
                _continue_automated_generation_queues(library_path, completed_provider=provider)


def open_image_gate():
    """Acquire a shared stop guard for a managed Windows instance."""
    path = os.environ.get("IMAGE_PROMPT_LIBRARY_API_GATE")
    return open(path, "rb") if path else None


def enqueue_confirmed_images(
    library_path: Path | str, job_ids: list[str], sessions: ImageAPISessions, token: str, limit: int,
) -> None:
    """Schedule only the IDs just inserted. No scan, resume, retry or provider fallback."""
    library = Path(library_path).resolve()
    repo = GenerationJobRepository(library)

    def worker(job_id: str, gate) -> None:
        try:
            with _provider_slots:
                with _lock:
                    stopping = library in _stopping
                if stopping:
                    repo.mark_failed(job_id, "Stopped before sending.", error_kind="api_not_sent")
                    return
                run_confirmed_image(library, job_id, sessions, token, limit)
        except GenerationJobConflict:
            # A cancellation before the worker claimed the job is terminal.
            pass
        finally:
            if gate:
                gate.close()
            with _lock:
                _finished(library)

    # A managed Windows instance is stopped by a separate controller process.
    # Hold a shared handle until the final outcome has reached SQLite. Its
    # exclusive stop handle also prevents a late dispatch during an update.
    with _lock:
        for job_id in job_ids:
            if library in _stopping:
                repo.mark_failed(job_id, "Stopped before sending.", error_kind="api_not_sent")
                continue
            _pending[library] += 1
            gate = None
            try:
                gate = open_image_gate()
                _executor.submit(worker, job_id, gate)
            except (RuntimeError, OSError):
                if gate:
                    gate.close()
                _finished(library)
                repo.mark_failed(job_id, "Stopped before sending.", error_kind="api_not_sent")


def run_generation_job_now(library_path: Path | str, job_id: str):
    """Run a synchronous native job without exceeding the shared provider cap."""
    library = Path(library_path).resolve()
    with _lock:
        if library in _stopping:
            raise GenerationJobConflict("The generation queue is stopping")
        if not _provider_slots.acquire(blocking=False):
            raise GenerationJobConflict("The generation provider is at its concurrency limit; wait for a running job to finish")
        _pending[library] += 1
    reserved = False
    try:
        job = GenerationJobRepository(library).get_job(job_id)
        if is_subject_cutout(job):
            with _lock:
                if library in _subject_jobs:
                    raise GenerationJobConflict("Another subject cutout is running. Leave this job queued.")
                _subject_jobs[library] = job_id
                reserved = True
        return _provider_for(job.provider).run_job(library, job_id)
    finally:
        _provider_slots.release()
        with _lock:
            _finished(library)
            if reserved:
                _subject_jobs.pop(library)
                if library not in _stopping:
                    _continue_generation_queue(library, CODEX_PROVIDER_ID)


def _provider_for(provider: str):
    if provider == CODEX_PROVIDER_ID:
        return OpenAICodexNativeProvider()
    if provider == GROK_PROVIDER_ID:
        return XaiGrokOAuthProvider()
    raise GenerationJobConflict(f"Generation provider {provider} does not support automatic generation")


def _schedule_pause_wake(library_path: Path, provider: str, delay_seconds: int) -> None:
    library = library_path.resolve()
    key = (str(library), provider)
    delay = max(0.01, float(delay_seconds or 0))
    with _lock:
        if library in _stopping:
            return
        timer = _pause_timers.get(key)
        if timer is not None and timer.is_alive():
            return

        def wake() -> None:
            with _lock:
                if _pause_timers.get(key) is not timer:
                    return
                _pause_timers.pop(key)
                _continue_generation_queue(library, provider)

        timer = Timer(delay, wake)
        timer.daemon = True
        _pause_timers[key] = timer
        timer.start()


def _continue_generation_queue(library_path: Path, provider: str) -> None:
    try:
        enqueue_generation_jobs(library_path, provider=provider)
    except (OSError, sqlite3.Error):
        _schedule_pause_wake(library_path, provider, QUEUE_RESUME_RETRY_SECONDS)


def _continue_automated_generation_queues(library_path: Path, *, completed_provider: str) -> None:
    providers = sorted(AUTOMATED_PROVIDER_IDS - {completed_provider})
    if completed_provider in AUTOMATED_PROVIDER_IDS:
        providers.append(completed_provider)
    for provider in providers:
        _continue_generation_queue(library_path, provider)
