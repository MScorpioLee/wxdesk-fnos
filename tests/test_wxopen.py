"""Synthetic attachments and private Unix peers only. No GUI, clipboard or Docker."""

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

CMD = Path(__file__).resolve().parents[1] / 'fpk/cmd'
sys.path.insert(0, str(CMD))
import wxclipboard
import wxopen as wx
sys.path.pop(0)

ROOT = b'/config/xwechat_files/wxid_sample/msg/'
PATH = ROOT + 'file/2026-12/演示 e\u0301 +#%.pdf'.encode()
URI = ('file://' + quote_from_bytes(PATH)).encode()
BODY = b'fixture bytes\x00' * 22000


def query(conn, path='/event', method='GET', host='localhost', extra=''):
    with conn:
        conn.settimeout(4)
        request = f'{method} {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n{extra}\r\n'
        conn.sendall(request.encode())
        conn.shutdown(socket.SHUT_WR)
        data = bytearray()
        while True:
            chunk = conn.recv(65536)
            if not chunk:
                break
            data.extend(chunk)
        head, body = bytes(data).split(b'\r\n\r\n', 1)
        return int(head.split()[1]), head, body


class OpenTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory(dir='/tmp')
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.file = self.make(PATH)
        self.events = wx.Events()
        for attr, module, value in (('CONFIG', wxclipboard, str(self.root)),
                                    ('files', wx, wxclipboard),
                                    ('SUBMIT', wx, str(self.root / 'notify.sock')),
                                    ('SOCKET', wx, str(self.root / 'open.sock'))):
            change = patch.object(module, attr, value)
            change.start()
            self.addCleanup(change.stop)

    def make(self, path, body=BODY):
        file = self.root / path.removeprefix(b'/config/').decode()
        file.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        file.write_bytes(body)
        return file

    def get(self, *args, **kwargs):
        client, server = socket.socketpair()
        thread = threading.Thread(target=wx._worker,
                                  args=(server, wx._read, self.events, threading.Semaphore(0)))
        thread.start()
        try:
            return query(client, *args, **kwargs)
        finally:
            thread.join(3)
            self.assertFalse(thread.is_alive())

    def event(self):
        status, headers, data = self.get()
        self.assertEqual(status, 200)
        self.assertIn(b'Content-Type: application/json', headers)
        self.assertIn(b'Content-Length: %d' % len(data), headers)
        return json.loads(data)

    def test_repeated_events_and_expiration(self):
        self.assertEqual(self.get()[::2], (204, b''))
        with patch.object(wx.time, 'monotonic', return_value=100) as clock, \
                patch.object(wx.time, 'time_ns', return_value=1234567890123456789):
            self.events.add(URI)
            event = self.event()
            self.assertRegex(event['id'], '^[0-9a-f]{32}$')
            self.assertEqual(event, dict(id=event['id'], uri=URI.decode(), size=len(BODY), at=1234567890123))
            clock.return_value = 107.99
            self.assertEqual(self.event(), event)
            clock.return_value = 108
            self.assertEqual(self.get()[::2], (204, b''))
            self.events.add(PATH)
            self.assertNotEqual(event['id'], self.event()['id'])
            clock.return_value = 219.9
            url = '/file/' + event['id']
            status, headers, data = self.get(url)
            self.assertEqual(status, 200)
            self.assertIn(b'Content-Length: %d' % len(BODY), headers)
            self.assertIn(b'Content-Type: application/octet-stream', headers)
            self.assertEqual(data, BODY)
            clock.return_value = 220
            self.assertEqual(self.get(url)[::2], (404, b''))

    def test_multiple_valid_selections_keep_separate_file_ids(self):
        self.events.add(PATH)
        first = self.event()
        for suffix in (b'video/2026-01/test.mp4', b'file/sample.DOCX', b'file/archive.zip'):
            self.make(ROOT + suffix, suffix)
            self.events.add(ROOT + suffix)
            second = self.event()
            self.assertNotEqual(first['id'], second['id'])
            self.assertEqual(self.get('/file/' + second['id'])[2], suffix)
        self.assertEqual(self.get('/file/' + first['id'])[2], BODY)

    def test_http_routes_cannot_publish_or_name_files(self):
        self.events.add(PATH)
        event = self.event()
        for args in (dict(method='POST'), dict(host='elsewhere'), dict(extra='Host: localhost\r\n'),
                     dict(extra='Transfer-Encoding: chunked\r\n'), dict(extra='Content-Length: 20\r\n'),
                     dict(path='/event?path=/file'), dict(path='/file/' + PATH.decode()),
                     dict(path='/file/' + 'A' * 32), dict(path='/file/' + event['id'] + '/foo')):
            with self.subTest(**args):
                self.assertEqual(self.get(**args)[::2], (403, b''))
        self.assertEqual(self.event(), event)
        self.assertEqual(self.get('/file/' + '0' * 32)[::2], (404, b''))

    def test_no_launchers_urls_hidden_or_privileged_files(self):
        for filename, body in ((b'x.desktop', b'Exec=evil'), (b'x.sh', b'echo no'),
                               (b'note.exe', b'fake'), (b'account.db.pdf', b'x'),
                               (b'.hidden.pdf', b'x'), (b'id_rsa.txt', b'key'),
                               (b'copy.txt', b'SQLite format 3\x00'),
                               (b'data.txt', b'-----BEGIN OPENSSH PRIVATE KEY-----')):
            path = ROOT + b'file/' + filename
            self.make(path, body)
            with self.subTest(filename=filename), self.assertRaises(ValueError):
                self.events.add(path)
        for path in (b'https://site/test.pdf', b'file://remote/test.pdf', b'--help',
                     b'file:///config/xwechat_files/a?x=.pdf', b'/etc/secret.txt',
                     ROOT + b'file/../x.pdf', ROOT + b'file/%00/a.pdf', ROOT + b'file/bad\x00.pdf'):
            with self.subTest(path=path), self.assertRaises(ValueError):
                self.events.add(path)
        with patch.object(wxclipboard, 'MAX_FILE', len(BODY)-1), self.assertRaises(ValueError):
            self.events.add(PATH)
        self.assertIsNone(self.events.get())

    def test_invalidates_replacement_and_hardlink(self):
        self.events.add(PATH)
        first = self.event()['id']
        other = self.root / 'other'
        self.file.rename(other)
        self.file.symlink_to(other)
        self.assertEqual(self.get()[::2], (204, b''))
        self.assertEqual(self.get('/file/' + first)[::2], (404, b''))
        self.file.unlink()
        self.file.write_bytes(BODY)
        self.assertEqual(self.get('/file/' + first)[::2], (404, b''))
        self.events.add(PATH)
        second = self.event()['id']
        os.link(self.file, self.root / 'copy')
        self.assertEqual(self.get('/file/' + second)[::2], (404, b''))
        with self.assertRaises(ValueError):
            self.events.add(PATH)

    def test_rejects_edited_files_and_changed_parent(self):
        self.events.add(PATH)
        key = self.event()['id']
        self.file.write_bytes(b'edited')
        self.assertEqual(self.get('/file/' + key)[::2], (404, b''))
        self.events.add(PATH)
        key = self.event()['id']
        self.file.parent.rename(self.root / 'moved')
        self.file.parent.symlink_to(self.root / 'moved')
        self.assertEqual(self.get('/file/' + key)[::2], (404, b''))

    def test_cli_does_not_accept_switches_or_run_as_root(self):
        with patch.object(wx, '_notify') as notify:
            for args in (['--open'], ['--serve'], ['--open', PATH.decode(), 'extra']):
                self.assertEqual(wx.main(args), 1)
            with patch.object(wx.os, 'geteuid', return_value=0):
                self.assertEqual(wx.main([]), 1)
                self.assertEqual(wx.main(['--open', PATH.decode()]), 1)
            notify.assert_not_called()

    def test_entrypoint_uses_hardened_order_and_single_local_argument(self):
        script = (CMD / 'weixin-start.sh').read_text()
        self.assertIn('init-wxdesk-open/dependencies.d/init-selkies-config', script)
        self.assertIn('init-video/dependencies.d/init-wxdesk-open', script)
        self.assertIn('/opt/wxdesk-open-bin/xdg-open /usr/bin/xdg-open', script)
        self.assertIn('/usr/bin/python3 -I -S -B /opt/wxdesk-open.py --open "$@"', script)
        self.assertIn('Exec=/opt/wxdesk-open-bin/xdg-open %%f', script)
        self.assertNotIn('x-scheme-handler', script)
        self.assertNotIn('DISABLE_OPEN_TOOLS=false', script)
        self.assertIn('wxopen.py', (CMD / 'main').read_text())

    @unittest.skipIf(os.geteuid() == 0, 'the service refuses root')
    def test_private_submission_and_http_sockets_end_to_end(self):
        code = """
import sys
sys.path.insert(0, sys.argv[1])
import wxclipboard, wxopen
wxopen.files = wxclipboard
wxclipboard.CONFIG, wxopen.SOCKET, wxopen.SUBMIT = sys.argv[2:]
wxopen.serve()
"""
        with subprocess.Popen([sys.executable, '-I', '-S', '-B', '-c', code,
                               str(CMD), str(self.root), wx.SOCKET, wx.SUBMIT]) as proc:
            try:
                for _ in range(100):
                    if os.path.exists(wx.SOCKET) or proc.poll() is not None:
                        break
                    time.sleep(.02)
                for path in (wx.SOCKET, wx.SUBMIT):
                    self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o600)
                self.assertEqual(wx.main(['--open', URI.decode()]), 0)
                self.assertEqual(wx.main(['--open', PATH.decode() + '.missing.txt']), 1)
                with socket.socket(socket.AF_UNIX) as peer:
                    peer.connect(wx.SOCKET)
                    event = json.loads(query(peer)[2])
                self.assertEqual(event['uri'], URI.decode())
                with socket.socket(socket.AF_UNIX) as peer:
                    peer.connect(wx.SOCKET)
                    self.assertEqual(query(peer, '/file/' + event['id'])[2], BODY)
            finally:
                proc.terminate()


if __name__ == '__main__':
    unittest.main()
