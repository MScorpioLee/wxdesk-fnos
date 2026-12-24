"""Isolated Unix peers and synthetic selections. Never run wl-paste."""

import errno
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from urllib.parse import quote_from_bytes

SCRIPT = Path(__file__).resolve().parents[1] / 'fpk/cmd/wxclipboard.py'
spec = importlib.util.spec_from_file_location('wxclipboard', SCRIPT)
wx = importlib.util.module_from_spec(spec)
spec.loader.exec_module(wx)

ROOT = b'/config/xwechat_files/wxid_test/msg/'
PATH = ROOT + 'file/2026-12/测试 e\u0301#%.txt'.encode()
BODY = b'file bytes\x00' * 17000


def uri(path):
    return b'file://' + quote_from_bytes(path).encode('ascii')


def request(path=PATH):
    digest = hashlib.sha256(path).hexdigest().encode('ascii')
    return b'GET /file HTTP/1.1\r\nHost: localhost\r\nX-Wxdesk-Fingerprint: ' + digest + b'\r\n\r\n'


def exchange(conn, raw):
    with conn:
        conn.settimeout(4)
        conn.sendall(raw)
        try:
            conn.shutdown(socket.SHUT_WR)
        except OSError as exc:
            # On Darwin the peer may have sent its full response and closed.
            if exc.errno != errno.ENOTCONN:
                raise
        response = bytearray()
        while True:
            chunk = conn.recv(65536)
            if not chunk:
                return bytes(response)
            response.extend(chunk)


