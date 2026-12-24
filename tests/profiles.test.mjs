import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync,
  unlinkSync, writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {promisify} from 'node:util';
import {openProfiles} from '../fpk/app/gateway/profiles.mjs';

const read = path => readFileSync(path, 'utf8');
const mode = path => lstatSync(path).mode & 0o7777;
const mkdir = path => mkdirSync(path, {mode: 0o700});
const write = (path, data) => writeFileSync(path, data, {mode: 0o600});
const refused = fn => assert.throws(fn, e =>
  e instanceof Error && /[\p{Script=Han}]/u.test(e.message) && !/secret|[/\\]|E[A-Z]{3}/.test(e.message));

function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'wx-profiles-')));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const dir = join(root, 'var'), outside = join(root, 'outside');
  mkdir(dir);
  mkdir(outside);
  write(join(outside, 'secret'), 'retained');
  return {root, outside, dir, accounts: join(dir, 'accounts'), profiles: openProfiles(dir)};
}

test('primary layout stays untouched, new accounts are private and survive a restart', t => {
  const {dir, accounts, profiles} = fixture(t);
  for (const item of ['internal', 'profile', 'gateway']) mkdir(join(dir, item));
  const original = ['internal/password', 'gateway/storage.json', 'profile/existing'];
  for (const item of original) write(join(dir, item), 'retained');
  const primary = {id: '1', name: '微信 1', dir};
  assert.deepEqual(profiles.list(), [primary]);
  assert.ok(!existsSync(accounts));
  const second = profiles.add('  第二个微信  ');
  const third = profiles.add('工作');
  assert.deepEqual(second, {id: '2', name: '第二个微信', dir: join(accounts, '2')});
  assert.deepEqual(third, {id: '3', name: '工作', dir: join(accounts, '3')});
  assert.equal(mode(accounts), 0o700);
  const secrets = new Set();
  for (const account of [second, third]) {
    const {id, name, dir: base} = account;
    for (const sub of ['', 'gateway', 'internal', 'profile', 'transport', 'mounts',
      'mounts/empty-profile', 'mounts/empty-exchange']) {
      assert.ok(lstatSync(join(base, sub)).isDirectory());
      assert.equal(mode(join(base, sub)), 0o700);
    }
    for (const kind of ['profile', 'exchange']) {
      assert.equal(readlinkSync(join(base, 'mounts', kind)), 'empty-' + kind);
    }
    const marker = join(base, 'account.json');
    assert.equal(mode(marker), 0o600);
    assert.deepEqual(JSON.parse(read(marker)), {version: 1, id, name});
    for (const item of ['uid', 'gid', 'password']) {
      const path = join(base, 'internal', item);
      const s = lstatSync(path);
      assert.ok(s.isFile() && s.nlink === 1);
      assert.equal(mode(path), 0o600);
      if (item === 'password') {
        assert.ok(/^[a-f0-9]{64}$/.test(read(path)));
        secrets.add(read(path));
      } else assert.equal(read(path), String(item === 'uid' ? process.getuid() : process.getgid()));
    }
    assert.ok(!existsSync(join(base, 'internal/mounts.ready')));
    assert.ok(!existsSync(join(base, 'gateway/storage.json')));
  }
  assert.equal(secrets.size, 2);
  const restarted = openProfiles(dir);
  assert.deepEqual(restarted.list(), [primary, second, third]);
  for (const a of [second, third]) assert.ok(secrets.has(read(join(a.dir, 'internal/password'))));
  assert.equal(restarted.add('新设备').id, '4');
  assert.equal(profiles.list().length, 4);
  for (const item of original) assert.equal(read(join(dir, item)), 'retained');
});

test('labels are trimmed NFC Unicode, never used as paths, and duplicates are refused', t => {
  const {profiles, accounts} = fixture(t);
  for (const name of [undefined, null, 13, [], {}, '', '  ', '微/信', '微\\信', 'a\0b',
    'a\tb', '\n微信', '微信\r', 'x\u007f', 'a\u009fb', '\u202etest', '\ud800', '🫖'.repeat(21)]) {
    refused(() => profiles.add(name));
  }
  assert.ok(!existsSync(accounts));
  refused(() => profiles.add(' 微信 1 '));
  assert.ok(!existsSync(accounts));
  const a = profiles.add('  Cafe\u0301  ');
  assert.equal(a.name, 'Café');
  refused(() => profiles.add(' Café'));
  assert.equal(profiles.add('🫖'.repeat(20)).id, '3');
  assert.equal(profiles.add('..').dir, join(accounts, '4'));
  assert.deepEqual(readdirSync(accounts).sort(), ['2', '3', '4']);
});

test('a competing process cannot claim the same label twice or expose partial accounts', async t => {
  const {profiles, accounts, dir} = fixture(t);
  const url = new URL('../fpk/app/gateway/profiles.mjs', import.meta.url);
  const code = `import {openProfiles} from ${JSON.stringify(url.href)};
    try { openProfiles(process.argv[1]).add('个人'); process.stdout.write('ok'); }
    catch { process.stdout.write('refused'); }`;
  const run = () => promisify(execFile)(process.execPath, ['--input-type=module', '-e', code, dir],
    {cwd: dir, timeout: 10000, env: {}}).then(result => result.stdout);
  assert.deepEqual((await Promise.all([run(), run()])).sort(), ['ok', 'refused']);
  assert.deepEqual(readdirSync(accounts), ['2']);
  const stage = join(accounts, '.new-abcd12');
  mkdir(stage);
  write(join(stage, 'secret'), 'preserve');
  assert.deepEqual(profiles.list().map(item => item.id), ['1', '2']);
  assert.equal(profiles.add('工作').id, '3');
  assert.equal(read(join(stage, 'secret')), 'preserve');
});

