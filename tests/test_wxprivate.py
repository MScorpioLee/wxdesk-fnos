"""Exercise the repair helper in a disposable tree, without the privileged CLI."""
import os
from pathlib import Path
import stat
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'fpk' / 'cmd'))
import wxprivate
sys.path.pop(0)


def mode(path):
    return stat.S_IMODE(path.lstat().st_mode)


@unittest.skipIf(os.getuid() == 0 or os.getgid() == 0, 'requires an unprivileged application identity')
class RepairTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name) / 'var'
        self.root.mkdir(mode=0o700)
        self.outside = Path(tmp.name) / 'user'
        self.outside.mkdir()
        self.outside.chmod(0o755)
        self.uid, self.gid = os.getuid(), os.getgid()

    def repair(self):
        wxprivate.repair(self.root, self.uid, self.gid)

    def account(self, base, private=False):
        dirs = ['gateway', 'internal', 'profile', 'transport', 'mounts',
                'mounts/empty-profile', 'mounts/empty-exchange']
        files = {'internal/uid': str(self.uid), 'internal/gid': str(self.gid),
                 'internal/password': 'a5' * 32, 'gateway/storage.json': '{"version":1}'}
        if base == self.root:
            files.update({'gateway/owner.json': '{"hash":"existing"}', 'internal/forward_port': '18790'})
        else:
            dirs.insert(0, '.')
            files['account.json'] = '{"version":1,"id":"2","name":"微信 2"}'
        for name in dirs:
            folder = base / name
            folder.mkdir()
            folder.chmod(0o700 if private else 0o755)
        for name, contents in files.items():
            (base / name).write_bytes(contents.encode())
            (base / name).chmod(0o600 if private else 0o644)
        return dirs, files

    def assert_private(self, base, dirs, files):
        for name in dirs:
            self.assertEqual(mode(base / name), 0o700, name)
        for name, contents in files.items():
            self.assertEqual(mode(base / name), 0o600, name)
            self.assertEqual((base / name).read_bytes(), contents.encode(), name)

    def test_no_metadata_writes_when_already_private(self):
        layout = self.account(self.root, private=True)
        with patch.object(os, 'fchmod') as chmod, patch.object(os, 'fchown') as chown:
            self.repair()
            chmod.assert_not_called()
            chown.assert_not_called()
        self.assert_private(self.root, *layout)

    def test_repairs_existing_configuration_without_rewriting_secrets(self):
        layout = self.account(self.root)
        before = {name: (self.root / name).stat().st_ino for name in layout[1]}
        self.repair()
        self.assert_private(self.root, *layout)
        for name, inode in before.items():
            self.assertEqual((self.root / name).stat().st_ino, inode)

    def test_empty_root_stays_empty(self):
        self.repair()
        self.assertEqual(list(self.root.iterdir()), [])

    def test_stale_identity_is_rejected_without_overwriting_it(self):
        self.account(self.root)
        for key, expected in [('uid', self.uid), ('gid', self.gid)]:
            with self.subTest(key=key):
                path = self.root / 'internal' / key
                old = str(expected + 1)
                path.write_text(old)
                with self.assertRaises(wxprivate.UnsafeLayout):
                    self.repair()
                self.assertEqual(mode(self.root / 'gateway'), 0o755)
                self.assertEqual(mode(self.root / 'gateway/owner.json'), 0o644)
                self.assertEqual(path.read_text(), old)
                path.write_text(str(expected))

    def test_linked_private_directory_rejected(self):
        (self.root / 'gateway').symlink_to(self.outside, target_is_directory=True)
        victim = self.outside / 'owner.json'
        victim.write_bytes(b'external')
        victim.chmod(0o644)
        with self.assertRaises(wxprivate.UnsafeLayout):
            self.repair()
        self.assertEqual(mode(self.outside), 0o755)
        self.assertEqual(mode(victim), 0o644)
        self.assertEqual(victim.read_bytes(), b'external')

    def test_symlinked_owner_rejected_before_any_permissions_change(self):
        self.account(self.root)
        owner = self.root / 'gateway/owner.json'
        victim = self.outside / 'owner.json'
        owner.rename(victim)
        owner.symlink_to(victim)
        with self.assertRaises(wxprivate.UnsafeLayout):
            self.repair()
        self.assertTrue(owner.is_symlink())
        self.assertEqual(mode(victim), 0o644)
        self.assertEqual(mode(self.root / 'gateway'), 0o755)

    def test_hard_linked_secret_rejected(self):
        self.account(self.root)
        secret = self.root / 'internal/password'
        victim = self.outside / 'linked'
        os.link(secret, victim)
        with self.assertRaises(wxprivate.UnsafeLayout):
            self.repair()
        self.assertEqual(mode(victim), 0o644)
        self.assertEqual(victim.read_text(), 'a5' * 32)

    def test_accounts_and_external_mounts_leave_user_data_alone(self):
        first = self.account(self.root)
        accounts = self.root / 'accounts'
        accounts.mkdir()
        accounts.chmod(0o755)
        second = self.account(accounts / '2')
        untouched = [self.outside]
        for base in [self.root, accounts / '2']:
            for kind in ['profile', 'exchange']:
                (base / 'mounts' / kind).symlink_to(self.outside, target_is_directory=True)
            home = base / 'profile/home'
            home.mkdir()
            home.chmod(0o755)
            untouched.append(home)
        for folder in untouched:
            (folder / 'owner.json').write_bytes(b'user data')
            (folder / 'owner.json').chmod(0o644)
        self.repair()
        self.assert_private(self.root, *first)
        self.assertEqual(mode(accounts), 0o700)
        self.assert_private(accounts / '2', *second)
        for folder in untouched:
            self.assertEqual(mode(folder), 0o755)
            self.assertEqual(mode(folder / 'owner.json'), 0o644)
            self.assertEqual((folder / 'owner.json').read_bytes(), b'user data')

    def test_symlinked_account_rejected(self):
        accounts = self.root / 'accounts'
        accounts.mkdir()
        (accounts / '2').symlink_to(self.outside, target_is_directory=True)
        with self.assertRaises(wxprivate.UnsafeLayout):
            self.repair()
        self.assertEqual(mode(self.outside), 0o755)


if __name__ == '__main__':
    unittest.main()
