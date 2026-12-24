"""No Docker access. Only temporary app-owned directories and an in-memory engine."""
import io
import json
import os
from pathlib import Path
import socket
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'fpk' / 'cmd'))
import wxengine as engine
import wximage
sys.path.pop(0)

IMAGE = 'sha256:' + '1' * 64
CONTAINER = '2' * 64


class FakeEngine:
    def __init__(self):
        self.history = []
        self.info = None

    def connect(self, timeout):
        connection = Mock()
        def request(method, path, body=None, headers=None):
            self.history.append((method, path, body))
            response = io.BytesIO()
            if path == engine.PREFIX + engine.NAME + '/json':
                response.status = 200 if self.info else 404
                response.write(json.dumps(self.info or {}).encode())
            elif path.startswith('/v1.41/images/'):
                assert method == 'GET'
                response.status = 200
                response.write(json.dumps(dict(RepoDigests=[wximage.IMAGE], Id=IMAGE, Os='linux',
                                               Architecture=wximage._ARCHES[wximage.platform.machine().lower()])).encode())
            elif path == engine.PREFIX + 'create?name=' + engine.NAME:
                assert method == 'POST'
                response.status = 201
                response.write(json.dumps({'Id':CONTAINER}).encode())
            else:
                assert path.startswith(engine.PREFIX + CONTAINER)
                response.status = 204
            response.seek(0)
            connection.getresponse.return_value = response
        connection.request = request
        return connection


class RuntimeTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.var = Path(temp.name).resolve()
        self.share = self.var / 'share'
        self.home = self.var / 'profile/home'
        for sub in ('internal','mounts','transport','profile','profile/home','share'):
            (self.var / sub).mkdir(mode=0o700)
        (self.var / 'mounts/profile').symlink_to(self.home)
        (self.var / 'mounts/exchange').symlink_to(self.share)
        self.uid = os.getuid()
        self.lease = self.var / 'internal/mounts.ready'
        ids = [engine.checked_dir(p,self.uid) for p in (self.home,self.share)]
        self.lease.write_text(str(int(time.time())) + ' ' + ' '.join(ids))
        self.api = FakeEngine()

    def test_storage_lease_validated_before_any_pull(self):
        for stamp in ('0 2:4 1:2','invalid',str(int(time.time()))+' 0:0 0:0'):
            self.lease.write_text(stamp)
            with self.assertRaises(engine.ImageError):
                engine.launch(self.api.connect, Mock(), lambda:False, self.var, self.share, self.uid)
        self.assertEqual(self.api.history, [])

    def test_fresh_layout_leaves(self):
        home = self.var / '微信工作台资料/home'
        box = self.var / '微信工作台收发'
        home.parent.mkdir(mode=0o700)
        home.mkdir(mode=0o700)
        box.mkdir(mode=0o700)
        for key, dest in [('profile',home),('exchange',box)]:
            link = self.var / 'mounts' / key
            link.unlink()
            link.symlink_to(dest)
        ids = [engine.checked_dir(p,self.uid) for p in (home,box)]
        self.lease.write_text(str(int(time.time())) + ' ' + ' '.join(ids))
        with patch.object(engine,'allowed_volume',return_value=True):
            self.assertEqual(engine.mount_sources(self.var,self.share,self.uid),(home,box))
        self.assertTrue(engine.allowed_volume(Path('/vol1/1000/files/微信工作台收发')))
        self.assertFalse(engine.allowed_volume(Path('/vol1/@appshare/a/b')))

    def test_foreign_container_left_alone(self):
        self.api.info = {'Name':'/'+engine.NAME,'Id':CONTAINER,'Config':{'Labels':{}}}
        with self.assertRaises(engine.ImageError):
            engine.launch(self.api.connect, Mock(), lambda:False, self.var, self.share, self.uid)
        self.assertEqual([m for m,_,_ in self.api.history],['GET'])

    def test_cached_desktop_minimal_mounts_and_shutdown(self):
        key = engine.launch(self.api.connect, Mock(), lambda:False, self.var, self.share, self.uid)
        self.assertEqual(key,CONTAINER)
        self.assertEqual([m for m,_,_ in self.api.history],['GET','GET','POST','POST'])
        spec = json.loads(self.api.history[2][2])
        self.assertEqual(spec['Image'],IMAGE)
        self.assertIn('SELKIES_ENABLE_SHARING=true',spec['Env'])
        self.assertNotIn('docker.sock',str(spec))
        self.assertNotIn('TRIM_API_TOKEN',str(spec))
        host = spec['HostConfig']
        self.assertFalse(host.get('Privileged'))
        self.assertFalse(host.get('PortBindings'))
        self.assertEqual({m['Target'] for m in host['Mounts'] if not m['ReadOnly']},
                         {'/wxdesk-transport','/config','/exchange'})
        engine.retire(self.api.connect,key)
        self.assertEqual([m for m,_,_ in self.api.history[-2:]],['POST','DELETE'])

    def test_private_channel_stays_idle_until_requested(self):
        with engine.closing_pair() as pair:
            child = Mock()
            child.poll.return_value = None
            parent,client = pair
            client.settimeout(3)
            thread = threading.Thread(target=engine.supervise,
                args=(parent,child,self.var,self.share,self.uid,self.api.connect),daemon=True)
            thread.start()
            self.assertEqual(self.api.history,[])
            client.sendall(b'install\n')
            with client.makefile('rb') as stream:
                messages = [json.loads(stream.readline()) for _ in range(3)]
                self.assertTrue(messages[-1]['started'])
            client.shutdown(socket.SHUT_WR)
            thread.join(4)
            self.assertFalse(thread.is_alive())
            self.assertEqual(self.api.history[-1][:2], ('DELETE',engine.PREFIX+CONTAINER))

    def test_no_container_resources_declared_at_install(self):
        cfg = json.loads((engine.CMD.parent / 'config/resource').read_text())
        self.assertNotIn('docker-project',cfg)
        self.assertFalse((engine.CMD.parent / 'app/docker/docker-compose.yaml').exists())
        for file in ['install_init','install_callback']:
            text = (engine.CMD / file).read_text()
            self.assertNotIn('docker pull', text)
            self.assertNotIn('docker.sock', text)
