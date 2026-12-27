"""Local socket and scoped key tests, with no access to any login keychain."""
from ipaddress import ip_address
import os
from pathlib import Path
import socket
import struct
import sys
from types import SimpleNamespace

from pydantic import SecretStr
import pytest

from backend.services import image_key_store as store
from backend.services import unix_image_key as unix


def test_scope_is_stable_and_excludes_private_paths(tmp_path, monkeypatch):
    profile = tmp_path / "one.json"
    monkeypatch.setenv("IMAGE_PROMPT_LIBRARY_CONFIG_PATH", str(profile))
    library = tmp_path / "private-library"
    target = store.key_target(library)
    assert target == store.key_target(tmp_path / "unused" / ".." / library.name)
    assert library.name not in target and str(tmp_path) not in target
    assert target != store.key_target(tmp_path / "other")
    monkeypatch.setenv("IMAGE_PROMPT_LIBRARY_CONFIG_PATH", str(tmp_path / "two.json"))
    assert target != store.key_target(library)


def test_guard_excludes_a_second_process_handle(tmp_path, monkeypatch):
    monkeypatch.setenv("IMAGE_PROMPT_LIBRARY_CONFIG_PATH", str(tmp_path / "profile.json"))
    from backend.services.library_archives import LibraryArchiveError, LibraryOperationLock
    lock = LibraryOperationLock(tmp_path, _lock_path=tmp_path / ".openai-images.lock")
    with store.key_operation(SimpleNamespace(target=store.key_target(tmp_path / "library"))):
        with pytest.raises(LibraryArchiveError):
            lock.acquire()
    with lock:
        pass


@pytest.mark.parametrize("kind", ["macos", "linux"])
def test_native_store_reads_one_exact_target_and_hides_errors(tmp_path, monkeypatch, kind):
    target = store.key_target(tmp_path)
    vault = unix.UnixImageKey(target)
    vault.kind = kind
    memory = {}
    key = SecretStr("sk-test-" + "mock-entry" * 3)

    class Fixture:
        def get_password(self, service, username):
            return memory.get((service, username))

        def set_password(self, service, username, value):
            memory[(service, username)] = value

        def delete_password(self, service, username):
            memory.pop((service, username))

    def system(name):
        assert name == kind
        return Fixture()

    monkeypatch.setattr(unix, "_system_store", system)
    assert vault.read() is None
    vault.save("b" * 32, key)
    assert list(memory) == [(target, "Image Prompt Library")]
    assert vault.read() == ("b" * 32, key)
    vault.remove()
    assert not memory and vault.read() is None

    def locked(_):
        raise RuntimeError(key.get_secret_value())

    monkeypatch.setattr(unix, "_system_store", locked)
    with pytest.raises(OSError) as exc:
        vault.read()
    assert key.get_secret_value() not in str(exc.value)


@pytest.mark.parametrize("ip", ["127.0.0.1", "::1"])
def test_exact_established_linux_client_socket_required(ip, monkeypatch):
    src = ip_address(ip)
    uid = 1234
    label = "0100007F" if src.version == 4 else "0" * 24 + "01000000"
    if sys.byteorder == "big":
        label = src.packed.hex().upper()
    data = f"0: {label}:C039 {label}:1F90 01 0:0 00:0 0 {uid} 0 0\n"
    from io import StringIO
    monkeypatch.setattr(Path, "open", lambda *args, **kwargs: StringIO(data))
    assert unix._linux_peer(src, 49209, src, 8080, uid)
    assert not unix._linux_peer(src, 49209, src, 8080, uid + 1)
    assert not unix._linux_peer(src, 8080, src, 49209, uid)
    data = data.replace(" 01 ", " 06 ")
    assert not unix._linux_peer(src, 49209, src, 8080, uid)


def test_no_nonlocal_or_unverified_secret_service(monkeypatch, tmp_path):
    vault = unix.UnixImageKey(store.key_target(tmp_path))
    vault.kind = "linux"
    monkeypatch.setattr(unix, "_linux_peer", lambda *args: True)
    monkeypatch.setattr(os, "geteuid", lambda: 1000, raising=False)
    client, server = ("127.0.0.1", 12546), ("127.0.0.1", 1234)
    for bus in ("", "tcp:host=remote", "unix:path=/bus;tcp:host=remote"):
        monkeypatch.setenv("DBUS_SESSION_BUS_ADDRESS", bus)
        assert not vault.permits(client, server)
    monkeypatch.setenv("DBUS_SESSION_BUS_ADDRESS", "unix:path=/bus")
    assert vault.permits(client, server)
    assert not vault.permits(("192.168.1.1", 12546), server)
    assert not vault.permits(client, ("0.0.0.0", 1234))


@pytest.mark.parametrize("addr", ["127.0.0.1", "[::1]"])
def test_mac_peer_filters_by_uid_and_exact_direction(monkeypatch, addr):
    ip = ip_address(addr.strip("[]"))
    result = SimpleNamespace(returncode=0, stdout=f"p20\nf4\nn{addr}:52300->{addr}:8080\n".encode())

    def lsof(cmd, **kwargs):
        assert cmd[:5] == ["/usr/sbin/lsof", "-nP", "-a", "-u", "1234"]
        assert "-sTCP:ESTABLISHED" in cmd and kwargs["timeout"] <= 3
        return result

    monkeypatch.setattr(unix.subprocess, "run", lsof)
    assert unix._mac_peer(ip, 52300, ip, 8080, 1234)
    assert not unix._mac_peer(ip, 8080, ip, 52300, 1234)
    result.returncode = 1
    assert not unix._mac_peer(ip, 52300, ip, 8080, 1234)


@pytest.mark.skipif(sys.platform != "win32", reason="Windows TCP owner table")
@pytest.mark.parametrize("ip", ["127.0.0.1", "::1"])
def test_windows_exact_tuple_and_pid_reuse(monkeypatch, ip):
    import ctypes
    from backend.services import windows_image_key as win

    client, server = (ip, 52777), (ip, 4567)
    src = ip_address(ip).packed
    sport, dport = socket.htons(client[1]), socket.htons(server[1])
    row = (struct.pack("=I4sI4sII", 5, src, sport, src, dport, 77) if len(src) == 4 else
           struct.pack("=16sII16sIIII", src, 0, sport, src, 0, dport, 5, 77))
    table = struct.pack("=I", 1) + row

    def connections(buf, size, *args):
        size._obj.value = len(table)
        if buf is None:
            return 122
        ctypes.memmove(buf, table, len(table))
        return 0

    monkeypatch.setattr(win, "_connections", connections)
    assert win._client_pid(client, server) == 77
    assert win._client_pid(server, client) is None
    assert win._client_pid((ip, client[1] + 1), server) is None
    pids = iter((77, 78))
    monkeypatch.setattr(win, "_client_pid", lambda *_: next(pids))
    monkeypatch.setattr(win, "_open", lambda *_: 10)
    monkeypatch.setattr(win, "_user_info", lambda *_: ctypes.create_string_buffer(256))
    monkeypatch.setattr(win, "_same_sid", lambda *_: True)
    closed = []
    monkeypatch.setattr(win, "_close", closed.append)
    assert not win.WindowsImageKey.permits(client, server)
    assert closed == [10]
