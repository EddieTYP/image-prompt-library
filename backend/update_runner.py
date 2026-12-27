"""Installed launcher. The web process must be fully drained before the offline update."""
from __future__ import annotations

import json
import os
import signal
import subprocess
import sys
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WINDOWS = os.name == "nt"
MODULE = "backend.update_runner"
TRIAL = "IMAGE_PROMPT_LIBRARY_UPDATE_TRIAL"
STOP_SIGNALS = (signal.SIGTERM, signal.SIGINT, signal.SIGHUP) if not WINDOWS else ()


def _serve() -> None:
    os.environ.pop("IMAGE_PROMPT_LIBRARY_UPDATE_OWNER", None)
    import uvicorn

    from backend.main import app
    from backend.services.app_upgrade import installed_prefix

    host, port = os.environ["BACKEND_HOST"], int(os.environ["BACKEND_PORT"])
    prefix = installed_prefix(ROOT)
    server = uvicorn.Server(uvicorn.Config(app, host=host, port=port, proxy_headers=False))
    if not WINDOWS:
        # The child runs in its own session to avoid duplicate terminal signals.
        # EOF also releases the port and library if the supervisor is killed.
        def watch_launcher() -> None:
            with os.fdopen(int(sys.argv[3]), "rb") as parent:
                parent.read(1)
            server.should_exit = True

        threading.Thread(target=watch_launcher, daemon=True).start()

    def shutdown(job: str, target: str, digest: str) -> None:
        if WINDOWS:
            # Fail the POST while the server is still usable if worker creation fails.
            subprocess.Popen(
                [sys.executable, "-m", MODULE, "apply", job, target, digest, str(os.getpid())],
                cwd=ROOT, creationflags=subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP,
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
        else:
            # Uvicorn can re-raise TERM after a clean drain. Publish the small
            # handoff first. The supervisor still waits for process exit.
            with os.fdopen(int(sys.argv[2]), "w", encoding="ascii") as pipe:
                json.dump([job, target, digest], pipe)
        server.should_exit = True

    if prefix is not None:
        os.environ["IMAGE_PROMPT_LIBRARY_PATH"] = str(app.state.library_path.absolute())
        app.state.update_shutdown = shutdown
        app.state.update_prefix = prefix
    server.run()
    if not server.started:
        raise SystemExit(1)


class Foreground:
    """Stay in the terminal or launchd job while the child changes version."""
    def __init__(self, root: Path, env: dict[str, str]):
        self.root = root
        self.pipe, output = os.pipe()
        parent, self.lifetime = os.pipe()
        self._interrupted = None
        self._signals = {}
        if not env.get(TRIAL):
            self.listen()
        try:
            self.process = subprocess.Popen(
                [str(root / ".venv/bin/python"), "-m", MODULE, "serve", str(output), str(parent)],
                cwd=root, env=env, pass_fds=(output, parent), start_new_session=True,
            )
            if self._interrupted:
                self.forward(self._interrupted, None)
        except BaseException:
            self.restore_handlers()
            os.close(self.pipe)
            os.close(self.lifetime)
            raise
        finally:
            os.close(output)
            os.close(parent)

    def listen(self) -> None:
        self._signals = {sig: signal.signal(sig, self.forward) for sig in STOP_SIGNALS}

    def forward(self, signum, _frame) -> None:
        self._interrupted = signum
        if hasattr(self, "process") and self.process.poll() is None:
            self.process.send_signal(signum)

    def restore_handlers(self) -> None:
        for sig, handler in self._signals.items():
            signal.signal(sig, handler)

    def stop(self) -> None:
        if self.process.poll() is None:
            self.process.terminate()
        self.process.wait(timeout=30)
        self.restore_handlers()
        os.close(self.lifetime)
        os.close(self.pipe)

    def wait(self, stop_requested=None) -> None:
        if not self._signals:
            self.listen()
        if stop_requested and stop_requested():
            self.forward(stop_requested(), None)
        rc = self.process.wait()
        os.close(self.lifetime)
        with os.fdopen(self.pipe, "r", encoding="ascii") as pipe:
            data = pipe.read(512)
        if not data or (rc and not self._interrupted):
            self.restore_handlers()
            raise SystemExit(rc if rc >= 0 else 128 - rc)
        # Run the transaction in the *currently selected* version, even on the
        # second update in one terminal. Do not accumulate launcher processes.
        command = self.process.args[:3] + ["apply", *json.loads(data)]
        if self._interrupted:
            command.append("stop-after-update")
        os.chdir(self.root)
        os.execv(command[0], command)


def _wait_for_windows_exit(pid: int) -> None:
    import ctypes
    from ctypes import wintypes

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.OpenProcess.restype = wintypes.HANDLE
    kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    handle = kernel.OpenProcess(0x00100000, False, pid)  # SYNCHRONIZE only
    if not handle:
        if ctypes.get_last_error() == 87:  # already exited
            return
        raise OSError("Cannot verify service exit")
    try:
        if kernel.WaitForSingleObject(handle, 0xFFFFFFFF):
            raise TimeoutError("Service did not exit")
    finally:
        kernel.CloseHandle(handle)


def _supervise_controller() -> None:
    """The offline worker owns stdin. On EOF unwind the controller and its children."""
    import select

    args = sys.argv[2:]
    if args != ["rollback"] and not (len(args) == 3 and args[:2] == ["update", "--version"]):
        raise SystemExit("Unexpected update command")
    with subprocess.Popen(
        ["/bin/bash", str(ROOT / "scripts/appctl.sh"), *args],
        cwd=ROOT, stdin=subprocess.DEVNULL, start_new_session=True,
    ) as process:
        while process.poll() is None:
            if select.select([sys.stdin], [], [], 0.2)[0]:
                try:
                    os.killpg(process.pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
                break
        raise SystemExit(process.wait())


def _apply() -> None:
    from backend.services.update_install import apply

    job, target, digest = sys.argv[2:5]
    if WINDOWS:
        _wait_for_windows_exit(int(sys.argv[5]))
    # A stop while offline must not kill the installer halfway through a
    # switch, or turn a healthy trial into a rollback that reopens the app.
    stop = signal.SIGTERM if sys.argv[5:] == ["stop-after-update"] else None

    def request_stop(signum, _frame):
        nonlocal stop
        stop = signum

    for sig in STOP_SIGNALS:
        signal.signal(sig, request_stop)
    child = apply(ROOT, job, target, digest, Foreground)
    if child is not None:
        child.wait(lambda: stop)


if __name__ == "__main__":
    if sys.argv[1:] == ["start"] and not WINDOWS:
        Foreground(ROOT, os.environ.copy()).wait()
    elif sys.argv[1:2] == ["serve"]:
        _serve()
    elif not WINDOWS and sys.argv[1:2] == ["control"]:
        _supervise_controller()
    elif sys.argv[1:2] == ["apply"]:
        _apply()
    else:
        raise SystemExit("Use image-prompt-library start.")
