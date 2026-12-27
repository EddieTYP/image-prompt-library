"""One OS credential per local account, app profile and library.

Only this app's exact scoped target is opened. No plaintext or browser fallback.
"""
from __future__ import annotations

from contextlib import contextmanager
import hashlib
import os
from pathlib import Path
import re
import sys

from pydantic import SecretStr

from ..config import resolve_config_path


def key_target(library: Path) -> str:
    scope = "\0".join(os.path.normcase(str(p.resolve())) for p in (resolve_config_path(), library))
    return "ImagePromptLibrary/OpenAIImages/" + hashlib.sha256(scope.encode("utf-8")).hexdigest()


def decode_credential(raw: bytes) -> tuple[str, SecretStr | None]:
    match = re.fullmatch(rb"ipl1:([a-f0-9]{32}):(sk-[a-zA-Z0-9_-]{16,512})", raw)
    if not match:
        # Allow explicit deletion of this exact malformed record. Keep vault
        # access failures distinct: lack of access must never permit overwriting.
        return hashlib.sha256(raw).hexdigest(), None
    return match[1].decode("ascii"), SecretStr(match[2].decode("ascii"))


@contextmanager
def key_operation(vault):
    """Serialize changes and final reservations by app processes on this host."""
    if not getattr(vault, "target", None):
        yield
        return
    from .library_archives import LibraryArchiveError, LibraryOperationLock

    profile = resolve_config_path().resolve()
    lock = LibraryOperationLock(profile, _lock_path=profile.parent / ".openai-images.lock", _wait_seconds=2)
    try:
        lock.acquire()
    except LibraryArchiveError:
        raise OSError("Host credential storage is busy") from None
    try:
        yield
    finally:
        lock.release()


def image_key_store(library: Path):
    try:
        if sys.platform == "win32":
            from .windows_image_key import WindowsImageKey
            return WindowsImageKey(key_target(library))
        if sys.platform in ("darwin", "linux"):
            from .unix_image_key import UnixImageKey
            return UnixImageKey(key_target(library))
    except (OSError, AttributeError, ImportError, ValueError):
        pass
    return None
