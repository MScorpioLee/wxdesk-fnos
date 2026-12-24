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

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'fpk' / 'cmd'))
import wxengine as engine
import wximage
sys.path.pop(0)

IMAGE = 'sha256:' + '1' * 64
CONTAINER = '2' * 64
CLIPBOARD_LABEL = 'org.wxdesk.clipboard'
CLIPBOARD_TARGET = '/opt/wxdesk-clipboard.py'
OPEN_LABEL = 'org.wxdesk.open'
OPEN_TARGET = '/opt/wxdesk-open.py'


class FakeEngine:
    def __init__(self):
        self.history = []
        self.containers = {}
        self.stats = {}
        self.blocked_probe = threading.Event()
        self.lock = threading.Lock()
        self.on_stop = lambda _: None
        self.serial = 0

    def connect(self, timeout):
        connection = Mock()
        def request(method, path, body=None, headers=None):
            with self.lock:
                self.history.append((method, path, body))
                response = io.BytesIO()
                if path.startswith('/v1.41/images/'):
                    assert method == 'GET'
                    response.status = 200
                    data = dict(RepoDigests=[wximage.IMAGE], Id=IMAGE, Os='linux',
                                Architecture=wximage._ARCHES[wximage.platform.machine().lower()])
                else:
                    assert path.startswith(engine.PREFIX)
                    endpoint = path[len(engine.PREFIX):]
                    if endpoint.startswith('create?name='):
                        name = endpoint.split('=')[1]
                        assert method == 'POST' and name not in self.containers
                        key = CONTAINER if not self.serial else f'{self.serial:064x}'
                        self.serial += 1
                        spec = json.loads(body)
                        self.containers[name] = {
                            'Name': '/' + name, 'Id': key, 'State': {'Running': False},
                            'Config': {'Labels': spec['Labels']}, 'HostConfig': spec['HostConfig'],
                        }
                        response.status, data = 201, {'Id': key}
                    else:
                        key = endpoint.split('/')[0]
                        found = next(((name, info) for name, info in self.containers.items()
                                      if key in (name, info['Id'])), None)
                        if method == 'GET' and endpoint.endswith('/stats?stream=false&one-shot=true'):
                            assert found and key == found[1]['Id']
                            assert found[1]['State']['Running']
                            response.status, data = self.stats.get(found[0], (500, {}))
                            if isinstance(data, Exception):
                                raise data
                        elif method == 'GET':
                            assert endpoint.endswith('/json')
                            response.status, data = (200, found[1]) if found else (404, {})
                            if self.blocked_probe.is_set() and data.get('State', {}).get('Running'):
                                response.status, data = 503, {}
                                self.blocked_probe.clear()
                        else:
                            assert found and key == found[1]['Id']
                            name, info = found
                            response.status, data = 204, {}
                            if method == 'DELETE':
                                assert not info['State']['Running']
                                del self.containers[name]
                            elif endpoint.endswith('/start'):
                                info['State']['Running'] = True
                                info['Mounts'] = [
                                    dict(Type='bind', Source=m['Source'], Destination=m['Target'], RW=not m['ReadOnly'])
                                    for m in info['HostConfig']['Mounts']]
                            else:
                                assert endpoint.endswith('/stop?t=40')
                                info['State']['Running'] = False
                response.write(json.dumps(data).encode())
                response.seek(0)
                connection.getresponse.return_value = response
            if path.endswith('/stop?t=40'):
                self.on_stop(key)
        connection.request = request
        return connection