test('unknown directories, unsafe links and replacement parents never receive new files', t => {
  const {profiles, root, dir, accounts, outside} = fixture(t);
  symlinkSync(dir, join(root, 'link'));
  refused(() => openProfiles(join(root, 'link')));
  symlinkSync(outside, accounts);
  refused(() => profiles.list());
  refused(() => profiles.add('账户'));
  unlinkSync(accounts);
  mkdir(accounts);
  const slot = join(accounts, '2');
  mkdir(slot);
  write(join(slot, 'original'), 'untouched');
  refused(() => profiles.add('账户'));
  assert.deepEqual(readdirSync(slot), ['original']);
  renameSync(slot, join(root, 'original'));
  symlinkSync(outside, slot);
  refused(() => profiles.add('账户'));
  unlinkSync(slot);
  assert.equal(profiles.add('账户').id, '2');
  renameSync(accounts, join(root, 'old'));
  mkdir(accounts);
  refused(() => profiles.add('新账户'));
  assert.deepEqual(readdirSync(accounts), []);
  renameSync(dir, join(root, 'previous'));
  mkdir(dir);
  refused(() => profiles.add('新账户'));
  assert.deepEqual(readdirSync(dir), []);
  assert.deepEqual(readdirSync(outside), ['secret']);
  assert.equal(read(join(outside, 'secret')), 'retained');
});

test('altered metadata, credentials and private directories fail closed without repairs', t => {
  const {profiles, dir, outside, accounts} = fixture(t);
  const {dir: base} = profiles.add('工作');
  const blocked = () => {
    refused(() => openProfiles(dir).list());
    refused(() => profiles.add('下一个'));
    assert.deepEqual(readdirSync(accounts), ['2']);
    assert.equal(read(join(outside, 'secret')), 'retained');
  };
  const config = join(base, 'account.json'), raw = read(config);
  for (const value of ['secret', 'x'.repeat(4096), JSON.stringify({version: 1, id: '3', name: '冒名'}),
    JSON.stringify({version: 1, id: '2', name: '微信 1'}), JSON.stringify({...JSON.parse(raw), dir: outside})]) {
    write(config, value);
    blocked();
    assert.equal(read(config), value);
  }
  write(config, raw);
  for (const item of ['account.json', 'internal/password', 'internal/uid', 'internal/gid']) {
    const path = join(base, item);
    chmodSync(path, 0o644);
    blocked();
    assert.equal(mode(path), 0o644);
    chmodSync(path, 0o600);
    linkSync(path, path + '.hardlink');
    blocked();
    unlinkSync(path + '.hardlink');
    renameSync(path, path + '.original');
    symlinkSync(join(outside, 'secret'), path);
    blocked();
    unlinkSync(path);
    renameSync(path + '.original', path);
  }
  for (const item of ['gateway', 'internal', 'transport', 'mounts', 'mounts/empty-profile']) {
    const path = join(base, item);
    renameSync(path, path + '.original');
    symlinkSync(outside, path);
    blocked();
    unlinkSync(path);
    renameSync(path + '.original', path);
  }
  assert.equal(profiles.list().length, 2);
});

test('placeholder links cannot escape and configured targets are never traversed', t => {
  const {profiles, dir, outside} = fixture(t);
  const {dir: base} = profiles.add('工作');
  const mount = join(base, 'mounts/profile');
  for (const dest of ['../internal', 'empty-exchange', outside]) {
    unlinkSync(mount);
    symlinkSync(dest, mount);
    refused(() => profiles.list());
  }
  const saved = join(base, 'gateway/storage.json');
  write(saved, JSON.stringify({version: 1, parents: {profile: outside, exchange: outside + '-other'}}));
  unlinkSync(mount);
  symlinkSync(join(outside, 'other'), mount);
  refused(() => profiles.list());
  unlinkSync(mount);
  const target = join(outside, '微信工作台资料/home');
  symlinkSync(target, mount);
  assert.equal(openProfiles(dir).list().length, 2);
  assert.ok(!existsSync(target));
  assert.equal(readlinkSync(mount), target);
  assert.deepEqual(readdirSync(outside), ['secret']);
});

test('IDs are ordered numerically and never exceed 99', t => {
  const {profiles, accounts} = fixture(t);
  for (let i = 2; i <= 11; ++i) assert.equal(profiles.add('账户' + i).id, String(i));
  assert.deepEqual(profiles.list().slice(-3).map(a => a.id), ['9', '10', '11']);
  const high = join(accounts, '99');
  renameSync(join(accounts, '11'), high);
  write(join(high, 'account.json'), JSON.stringify({version: 1, id: '99', name: '最后一个'}));
  assert.equal(profiles.list().at(-1).id, '99');
  refused(() => profiles.add('额外'));
  assert.ok(!existsSync(join(accounts, '100')));
});