class TestClipboard(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(dir='/tmp')
        self.addCleanup(temp.cleanup)
        self.config = Path(temp.name)
        self.file = self.create(PATH)
        local = patch.object(wx, 'CONFIG', str(self.config))
        local.start()
        self.addCleanup(local.stop)
        self.offer = b'text/plain\ntext/uri-list\n'
        self.data = uri(PATH) + b'\r\n'
        paste = patch.object(wx, '_paste', side_effect=self.fake_paste)
        self.paste = paste.start()
        self.addCleanup(paste.stop)

    def create(self, path, body=BODY):
        file = self.config / path.removeprefix(b'/config/').decode()
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(body)
        return file

    def fake_paste(self, env, args, deadline):
        return self.offer if args == ['--list-types'] else self.data

    def get(self, raw=None):
        client, server = socket.socketpair()
        thread = threading.Thread(target=wx._worker, args=(server, threading.Semaphore(0)))
        thread.start()
        try:
            return exchange(client, request() if raw is None else raw)
        finally:
            thread.join(5)
            self.assertFalse(thread.is_alive())

    def denied(self, raw=None, status=404):
        result = self.get(raw)
        self.assertTrue(result.startswith(b'HTTP/1.1 %d ' % status))
        self.assertEqual(result.partition(b'\r\n\r\n')[2], b'')
        self.assertNotIn(b'/config', result)

    def test_exact_bytes_and_stream(self):
        headers, body = self.get().split(b'\r\n\r\n')
        self.assertIn(b'200 OK', headers)
        self.assertIn(b'Content-Type: application/octet-stream', headers)
        self.assertIn(b'Content-Length: %d' % len(BODY), headers)
        self.assertEqual(body, BODY)
        self.assertEqual(self.paste.call_args.args[1], ['--no-newline', '--type', 'text/uri-list'])
        self.denied(request(PATH.replace('e\u0301'.encode(), 'é'.encode())))

    def test_flat_file_and_monthly_video(self):
        for path in (ROOT + b'file/f.txt', ROOT + b'video/2025-01/v.mp4'):
            self.create(path, b'ok')
            self.data = uri(path)
            self.assertTrue(self.get(request(path)).endswith(b'\r\n\r\nok'))

    def test_gnome_copy_only(self):
        self.offer = b'x-special/gnome-copied-files\n'
        self.data = b'copy\n' + uri(PATH)
        self.assertTrue(self.get().endswith(BODY))
        self.assertEqual(self.paste.call_args.args[1][-1], wx.GNOME)
        for prefix in (b'cut\n', b'', b'copy\ncopy\n'):
            self.data = prefix + uri(PATH)
            self.denied()

    def test_dual_format_must_agree_on_single_copied_file(self):
        offered = b'text/uri-list\nx-special/gnome-copied-files\n'
        self.paste.side_effect = [offered, b'copy\n'+uri(PATH), uri(PATH)+b'\r\n']
        self.assertTrue(self.get().endswith(BODY))
        self.paste.side_effect = [offered, b'cut\n'+uri(PATH), uri(PATH)]
        self.denied()
        self.paste.side_effect = [offered, b'copy\n'+uri(PATH), uri(PATH+b'.other')]
        self.denied()

    def test_no_text_fallback_and_no_multiple_files(self):
        self.offer = b'text/plain\ntext/plain;charset=utf-8\n'
        self.denied()
        self.paste.assert_called_once()
        self.offer = b'text/uri-list'
        for selection in (uri(PATH) + b'\n' + uri(PATH), b'file://host' + PATH,
                          b'https://host' + PATH, PATH, uri(PATH) + b'?data',
                          uri(PATH) + b'#data', uri(PATH) + b'%', b'file:///%ff'):
            self.data = selection
            self.denied()

    def test_bad_headers_never_touch_clipboard(self):
        raw = request()
        for invalid in (raw.replace(b'GET', b'POST'), raw.replace(b'/file', b'/file?path=/foo'),
                        raw.replace(b'/file', b'//file'), raw.upper(), raw.replace(b': ', b': 0'),
                        raw.replace(b'localhost', b'wrong.invalid'), raw.replace(b'Host: localhost\r\n', b''),
                        raw.replace(b'Host: localhost', b'X-Wxdesk-Fingerprint: ' + b'0' * 64),
                        raw.replace(b'Host: localhost', b'Transfer-Encoding: chunked'),
                        raw.replace(b'Host: localhost', b'Content-Length: 12'),
                        b'GET /file HTTP/1.0\r\n\r\n', raw + b'/evil'):
            self.denied(invalid, 403)
        self.paste.assert_not_called()

    def test_reject_paths_before_open(self):
        for suffix in (b'../secrets', b'video/direct.mp4', b'file/2026-13/a', b'file/2026-00/a',
                       b'file/../a', b'file/.secret', b'file/2026-01/.env', b'file//foo',
                       b'file/2026-01/sub/f', b'file/data.DB-shm', b'file/info.db.bak',
                       b'file/key.pem', b'file/id_rsa', b'file/secrets.sqlite3', b'file/a\x00b',
                       b'file/a\\b', b'file/\xff'):
            self.data = uri(ROOT + suffix)
            with self.subTest(suffix=suffix), patch.object(wx, '_session', return_value={}), \
                    patch.object(wx, '_open') as opened:
                self.denied(request(ROOT + suffix))
                opened.assert_not_called()
        for path in (b'/config/.ssh/id_rsa', b'/config/xwechat_files/.hidden/msg/file/f',
                     b'/config/xwechat_files/../msg/file/f', b'/tmp/z/msg/file/2026-12/f'):
            self.data = uri(path)
            self.denied(request(path))

    def test_protected_content_and_size(self):
        for body in (b'SQLite format 3\x00abc', b'-----BEGIN RSA PRIVATE KEY-----'):
            self.file.write_bytes(body)
            self.denied()
        with patch.object(wx, 'MAX_FILE', 8):
            self.file.write_bytes(b'12345678')
            self.assertTrue(self.get().endswith(b'12345678'))
            self.file.write_bytes(b'123456789')
            self.denied()
        with patch.object(wx.os, 'geteuid', return_value=os.geteuid() + 1):
            self.denied()

    def test_no_links_or_special_files(self):
        replacement = self.config / 'elsewhere'
        self.file.rename(replacement)
        self.file.symlink_to(replacement)
        self.denied()
        self.file.unlink()
        os.link(replacement, self.file)
        self.denied()
        self.file.unlink()
        os.mkfifo(self.file)
        self.denied()
        self.file.unlink()
        self.file.mkdir()
        self.denied()
        self.file.rmdir()
        replacement.rename(self.file)
        self.file.parent.rename(self.config / 'redirect')
        self.file.parent.symlink_to(self.config / 'redirect')
        self.denied()

    def test_open_fd_pinned_after_replace(self):
        with wx._selected_file(hashlib.sha256(PATH).hexdigest()) as selected:
            self.file.rename(self.config / 'old')
            self.file.write_bytes(b'replacement')
            self.assertEqual(selected.read(), BODY)

    def test_only_allowlisted_env(self):
        self.assertEqual(wx._session()['WAYLAND_DISPLAY'], 'wayland-0')
        env = self.config / '.XDG/selkies-session-env.json'
        env.parent.mkdir()
        env.write_text(json.dumps({'WAYLAND_DISPLAY': '/config/.XDG/wayland-7',
                                   'LD_PRELOAD': 'injected', 'XDG_RUNTIME_DIR': '/bad'}))
        self.assertEqual(wx._session(), {'WAYLAND_DISPLAY': 'wayland-7',
                                         'XDG_RUNTIME_DIR': '/config/.XDG', 'LC_ALL': 'C.UTF-8'})
        env.write_text('{"WAYLAND_DISPLAY":"../../wayland-0"}')
        self.denied()
        self.paste.assert_not_called()

    @unittest.skipIf(os.geteuid() == 0, 'helper deliberately refuses root')
    def test_private_uds(self):
        # Replace the selection source before running the listener, even for
        # this process-level test. Never connect to any real compositor.
        code = """
import sys
sys.path.insert(0, sys.argv[1])
import wxclipboard as wx
wx.TRANSPORT = wx.CONFIG = sys.argv[2]
wx._selection = lambda: bytes.fromhex(sys.argv[3])
wx.main()
"""
        path = self.config / 'clipboard.sock'
        with subprocess.Popen([sys.executable, '-I', '-B', '-c', code, str(SCRIPT.parent),
                               str(self.config), PATH.hex()]) as proc:
            try:
                for _ in range(100):
                    if path.exists() or proc.poll() is not None:
                        break
                    time.sleep(.02)
                self.assertEqual(stat.S_IMODE(path.lstat().st_mode), 0o600)
                with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
                    conn.connect(str(path))
                    self.assertTrue(exchange(conn, request()).endswith(BODY))
            finally:
                proc.terminate()


class TestReader(unittest.TestCase):
    def test_bounded_wl_paste(self):
        for response in (b'ok', b'x' * 257, None):
            with self.subTest(response=response), patch.object(wx.subprocess, 'Popen') as popen, \
                    patch.object(wx, 'MAX_SELECTION', 256):
                proc = popen.return_value.__enter__.return_value
                proc.wait.return_value = 0
                proc.poll.return_value = None
                reader, writer = os.pipe()
                with os.fdopen(reader, 'rb') as proc.stdout, os.fdopen(writer, 'wb') as target:
                    if response is not None:
                        target.write(response)
                        target.close()
                    if response == b'ok':
                        self.assertEqual(wx._paste({}, ['--list-types'], time.monotonic()+1), b'ok')
                    else:
                        with self.assertRaises(TimeoutError if response is None else ValueError):
                            wx._paste({}, ['--list-types'], time.monotonic()+.05)
                        proc.kill.assert_called_once()
                self.assertEqual(popen.call_args.args[0], ['/usr/bin/wl-paste', '--list-types'])


if __name__ == '__main__':
    unittest.main()