class GatewayGroupTest(unittest.TestCase):
    def test_preserves_only_existing_fnos_api_membership(self):
        user = Mock(pw_name='docker-wxdesk', pw_gid=1500)
        with patch.object(engine.grp, 'getgrnam', return_value=Mock(gr_gid=2500)) as lookup, \
             patch.object(os, 'getgrouplist', return_value=[0, 1500, 2500, 3100]) as groups:
            self.assertEqual(engine.gateway_groups(user), '--groups=2500')
            lookup.assert_called_once_with('TrimApiUsers')
            groups.assert_called_once_with('docker-wxdesk', 1500)

    def test_never_grants_unassigned_or_privileged_groups(self):
        user = Mock(pw_name='docker-wxdesk', pw_gid=1500)
        with patch.object(engine.grp, 'getgrnam') as lookup, \
             patch.object(os, 'getgrouplist', return_value=[0, 1500, 3100]):
            for gid in (0, 1500, 2500):
                lookup.return_value = Mock(gr_gid=gid)
                self.assertEqual(engine.gateway_groups(user), '--clear-groups')
            lookup.side_effect = KeyError()
            self.assertEqual(engine.gateway_groups(user), '--clear-groups')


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
        self.lease.chmod(0o600)
        self.credentials(self.var, '1')
        self.api = FakeEngine()

    def credentials(self, root, profile):
        for key, value in [('uid', str(self.uid)), ('gid', str(os.getgid())), ('password', f'{int(profile):064x}')]:
            file = root / 'internal' / key
            file.write_text(value)
            file.chmod(0o600)

    def extra(self, profile, legacy=False, other=None):
        root = self.var / 'accounts' / profile
        root.parent.mkdir(mode=0o700, exist_ok=True)
        root.mkdir(mode=0o700)
        for item in ('internal', 'mounts', 'transport'):
            (root / item).mkdir(mode=0o700)
        self.credentials(root, profile)
        if legacy:
            home, box = root / 'profile/home', self.share
            home.mkdir(mode=0o700, parents=True)
        elif other:
            home, box = [(other / 'mounts' / key).resolve() for key in ('profile', 'exchange')]
        else:
            folders = self.var / ('storage' + profile)
            folders.mkdir(mode=0o700)
            home = folders / '微信工作台资料/home'
            box = folders / '微信工作台收发'
            for item in (home.parent, home, box):
                item.mkdir(mode=0o700)
        (root / 'mounts/profile').symlink_to(home)
        (root / 'mounts/exchange').symlink_to(box)
        lease = root / 'internal/mounts.ready'
        ids = [engine.checked_dir(p, self.uid) for p in (home, box)]
        lease.write_text(str(int(time.time())) + ' ' + ' '.join(ids) + '\n')
        lease.chmod(0o600)
        return root

    def supervisor(self):
        pair = engine.closing_pair()
        parent, client = pair.__enter__()
        self.addCleanup(pair.__exit__, None, None, None)
        child = Mock()
        child.poll.return_value = None
        client.settimeout(3)
        stream = client.makefile('rb')
        self.addCleanup(stream.close)
        thread = threading.Thread(target=engine.supervise,
            args=(parent, child, self.var, self.share, self.uid, self.api.connect), daemon=True)
        thread.start()

        def close():
            if thread.is_alive():
                client.shutdown(socket.SHUT_WR)
                thread.join(4)
            self.assertFalse(thread.is_alive())

        def until(check):
            for _ in range(50):
                message = json.loads(stream.readline())
                if check(message):
                    return message
            self.fail('Supervisor stopped reporting')

        self.addCleanup(close)
        return client.sendall, until, close

    def test_storage_lease_validated_before_any_pull(self):
        for stamp in ('0 2:4 1:2','invalid',str(int(time.time()))+' 0:0 0:0'):
            self.lease.write_text(stamp)
            with self.assertRaises(engine.ImageError):
                engine.launch(self.api.connect, Mock(), lambda:False, self.var, self.share, self.uid)
        self.assertEqual(self.api.history, [])

    def test_source_allowlist_precedes_engine_access_and_subscription(self):
        shared = engine.SharedImage(self.api.connect)
        for bad in ('', 'AUTO', 'hub ', 'ghcr\npause', 'system 2', 'https://other.invalid',
                    'ghcr.io', 'other', None, 1, ['hub'], {}):
            with self.subTest(source=bad):
                with self.assertRaises(engine.ImageError):
                    engine.launch(self.api.connect, Mock(), lambda: False, self.var, self.share, self.uid,
                                  source=bad)
                with self.assertRaises(engine.ImageError):
                    shared.get(Mock(), lambda: False, bad)
                with self.assertRaises(engine.ImageError):
                    engine.Pull(self.api.connect, bad)
        self.assertIsNone(shared.active)
        self.assertEqual(self.api.history, [])

    def test_direct_launch_preserves_auto_call_and_forwards_manual_source_only(self):
        for source in ('auto', 'ghcr', 'hub', 'system'):
            with self.subTest(source=source), patch.object(engine, 'ensure_image', return_value=IMAGE) as download:
                publish, stopping = Mock(), lambda: False
                owner = engine.launch(self.api.connect, publish, stopping, self.var, self.share, self.uid,
                                      source=source)
                args = () if source == 'auto' else (source,)
                download.assert_called_once_with(self.api.connect, publish, stopping, *args)
                engine.retire(self.api.connect, owner)

    def test_supervisor_only_routes_fixed_sources_and_keeps_automatic_restarts_compatible(self):
        self.extra('2')
        with patch.object(engine, 'allowed_volume', return_value=True), patch.object(
                engine, 'ensure_image', return_value=IMAGE) as download:
            send, until, close = self.supervisor()
            send(b'install untrusted\ninstall 01 hub\ninstall ghcr 2\ninstall GHCR\n'
                 b'install hub extra\ninstall 2 https://other.invalid\ninstall g')
            send(b'hcr\n')
            self.assertEqual(until(lambda m: m.get('started'))['profileId'], '1')
            self.assertEqual(download.call_args.args[3:], ('ghcr',))
            send(b'pause hub\npause 1 ghcr\ninstall 2 hub\n')
            self.assertEqual(until(lambda m: m.get('started'))['profileId'], '2')
            self.assertEqual(download.call_args.args[3:], ('hub',))
            send(b'pause 2\ninstall 2 system\n')
            self.assertEqual(until(lambda m: m.get('started'))['profileId'], '2')
            self.assertEqual(download.call_args.args[3:], ('system',))
            send(b'pause 2\ninstall 2\n')
            self.assertEqual(until(lambda m: m.get('started'))['profileId'], '2')
            self.assertEqual(len(download.call_args.args), 3)
            self.assertEqual(download.call_count, 4)
            self.assertTrue(self.api.containers[engine.NAME]['State']['Running'])
            close()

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
        self.api.containers[engine.NAME] = {'Name':'/'+engine.NAME,'Id':CONTAINER,'Config':{'Labels':{}}}
        with self.assertRaises(engine.ImageError):
            engine.launch(self.api.connect, Mock(), lambda:False, self.var, self.share, self.uid)
        self.assertEqual([m for m,_,_ in self.api.history],['GET'])

    def test_cached_desktop_minimal_mounts_and_shutdown(self):
        key = engine.launch(self.api.connect, Mock(), lambda:False, self.var, self.share, self.uid)
        self.assertEqual(key.key,CONTAINER)
        self.assertEqual([m for m,_,_ in self.api.history],['GET','GET','POST','GET','POST'])
        spec = json.loads(self.api.history[2][2])
        self.assertEqual(spec['Image'],IMAGE)
        self.assertIn('SELKIES_ENABLE_SHARING=true',spec['Env'])
        self.assertIn('SELKIES_FRAMERATE=24,8-30',spec['Env'])
        self.assertIn('SELKIES_ENABLE_RESIZE=true',spec['Env'])
        self.assertIn('SELKIES_WM_MAXIMIZE=true|locked',spec['Env'])
        self.assertIn('SELKIES_DESKTOP=false|locked',spec['Env'])
        self.assertIn('SELKIES_VIDEO_CRF=19,15-35',spec['Env'])
        self.assertIn('SELKIES_VIDEO_PAINTOVER_CRF=14,10-23',spec['Env'])
        self.assertFalse(any(v.startswith(('SELKIES_MANUAL_', 'SELKIES_SCALING_DPI=', 'NO_FULL=')) for v in spec['Env']))
        self.assertIn('SELKIES_AUDIO_ON_START=false',spec['Env'])
        self.assertNotIn('docker.sock',str(spec))
        self.assertNotIn('TRIM_API_TOKEN',str(spec))
        host = spec['HostConfig']
        self.assertFalse(host.get('Privileged'))
        self.assertFalse(host.get('PortBindings'))
        self.assertEqual(spec['Labels'][CLIPBOARD_LABEL], '1')
        self.assertEqual([m for m in host['Mounts'] if m['Target'] == CLIPBOARD_TARGET],
                         [dict(Type='bind', Source=str(engine.CMD / 'wxclipboard.py'),
                               Target=CLIPBOARD_TARGET, ReadOnly=True)])
        self.assertIn('HARDEN_DESKTOP=true', spec['Env'])
        self.assertIn('DISABLE_OPEN_TOOLS=true', spec['Env'])
        self.assertEqual(spec['Labels'][OPEN_LABEL], '1')
        self.assertEqual([m for m in host['Mounts'] if m['Target'] == OPEN_TARGET],
                         [dict(Type='bind', Source=str(engine.CMD / 'wxopen.py'),
                               Target=OPEN_TARGET, ReadOnly=True)])
        self.assertEqual({m['Target'] for m in host['Mounts'] if not m['ReadOnly']},
                         {'/wxdesk-transport','/config','/exchange'})
        engine.retire(self.api.connect,key)
        self.assertEqual([m for m,_,_ in self.api.history[-4:]],['GET','POST','GET','DELETE'])

    def old_desktop(self, profile='1', running=True, clipboard=False):
        # Only 0.2.11 contains the clipboard helper. Neither old release has open.
        name = engine.container_name(profile)
        mounts = engine.bindings(self.var, self.share, self.uid, profile)
        exclude = {OPEN_TARGET} if clipboard else {OPEN_TARGET, CLIPBOARD_TARGET}
        spec = engine.desktop(IMAGE, [m for m in mounts if m[1] not in exclude], profile)
        del spec['Labels'][OPEN_LABEL]
        if not clipboard:
            del spec['Labels'][CLIPBOARD_LABEL]
        old = engine.call(self.api.connect, 'POST', 'create?name=' + name, spec, ok=(201,))
        if running:
            engine.call(self.api.connect, 'POST', old['Id'] + '/start', ok=(204,))
        self.api.history.clear()
        return self.api.containers[name]

    def test_upgrade_0210_and_0211_retires_only_matching_desktop_and_preserves_data_mounts(self):
        self.extra('2')
        with patch.object(engine, 'allowed_volume', return_value=True):
            for profile, running, clipboard in (('1', True, False), ('2', False, False),
                                                ('1', False, True), ('2', True, True)):
                with self.subTest(profile=profile, running=running, clipboard=clipboard):
                    # A never-started container has only HostConfig.Mounts.
                    old = self.old_desktop(profile, running, clipboard)
                    name = engine.container_name(profile)
                    mounts = engine.bindings(self.var, self.share, self.uid, profile)
                    with self.assertRaises(engine.ImageError):
                        engine.managed(self.api.connect, profile, mounts, old['Id'])
                    owner = engine.launch(self.api.connect, Mock(), lambda: False,
                                          self.var, self.share, self.uid, profile)
                    self.assertNotEqual(owner.key, old['Id'])
                    self.assertEqual([(m, path) for m, path, _ in self.api.history if m != 'GET'], [
                        ('POST', engine.PREFIX + old['Id'] + '/stop?t=40'),
                        ('DELETE', engine.PREFIX + old['Id']),
                        ('POST', engine.PREFIX + 'create?name=' + name),
                        ('POST', engine.PREFIX + owner.key + '/start'),
                    ])
                    current = self.api.containers[name]
                    self.assertTrue(current['State']['Running'])
                    self.assertEqual(current['Config']['Labels'][CLIPBOARD_LABEL], '1')
                    self.assertEqual(current['Config']['Labels'][OPEN_LABEL], '1')
                    added = {OPEN_TARGET} if clipboard else {OPEN_TARGET, CLIPBOARD_TARGET}
                    self.assertEqual([m for m in current['HostConfig']['Mounts']
                                      if m['Target'] not in added], old['HostConfig']['Mounts'])
                    helper = [m for m in current['Mounts'] if m['Destination'] == CLIPBOARD_TARGET]
                    self.assertEqual(helper, [dict(Type='bind', Source=str(engine.CMD / 'wxclipboard.py'),
                                                   Destination=CLIPBOARD_TARGET, RW=False)])
                    engine.retire(self.api.connect, owner)

    def test_inconsistent_open_and_clipboard_labels_never_allow_retirement(self):
        old = self.old_desktop(clipboard=True)
        labels = old['Config']['Labels']
        # Missing the new helper while claiming to include it, missing the label
        # of an actual bind, or an unsupported schema version are all refused.
        for changes in ({OPEN_LABEL: '1'}, {OPEN_LABEL: ''}, {CLIPBOARD_LABEL: '0'},
                        {CLIPBOARD_LABEL: '1', OPEN_LABEL: '2'}, {}):
            with self.subTest(changes=changes), patch.dict(labels, changes):
                if not changes:
                    del labels[CLIPBOARD_LABEL]
                with self.assertRaises(engine.ImageError):
                    engine.launch(self.api.connect, Mock(), lambda: False, self.var, self.share, self.uid)
        self.assertTrue(old['State']['Running'])
        self.assertTrue(all(method == 'GET' for method, _, _ in self.api.history))

    def test_legacy_exception_never_allows_another_missing_mount(self):
        old = self.old_desktop()
        for missing in old['Mounts']:
            kept = [m for m in old['Mounts'] if m is not missing]
            with self.subTest(missing=missing['Destination']), patch.dict(old, Mounts=kept):
                with self.assertRaises(engine.ImageError):
                    engine.launch(self.api.connect, Mock(), lambda: False, self.var, self.share, self.uid)
        # The same missing helper on a labelled new desktop must fail closed.
        old['Config']['Labels'][CLIPBOARD_LABEL] = '1'
        with self.assertRaises(engine.ImageError):
            engine.launch(self.api.connect, Mock(), lambda: False, self.var, self.share, self.uid)
        self.assertTrue(old['State']['Running'])
        self.assertTrue(all(method == 'GET' for method, _, _ in self.api.history))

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

    def test_strict_profile_numbers_and_private_mounts(self):
        for bad in ('0', '01', '100', '2/', '１２', '..', 2, None):
            with self.subTest(profile=bad), self.assertRaises(engine.ImageError):
                engine.container_name(bad)
        self.assertEqual(engine.container_name('99'), 'wxdesk-weixin-99')
        self.extra('2', legacy=True)
        with self.assertRaises(engine.ImageError):
            engine.mount_sources(self.var, self.share, self.uid, '2')
        root = self.extra('3')
        secret = root / 'internal/password'
        secret.unlink()
        secret.symlink_to(self.var / 'internal/password')
        with patch.object(engine, 'allowed_volume', return_value=True), self.assertRaises(engine.ImageError):
            engine.launch(self.api.connect, Mock(), lambda: False, self.var, self.share, self.uid, '3')
        self.assertFalse(self.api.history)

    def test_foreign_name_label_id_or_mount_is_never_stopped(self):
        owner = engine.launch(self.api.connect, Mock(), lambda: False, self.var, self.share, self.uid)
        info = self.api.containers[engine.NAME]
        mounts = {m['Destination']: m for m in info['Mounts']}
        for item, field, value in (
            (info, 'Name', '/wxdesk-weixin-2'), (info, 'Id', 'invalid'),
            (info['Config']['Labels'], engine.PROFILE, '2'),
            (info['Config']['Labels'], engine.LABEL, '0'),
            (mounts['/run-wxdesk'], 'Source', str(self.var / 'accounts/2/internal')),
            (mounts['/config'], 'Source', '/other/home'),
            (mounts['/opt/wxdesk-mounts.sh'], 'RW', True),
            (mounts[CLIPBOARD_TARGET], 'Source', '/other/wxclipboard.py'),
            (mounts[CLIPBOARD_TARGET], 'RW', True),
            (mounts[OPEN_TARGET], 'Source', '/other/wxopen.py'),
            (mounts[OPEN_TARGET], 'RW', True),
        ):
            with self.subTest(field=field), patch.dict(item, {field: value}):
                self.api.history.clear()
                with self.assertRaises(engine.ImageError):
                    engine.launch(self.api.connect, Mock(), lambda: False, self.var, self.share, self.uid)
                if field == 'Id':
                    engine.retire(self.api.connect, owner)  # old ID no longer exists
                else:
                    with self.assertRaises(engine.ImageError):
                        engine.retire(self.api.connect, owner)
                self.assertEqual([m for m, _, _ in self.api.history], ['GET', 'GET'])
        # The original 0.2.4 primary instance had neither profile nor helper.
        del info['Config']['Labels'][engine.PROFILE]
        del info['Config']['Labels'][CLIPBOARD_LABEL]
        del info['Config']['Labels'][OPEN_LABEL]
        info['Mounts'].remove(mounts[CLIPBOARD_TARGET])
        info['Mounts'].remove(mounts[OPEN_TARGET])
        engine.retire(self.api.connect, owner)
        self.assertFalse(self.api.containers)

    def test_extra_requires_explicit_label_and_does_not_remove_renamed_container(self):
        self.extra('2')
        name = engine.container_name('2')
        with patch.object(engine, 'allowed_volume', return_value=True):
            owner = engine.launch(self.api.connect, Mock(), lambda: False, self.var, self.share, self.uid, '2')
        info = self.api.containers[name]
        del info['Config']['Labels'][engine.PROFILE]
        with self.assertRaises(engine.ImageError):
            engine.retire(self.api.connect, owner)
        self.assertTrue(info['State']['Running'])
        info['Config']['Labels'][engine.PROFILE] = '2'
        self.api.on_stop = lambda _: info.update(Name='/foreign')
        with self.assertRaises(engine.ImageError):
            engine.retire(self.api.connect, owner)
        self.assertIn(name, self.api.containers)
        self.assertFalse(any(method == 'DELETE' for method, _, _ in self.api.history))

    def test_concurrent_accounts_pause_restart_and_parallel_shutdown(self):
        root = self.extra('2')
        name = engine.container_name('2')
        with patch.object(engine, 'allowed_volume', return_value=True):
            send, until, close = self.supervisor()
            send(b'install\n')
            self.assertEqual(until(lambda m: m.get('started'))['profileId'], '1')
            first = self.api.containers[engine.NAME]
            send(b'invalid\npause 01\ninstall 0\ninstall 002\ninstall 100\n' +
                 b'x' * 2300 + b'pause\ninst')
            send(b'all 2\n')
            self.assertEqual(until(lambda m: m.get('started'))['profileId'], '2')
            second = self.api.containers[name]
            self.assertEqual(set(self.api.containers), {name, engine.NAME})
            self.assertTrue(first['State']['Running'])
            self.assertNotEqual(first['Id'], second['Id'])
            sources = {m['Destination']: m['Source'] for m in second['Mounts']}
            self.assertEqual(sources['/run-wxdesk'], str(root / 'internal'))
            self.assertEqual(sources['/wxdesk-transport'], str(root / 'transport'))
            self.assertNotEqual(sources['/config'], str(self.home))
            self.assertNotEqual(sources['/exchange'], str(self.share))
            send(b'pause 2\ninstall 2\n')
            self.assertEqual(until(lambda m: m.get('started'))['profileId'], '2')
            self.assertFalse(second['State']['Running'])
            self.assertNotEqual(self.api.containers[name]['Id'], second['Id'])
            self.assertTrue(first['State']['Running'])
            self.assertIs(self.api.containers[engine.NAME], first)
            # A serial teardown cannot pass this two-party barrier.
            barrier = threading.Barrier(2, timeout=2)
            self.api.on_stop = lambda _: barrier.wait()
            close()
            self.assertFalse(barrier.broken)
            self.assertFalse(self.api.containers)

    def test_two_subscribers_share_one_pull_and_cancelling_one_does_not_interrupt_it(self):
        self.extra('2')
        release = threading.Event()
        def pull(connect, publish, stopping):
            publish({'phase':'downloading','downloaded':42})
            self.assertTrue(release.wait(3))
            self.assertFalse(stopping())
            return IMAGE
        with patch.object(engine, 'allowed_volume', return_value=True), patch.object(
                engine, 'ensure_image', side_effect=pull) as download:
            send, until, close = self.supervisor()
            send(b'install\n')
            self.assertEqual(until(lambda m: m.get('downloaded') == 42)['profileId'], '1')
            send(b'install 2\n')
            self.assertEqual(until(lambda m: m.get('downloaded') == 42)['profileId'], '2')
            send(b'pause\ninstall 99\n')
            self.assertEqual(until(lambda m: m['phase'] == 'error')['profileId'], '99')
            release.set()
            self.assertEqual(until(lambda m: m.get('started'))['profileId'], '2')
            download.assert_called_once()
            self.assertEqual(list(self.api.containers), [engine.container_name('2')])
            close()

    def test_different_source_requests_share_the_first_active_pull(self):
        self.extra('2')
        release = threading.Event()

        def pull(connect, publish, stopping, source):
            publish({'phase':'downloading', 'downloaded':123})
            if not release.wait(3):
                raise TimeoutError()
            return IMAGE

        with patch.object(engine, 'allowed_volume', return_value=True), patch.object(
                engine, 'ensure_image', side_effect=pull) as download:
            send, until, close = self.supervisor()
            try:
                send(b'install 2 ghcr\n')
                self.assertEqual(until(lambda m: m.get('downloaded') == 123)['profileId'], '2')
                send(b'install hub\n')
                self.assertEqual(until(lambda m: m.get('downloaded') == 123)['profileId'], '1')
            finally:
                release.set()
            self.assertEqual({until(lambda m: m.get('started'))['profileId'] for _ in range(2)}, {'1', '2'})
            download.assert_called_once()
            self.assertEqual(download.call_args.args[3:], ('ghcr',))
            close()

    def test_cross_profile_storage_and_oom_are_isolated(self):
        root = self.extra('2')
        self.extra('3', other=root)
        with patch.object(engine, 'allowed_volume', return_value=True), patch.object(engine, 'PROBE_INTERVAL', 0.05):
            send, until, close = self.supervisor()
            send(b'install 2\n')
            self.assertEqual(until(lambda m: m.get('started'))['profileId'], '2')
            send(b'install 3\n')
            blocked = until(lambda m: m['phase'] == 'error')
            self.assertEqual(blocked['profileId'], '3')
            self.assertIn('独立目录', blocked['message'])
            send(b'install\n')
            self.assertEqual(until(lambda m: m.get('started'))['profileId'], '1')
            second = self.api.containers[engine.container_name('2')]
            second['State'].update(Running=False, OOMKilled=True)
            crash = until(lambda m: m['phase'] == 'error')
            self.assertEqual(crash['profileId'], '2')
            self.assertIn('内存不足', crash['message'])
            self.assertTrue(self.api.containers[engine.NAME]['State']['Running'])
            close()
            self.assertFalse(second['State']['Running'])

    def test_per_account_memory_v1_and_v2_ignore_missing_and_unrelated_stats(self):
        self.extra('2')
        name2 = engine.container_name('2')
        self.api.stats[engine.NAME] = (200, {'memory_stats': {'usage': 800, 'stats': {
            'total_inactive_file': 300, 'inactive_file': 7}}})
        self.api.stats[name2] = (200, {'memory_stats': {'usage': 550, 'stats': {'inactive_file': 150}}})
        with patch.object(engine, 'allowed_volume', return_value=True), patch.object(engine, 'PROBE_INTERVAL', 0.03):
            send, until, close = self.supervisor()
            send(b'install\ninstall 2\n')
            reports = [until(lambda m: m['phase'] == 'usage') for _ in range(2)]
            self.assertCountEqual(reports, [{'phase': 'usage', 'profileId': '1', 'memoryBytes': 500},
                                            {'phase': 'usage', 'profileId': '2', 'memoryBytes': 400}])
            key = self.api.containers[name2]['Id']
            for failure in ((500, {}), (200, TimeoutError()), (200, {}), (200, {'memory_stats': 'bad'}),
                            (200, {'memory_stats': {'usage': 50, 'stats': {'inactive_file': 100}}}),
                            (200, {'id': 'wrong', 'memory_stats': {'usage': 40, 'stats': {'inactive_file': 0}}})):
                self.api.stats[name2] = failure
                self.assertIsNone(engine.memory_bytes(self.api.connect, key))
            self.assertTrue(all(v['State']['Running'] for v in self.api.containers.values()))
            close()

    def test_stats_failure_is_retried_without_restarting_desktop(self):
        self.api.stats[engine.NAME] = (200, TimeoutError())
        with patch.object(engine, 'PROBE_INTERVAL', 0.02), patch.object(engine, 'USAGE_INTERVAL', 0.06):
            send, until, close = self.supervisor()
            send(b'install\n')
            self.assertTrue(until(lambda m: m.get('started'))['started'])
            deadline = time.monotonic() + 2
            while not any('/stats?' in path for _, path, _ in self.api.history):
                self.assertLess(time.monotonic(), deadline)
                time.sleep(0.01)
            self.api.stats[engine.NAME] = (200, {'memory_stats': {'usage': 21, 'stats': {'inactive_file': 4}}})
            self.assertEqual(until(lambda m: True), {'phase': 'usage', 'profileId': '1', 'memoryBytes': 17})
            self.assertEqual(self.api.serial, 1)
            close()

    def test_failed_health_request_does_not_trigger_destructive_cleanup(self):
        self.api.blocked_probe.set()
        self.api.stats[engine.NAME] = (200, {'memory_stats': {'usage': 14, 'stats': {'inactive_file': 2}}})
        with patch.object(engine, 'PROBE_INTERVAL', 0.02):
            send, until, close = self.supervisor()
            send(b'install\n')
            self.assertTrue(until(lambda m: m.get('started'))['started'])
            self.assertEqual(until(lambda m: True)['phase'], 'usage')
            self.assertFalse(self.api.blocked_probe.is_set())
            self.assertTrue(self.api.containers[engine.NAME]['State']['Running'])
            self.assertFalse(any('/stop?' in path for _, path, _ in self.api.history))
            close()

    def test_no_container_resources_declared_at_install(self):
        cfg = json.loads((engine.CMD.parent / 'config/resource').read_text())
        self.assertNotIn('docker-project',cfg)
        self.assertFalse((engine.CMD.parent / 'app/docker/docker-compose.yaml').exists())
        for file in ['install_init','install_callback']:
            text = (engine.CMD / file).read_text()
            self.assertNotIn('docker pull', text)
            self.assertNotIn('docker.sock', text)
