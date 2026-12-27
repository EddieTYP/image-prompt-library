"""Windows Credential Manager and local TCP client identity for saved keys."""
import ctypes as c
from ctypes import wintypes as w
from ipaddress import ip_address
import re
import socket
import struct

from .image_key_store import decode_credential


class _Credential(c.Structure):
    _fields_ = [
        ("Flags", w.DWORD), ("Type", w.DWORD), ("TargetName", w.LPWSTR),
        ("Comment", w.LPWSTR), ("LastWritten", w.FILETIME),
        ("CredentialBlobSize", w.DWORD), ("CredentialBlob", c.c_void_p),
        ("Persist", w.DWORD), ("AttributeCount", w.DWORD), ("Attributes", c.c_void_p),
        ("TargetAlias", w.LPWSTR), ("UserName", w.LPWSTR),
    ]


def _fn(dll, name, result, *types):
    f = getattr(dll, name)
    f.argtypes, f.restype = types, result
    return f


_adv = c.WinDLL("advapi32.dll", use_last_error=True)
_kernel = c.WinDLL("kernel32.dll", use_last_error=True)
_ip = c.WinDLL("iphlpapi.dll", use_last_error=True)
_read = _fn(_adv, "CredReadW", w.BOOL, w.LPCWSTR, w.DWORD, w.DWORD, c.POINTER(c.POINTER(_Credential)))
_write = _fn(_adv, "CredWriteW", w.BOOL, c.POINTER(_Credential), w.DWORD)
_delete = _fn(_adv, "CredDeleteW", w.BOOL, w.LPCWSTR, w.DWORD, w.DWORD)
_free = _fn(_adv, "CredFree", None, c.c_void_p)
_current = _fn(_kernel, "GetCurrentProcess", w.HANDLE)
_open = _fn(_kernel, "OpenProcess", w.HANDLE, w.DWORD, w.BOOL, w.DWORD)
_close = _fn(_kernel, "CloseHandle", w.BOOL, w.HANDLE)
_token = _fn(_adv, "OpenProcessToken", w.BOOL, w.HANDLE, w.DWORD, c.POINTER(w.HANDLE))
_info = _fn(_adv, "GetTokenInformation", w.BOOL, w.HANDLE, c.c_int, c.c_void_p, w.DWORD, c.POINTER(w.DWORD))
_same_sid = _fn(_adv, "EqualSid", w.BOOL, c.c_void_p, c.c_void_p)
_connections = _fn(_ip, "GetExtendedTcpTable", w.DWORD, c.c_void_p, c.POINTER(w.DWORD),
                   w.BOOL, w.ULONG, c.c_int, w.ULONG)

_GENERIC, _LOCAL_MACHINE, _NOT_FOUND = 1, 2, 1168
_TCP_TABLE_OWNER_PID_CONNECTIONS, _ESTABLISHED = 4, 5


def _client_pid(client, server):
    # Origin/loopback checks happen in the router. Local ports are shared
    # across user accounts, so bind authorization to the live client socket.
    src, dst = ip_address(client[0]), ip_address(server[0])
    if not src.is_loopback or not dst.is_loopback or src.version != dst.version:
        return None
    ipv4 = src.version == 4
    family = socket.AF_INET if ipv4 else socket.AF_INET6
    row = struct.Struct("=I4sI4sII" if ipv4 else "=16sII16sIIII")
    size = w.DWORD(0)
    buffer = None
    for _ in range(4):
        code = _connections(buffer, c.byref(size), False, family, _TCP_TABLE_OWNER_PID_CONNECTIONS, 0)
        if code == 0 and buffer is not None:
            break
        if code != 122 or size.value < 4 or size.value > 16 * 1024 * 1024:
            return None
        buffer = c.create_string_buffer(size.value)
    else:
        return None
    count, = struct.unpack_from("=I", buffer)
    if 4 + count * row.size > len(buffer):
        return None
    for index in range(count):
        entry = row.unpack_from(buffer, 4 + index * row.size)
        if ipv4:
            state, local, lp, remote, rp, pid = entry
        else:
            local, _, lp, remote, _, rp, state, pid = entry
        if (state == _ESTABLISHED and local == src.packed and remote == dst.packed
                and socket.ntohs(lp & 0xffff) == client[1] and socket.ntohs(rp & 0xffff) == server[1]):
            return pid
    return None


def _user_info(process):
    token = w.HANDLE()
    if not _token(process, 0x0008, c.byref(token)):  # TOKEN_QUERY
        raise OSError("Cannot verify the local user")
    try:
        # TOKEN_USER starts with SID_AND_ATTRIBUTES, whose first field is PSID.
        data = c.create_string_buffer(256)
        size = w.DWORD()
        if not _info(token, 1, data, len(data), c.byref(size)):
            raise OSError("Cannot verify the local user")
        return data
    finally:
        _close(token)


def _same_user(client, server):
    pid = _client_pid(client, server)
    if not pid:
        return False
    handle = _open(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    if not handle:
        return False
    try:
        own, peer = _user_info(_current()), _user_info(handle)
        return bool(_same_sid(c.c_void_p.from_buffer(own), c.c_void_p.from_buffer(peer))
                    and _client_pid(client, server) == pid)
    finally:
        _close(handle)


class WindowsImageKey:
    kind = "windows"

    def __init__(self, target):
        if not re.fullmatch(r"ImagePromptLibrary/OpenAIImages/[0-9a-f]{64}", target):
            raise ValueError("Invalid app credential target")
        self.target = target

    @staticmethod
    def permits(client, server):
        try:
            return _same_user(client, server)
        except (ValueError, OSError, TypeError, IndexError, OverflowError, struct.error):
            return False

    def read(self):
        pointer = c.POINTER(_Credential)()
        if not _read(self.target, _GENERIC, 0, c.byref(pointer)):
            if c.get_last_error() == _NOT_FOUND:
                return None
            raise OSError("Cannot open Windows Credential Manager")
        try:
            entry = pointer.contents
            n = entry.CredentialBlobSize
            if n > 2560 or (n and not entry.CredentialBlob):
                raise OSError("Invalid app credential")
            raw = c.string_at(entry.CredentialBlob, n) if n else b""
            if n:
                c.memset(entry.CredentialBlob, 0, n)
            return decode_credential(raw)
        finally:
            _free(pointer)

    def save(self, revision, secret):
        blob = c.create_string_buffer(("ipl1:" + revision + ":" + secret.get_secret_value()).encode("ascii"))
        credential = _Credential(
            Type=_GENERIC, TargetName=self.target, UserName="Image Prompt Library",
            CredentialBlobSize=len(blob) - 1, CredentialBlob=c.addressof(blob), Persist=_LOCAL_MACHINE,
        )
        try:
            if not _write(c.byref(credential), 0):
                raise OSError("Cannot save the app credential")
        finally:
            c.memset(blob, 0, len(blob))

    def remove(self):
        if not _delete(self.target, _GENERIC, 0) and c.get_last_error() != _NOT_FOUND:
            raise OSError("Cannot remove the app credential")
