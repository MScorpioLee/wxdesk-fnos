"""Serve one current Wayland file selection over a private Unix socket."""

import fcntl
import hashlib
import hmac
import json
import os
import re
import select
import socket
import stat
import subprocess
import threading
import time
from urllib.parse import unquote_to_bytes


CONFIG = '/config'
TRANSPORT = '/wxdesk-transport'
RUNTIME = '/config/.XDG'
MAX_FILE = 512 * 1024 * 1024
MAX_SELECTION = 16 * 1024
URI = 'text/uri-list'
GNOME = 'x-special/gnome-copied-files'
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_NOCTTY
SENSITIVE = re.compile(
    rb'(?:^|[._ -])(?:db[0-9]*|sqlite[0-9]*|wal|shm|journal|key[s]?|keychain|keystore|'
    rb'pem|pfx|p12|ppk|kdbx|gpg|der|crt|cer|passwd|password|private[-_]?key|secret|'
    rb'id_(?:rsa|dsa|ed25519|ecdsa))(?:[._ -]|$)', re.I)


def _open(parts, limit):
    """Pin each directory and return the checked regular file, never reopen by path."""
    fd = os.open(CONFIG, DIR_FLAGS)
    try:
        device = os.fstat(fd).st_dev
        for index, part in enumerate(parts):
            parent = os.fstat(fd)
            if parent.st_uid != os.geteuid() or parent.st_dev != device:
                raise ValueError
            flags = FILE_FLAGS if index == len(parts) - 1 else DIR_FLAGS
            child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or
                info.st_uid != os.geteuid() or info.st_dev != device or info.st_size > limit):
            raise ValueError
        stream = os.fdopen(fd, 'rb')
        fd = None
        return stream
    finally:
        if fd is not None:
            os.close(fd)


def _session():
    display = 'wayland-0'
    try:
        with _open((b'.XDG', b'selkies-session-env.json'), 65536) as source:
            values = json.loads(source.read(65537))
            if not isinstance(values, dict):
                raise ValueError
            display = values.get('WAYLAND_DISPLAY', display)
    except FileNotFoundError:
        pass
    if not isinstance(display, str):
        raise ValueError
    display = display.removeprefix(RUNTIME + '/')
    if not re.fullmatch('wayland-[0-9]{1,6}', display):
        raise ValueError
    return {'XDG_RUNTIME_DIR': RUNTIME, 'WAYLAND_DISPLAY': display, 'LC_ALL': 'C.UTF-8'}


