"""Unprivileged, per-desktop attachment handoff. No URL launch or shell fallback."""

import importlib.util
import json
import os
import re
import secrets
import socket
import stat
import struct
import sys
import threading
import time
from dataclasses import dataclass
from typing import NamedTuple
from urllib.parse import quote_from_bytes, unquote_to_bytes


def _load_clipboard():
    # Both files are individually read-only binds. Never import from HOME,
    # the current working directory or user-controlled Python search paths.
    spec = importlib.util.spec_from_file_location('wxclipboard', '/opt/wxdesk-clipboard.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


files = None  # Loaded by main, or injected with a temporary root by isolated tests.
SOCKET = '/wxdesk-transport/open.sock'
# Linux abstract sockets are scoped to the container network namespace. The
# host-facing filesystem socket does not accept paths or publication requests.
SUBMIT = '\0wxdesk.open.' + str(os.geteuid())
SUFFIXES = frozenset(b'pdf doc docx xls xlsx ppt pptx txt csv rtf odt ods odp '
                     b'png jpeg jpg webp gif heic heif tif tiff bmp '
                     b'mp4 m4v mov mp3 wav m4a avi mkv webm flac '
                     b'zip rar 7z tar gz bz2 xz'.split())
EVENT_TTL = 8
FILE_TTL = 120
MAX_EVENTS = 128


def _path(argument):
    if argument.startswith(b'file:///'):
        raw = argument[7:]
        if re.search(rb'[?#]|%(?![a-fA-F0-9]{2})|%2[fF]', raw):
            raise ValueError
        argument = unquote_to_bytes(raw)
    if (not argument.startswith(b'/config/xwechat_files/') or len(argument) > 4095 or
            argument.rpartition(b'.')[2].lower() not in SUFFIXES):
        raise ValueError
    return argument


class Identity(NamedTuple):
    device: int
    inode: int
    owner: int
    mode: int
    links: int
    size: int
    modified: int
    changed: int


def _identity(stream):
    st = os.fstat(stream.fileno())
    return Identity(st.st_dev, st.st_ino, st.st_uid, st.st_mode, st.st_nlink,
                    st.st_size, st.st_mtime_ns, st.st_ctime_ns)


@dataclass(frozen=True)
class Event:
    key: str
    path: bytes
    identity: Identity
    created: float
    at: int

    @property
    def size(self):
        return self.identity.size

    def check(self, stream):
        if _identity(stream) != self.identity:
            raise ValueError

    def payload(self):
        return json.dumps({'id': self.key, 'at': self.at, 'size': self.size,
                           'uri': 'file://' + quote_from_bytes(self.path)},
                          separators=(',', ':')).encode('ascii')


class Events:
    def __init__(self):
        self.lock = threading.Lock()
        self.items = {}

    def _prune(self, now):
        while self.items:
            first = next(iter(self.items.values()))
            if now - first.created < FILE_TTL:
                break
            del self.items[first.key]

    def add(self, argument):
        path = _path(argument)
        with files._attachment(path) as stream:
            identity = _identity(stream)
            if (identity.links != 1 or identity.size > files.MAX_FILE or
                    identity.owner != os.geteuid()):
                raise ValueError
        with self.lock:
            now = time.monotonic()
            self._prune(now)
            if len(self.items) >= MAX_EVENTS:
                raise ValueError
            key = secrets.token_hex(16)
            self.items[key] = Event(key, path, identity, now, time.time_ns() // 1_000_000)

    def get(self, key=None):
        with self.lock:
            now = time.monotonic()
            self._prune(now)
            if key is not None:
                return self.items.get(key)
            if self.items:
                latest = self.items[next(reversed(self.items))]
                if now - latest.created < EVENT_TTL:
                    return latest
            return None


def _check_peer(conn):
    if sys.platform == 'linux':
        creds = conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize('3i'))
        if struct.unpack('3i', creds)[1] != os.geteuid():
            raise ValueError


def _notify(argument):
    path = _path(argument)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
        conn.settimeout(2)
        conn.connect(SUBMIT)
        _check_peer(conn)
        conn.sendall(path)
        conn.shutdown(socket.SHUT_WR)
        return 0 if conn.recv(1) == b'1' else 1


def _receive(conn, events):
    _check_peer(conn)
    deadline = time.monotonic() + 1
    data = bytearray()
    while len(data) < 4096:
        conn.settimeout(max(0, deadline - time.monotonic()))
        chunk = conn.recv(4096 - len(data))
        if not chunk:
            events.add(bytes(data))
            conn.sendall(b'1')
            return
        data.extend(chunk)


def _reply(conn, status, body=b''):
    headers = b'HTTP/1.1 ' + status + b'\r\nConnection: close\r\nCache-Control: no-store\r\n'
    if body:
        headers += b'Content-Type: application/json\r\n'
    if status != b'204 No Content':
        headers += b'Content-Length: %d\r\n' % len(body)
    conn.sendall(headers + b'\r\n' + body)


def _read(conn, events):
    error = b'403 Forbidden'
    try:
        line, headers = files._headers(conn)
        if headers.get(b'connection', b'close').lower() != b'close':
            raise ValueError
        conn.settimeout(15)
        if line == b'GET /event HTTP/1.1':
            error = b'204 No Content'
            item = events.get()
            if item is None:
                return _reply(conn, error)
            with files._attachment(item.path) as stream:
                item.check(stream)
            return _reply(conn, b'200 OK', item.payload())
        match = re.fullmatch(rb'GET /file/([0-9a-f]{32}) HTTP/1\.1', line)
        if not match:
            raise ValueError
        error = b'404 Not Found'
        item = events.get(match[1].decode('ascii'))
        if item is None:
            raise ValueError
        with files._attachment(item.path) as stream:
            item.check(stream)
            error = None  # Never append an error page to a partially sent file.
            left = item.size
            conn.sendall(b'HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\n'
                         b'Cache-Control: no-store\r\nConnection: close\r\nContent-Length: %d\r\n\r\n' % left)
            deadline = time.monotonic() + 600
            while left and time.monotonic() < deadline:
                chunk = stream.read(min(128 * 1024, left))
                if not chunk:
                    return
                item.check(stream)
                conn.sendall(chunk)
                left -= len(chunk)
    except (ValueError, OSError):
        if error:
            conn.settimeout(1)
            _reply(conn, error)


def _worker(conn, handler, events, available):
    try:
        with conn:
            handler(conn, events)
    except (ValueError, OSError):
        pass
    finally:
        available.release()


def _listen(server, handler, events, limit):
    available = threading.BoundedSemaphore(limit)
    while True:
        available.acquire()
        try:
            conn, _ = server.accept()
        except TimeoutError:
            available.release()
            # Forget names even when the gateway stops polling.
            events.get()
            continue
        threading.Thread(target=_worker, args=(conn, handler, events, available), daemon=True).start()


def serve():
    if os.geteuid() == 0:
        return 1
    os.umask(0o177)
    events = Events()
    with socket.socket(socket.AF_UNIX) as local, socket.socket(socket.AF_UNIX) as public:
        # Bind the namespace-local endpoint first. A second process cannot
        # unlink a live server, or interfere with clipboard.sock's directory lock.
        local.bind(SUBMIT)
        local.listen(4)
        local.settimeout(5)
        directory = os.lstat(os.path.dirname(SOCKET))
        if (not stat.S_ISDIR(directory.st_mode) or directory.st_uid != os.geteuid()
                or directory.st_mode & 0o077):
            return 1
        try:
            old = os.lstat(SOCKET)
            if not stat.S_ISSOCK(old.st_mode) or old.st_uid != os.geteuid() or old.st_nlink != 1:
                return 1
            os.unlink(SOCKET)
        except FileNotFoundError:
            pass
        public.bind(SOCKET)
        if stat.S_IMODE(os.lstat(SOCKET).st_mode) != 0o600:
            return 1
        public.listen(8)
        threading.Thread(target=_listen, args=(local, _receive, events, 2), daemon=True).start()
        _listen(public, _read, events, 4)


def main(args):
    global files
    if os.geteuid() == 0:
        return 1
    if len(args) == 2 and args[0] == '--open':
        return _notify(args[1].encode('utf-8'))
    if args:
        return 1
    files = _load_clipboard()
    return serve()


if __name__ == '__main__':
    try:
        raise SystemExit(main(sys.argv[1:]))
    except (ValueError, OSError, RuntimeError, KeyboardInterrupt):
        raise SystemExit(1)
