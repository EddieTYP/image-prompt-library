"""Host-only Keychain / Secret Service storage. Never use keyring auto-discovery."""
from ipaddress import ip_address
import os
from pathlib import Path
import re
import subprocess
import sys

from .image_key_store import decode_credential


def _proc_address(address, port):
    # /proc emits each 32-bit word in native byte order, including IPv6.
    packed = address.packed
    words = (int.from_bytes(packed[i:i + 4], sys.byteorder) for i in range(0, len(packed), 4))
    return "".join(f"{word:08X}" for word in words) + f":{port:04X}"


def _linux_peer(src, sport, dst, dport, uid):
    local, remote = _proc_address(src, sport), _proc_address(dst, dport)
    table = "/proc/net/tcp" if src.version == 4 else "/proc/net/tcp6"
    with Path(table).open(encoding="ascii") as stream:
        for line in stream:
            row = line.split()
            if len(row) > 7 and row[1:4] == [local, remote, "01"]:
                return int(row[7]) == uid
    return False


def _mac_peer(src, sport, dst, dport, uid):
    def endpoint(ip, port):
        return f"{ip}:{port}" if ip.version == 4 else f"[{ip}]:{port}"

    # Match only established sockets owned by the server's user, in the
    # client-to-server direction. No credential data is passed to lsof.
    result = subprocess.run(
        ["/usr/sbin/lsof", "-nP", "-a", "-u", str(uid), f"-iTCP:{sport}", "-sTCP:ESTABLISHED", "-Fn"],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        timeout=3, check=False,
    )
    expected = "n" + endpoint(src, sport) + "->" + endpoint(dst, dport)
    return result.returncode == 0 and expected.encode("ascii") in result.stdout.splitlines()


def _system_store(kind):
    if kind == "macos":
        from keyring.backends.macOS import Keyring
    else:
        from keyring.backends.SecretService import Keyring
    return Keyring()


class UnixImageKey:
    def __init__(self, target):
        if not re.fullmatch(r"ImagePromptLibrary/OpenAIImages/[0-9a-f]{64}", target):
            raise ValueError("Invalid app credential target")
        self.target = target
        self.kind = "macos" if sys.platform == "darwin" else "linux"

    def permits(self, client, server):
        try:
            src, dst = ip_address(client[0]), ip_address(server[0])
            if not src.is_loopback or not dst.is_loopback or src.version != dst.version:
                return False
            if self.kind == "linux":
                buses = os.environ.get("DBUS_SESSION_BUS_ADDRESS", "").split(";")
                if not all(bus.startswith(("unix:path=", "unix:abstract=")) for bus in buses):
                    return False
                return _linux_peer(src, client[1], dst, server[1], os.geteuid())
            return _mac_peer(src, client[1], dst, server[1], os.geteuid())
        except (ValueError, OSError, TypeError, IndexError, subprocess.SubprocessError):
            return False

    def _call(self, operation, *args):
        try:
            store = _system_store(self.kind)
            return getattr(store, operation)(self.target, "Image Prompt Library", *args)
        except Exception:
            # Key provider errors or prompts may contain sensitive text.
            raise OSError("Cannot access the system credential store") from None

    def read(self):
        raw = self._call("get_password")
        return None if raw is None else decode_credential(raw.encode("utf-8"))

    def save(self, revision, secret):
        self._call("set_password", "ipl1:" + revision + ":" + secret.get_secret_value())

    def remove(self):
        self._call("delete_password")