def _paste(env, args, deadline):
    """Bound the pipe itself. communicate() would buffer an unbounded selection."""
    with subprocess.Popen(['/usr/bin/wl-paste', *args], env=env, stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as proc:
        data = bytearray()
        try:
            while len(data) <= MAX_SELECTION:
                remaining = deadline - time.monotonic()
                if remaining <= 0 or not select.select([proc.stdout], [], [], remaining)[0]:
                    raise TimeoutError
                chunk = os.read(proc.stdout.fileno(), MAX_SELECTION + 1 - len(data))
                if not chunk:
                    if proc.wait(timeout=max(0, deadline - time.monotonic())):
                        raise ValueError
                    return bytes(data)
                data.extend(chunk)
            raise ValueError
        finally:
            if proc.poll() is None:
                proc.kill()


def _selection():
    env = _session()
    deadline = time.monotonic() + 3
    offered = _paste(env, ['--list-types'], deadline).splitlines()
    selected = None
    for mime in (GNOME, URI):
        if mime.encode('ascii') not in offered:
            continue
        lines = _paste(env, ['--no-newline', '--type', mime], deadline).splitlines()
        if mime == GNOME:
            if not lines or lines.pop(0) != b'copy':
                raise ValueError
        if len(lines) != 1 or not lines[0].startswith(b'file:///'):
            raise ValueError
        raw = lines[0][7:]
        if re.search(rb'[?#]|%(?![A-Fa-f0-9]{2})|%2[fF]', raw):
            raise ValueError
        path = unquote_to_bytes(raw)
        if selected is not None and selected != path:
            raise ValueError
        selected = path
    if selected is None:
        raise ValueError
    return selected


def _selected_file(fingerprint):
    path = _selection()
    if not hmac.compare_digest(hashlib.sha256(path).hexdigest(), fingerprint):
        raise ValueError
    return _attachment(path)


def _attachment(path):
    # Decode strictly for validation only. Never normalize names or reopen
    # through an implicit filesystem encoding.
    if (not path.startswith(b'/config/xwechat_files/') or len(path) > 4095 or
            not path.decode('utf-8').isprintable() or b'\\' in path):
        raise ValueError
    parts = path[len(b'/config/'):].split(b'/')
    if (len(parts) not in (5, 6) or parts[2] != b'msg' or
            any(not part or part.startswith(b'.') or len(part) > 255 for part in parts)):
        raise ValueError
    if len(parts) == 5:
        if parts[3] != b'file':
            raise ValueError
    elif (parts[3] not in (b'file', b'video') or
          not re.fullmatch(rb'[0-9]{4}-(?:0[1-9]|1[0-2])', parts[4])):
        raise ValueError
    if SENSITIVE.search(parts[-1]):
        raise ValueError
    stream = _open(parts, MAX_FILE)
    try:
        header = os.pread(stream.fileno(), 128, 0)
        if header.startswith(b'SQLite format 3\x00') or b'PRIVATE KEY-----' in header:
            raise ValueError
        return stream
    except Exception:
        stream.close()
        raise


def _headers(conn):
    deadline = time.monotonic() + 3
    data = bytearray()
    while b'\r\n\r\n' not in data:
        conn.settimeout(max(0, deadline - time.monotonic()))
        chunk = conn.recv(4096 - len(data))
        if not chunk:
            raise ValueError
        data.extend(chunk)
    if not data.endswith(b'\r\n\r\n'):
        raise ValueError
    lines = bytes(data[:-4]).split(b'\r\n')
    headers = {}
    for line in lines[1:]:
        name, sep, value = line.partition(b':')
        name = name.lower()
        if (not sep or not re.fullmatch(rb'[a-z0-9-]+', name) or name in headers or
                not re.fullmatch(rb'[\x20-\x7e\t]*', value)):
            raise ValueError
        headers[name] = value.strip()
    if (headers.get(b'host') != b'localhost' or b'transfer-encoding' in headers or
            headers.get(b'content-length', b'0') != b'0'):
        raise ValueError
    return lines[0], headers


def _request(conn):
    line, headers = _headers(conn)
    token = headers.get(b'x-wxdesk-fingerprint', b'')
    if (line not in (b'GET /file HTTP/1.1', b'GET /file HTTP/1.0') or
            not re.fullmatch(b'[0-9a-f]{64}', token)):
        raise ValueError
    return token.decode('ascii')


def _serve(conn):
    error = b'403 Forbidden'
    try:
        fingerprint = _request(conn)
        error = b'404 Not Found'
        with _selected_file(fingerprint) as stream:
            left = os.fstat(stream.fileno()).st_size
            if left > MAX_FILE:
                raise ValueError
            error = None  # If a read fails after headers, close the incomplete response.
            conn.settimeout(15)
            conn.sendall(b'HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\n'
                         b'Connection: close\r\nContent-Length: %d\r\n\r\n' % left)
            deadline = time.monotonic() + 900
            while left:
                chunk = stream.read(min(left, 128 * 1024))
                if not chunk or time.monotonic() >= deadline:
                    break
                conn.sendall(chunk)
                left -= len(chunk)
    except Exception:
        if error:
            try:
                conn.settimeout(1)
                conn.sendall(b'HTTP/1.1 ' + error + b'\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
            except OSError:
                pass


def _worker(conn, slots):
    try:
        with conn:
            _serve(conn)
    finally:
        slots.release()


def main():
    if os.geteuid() == 0:
        return 1
    os.umask(0o177)
    directory = os.open(TRANSPORT, DIR_FLAGS)
    try:
        if os.fstat(directory).st_uid != os.geteuid():
            return 1
        fcntl.flock(directory, fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            old = os.stat('clipboard.sock', dir_fd=directory, follow_symlinks=False)
            if not stat.S_ISSOCK(old.st_mode) or old.st_uid != os.geteuid() or old.st_nlink != 1:
                return 1
            os.unlink('clipboard.sock', dir_fd=directory)
        except FileNotFoundError:
            pass
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server:
            server.bind(os.path.join(TRANSPORT, 'clipboard.sock'))
            server.listen(4)
            slots = threading.BoundedSemaphore(2)
            while True:
                slots.acquire()
                conn, _ = server.accept()
                threading.Thread(target=_worker, args=(conn, slots), daemon=True).start()
    finally:
        os.close(directory)


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except (OSError, RuntimeError, KeyboardInterrupt):
        raise SystemExit(1)
