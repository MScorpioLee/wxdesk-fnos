import assert from 'node:assert/strict';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createStorage, storageMessage } from '../fpk/app/gateway/storage.mjs';
import { createFnos, fnosMessage } from '../fpk/app/gateway/fnos.mjs';
import { workspaces } from '../fpk/app/gateway/workspaces.mjs';

const uid = '1001';
const valid = () => true;
const folder = path => { mkdirSync(path, { mode: 0o700 }); return path; };
const mode = path => lstatSync(path).mode & 0o777;
const id = path => {
  const info = lstatSync(path, { bigint: true });
  return String(info.dev) + ':' + String(info.ino);
};
const read = path => readFileSync(path, 'utf8');
const refused = action => assert.rejects(action, e =>
  /[\u4e00-\u9fff]/u.test(storageMessage(e)) && !/secret|\/tmp\/|\/private\//.test(e.message));

// Confine all provisioned and replacement paths to a real, private test tree.
// In particular, macOS resolves /tmp through a symlink to /private/tmp.
function fixture(t, { conflicts, reserved } = {}) {
  const root = realpathSync.native(mkdtempSync('/tmp/wxd-storage-'));
  const dir = folder(join(root, 'var'));
  const target = folder(join(root, 'target'));
  const share = folder(join(root, 'share'));
  const mounts = folder(join(dir, 'mounts'));
  const config = join(folder(join(dir, 'gateway')), 'storage.json');
  const ticket = join(folder(join(dir, 'internal')), 'mounts.ready');
  folder(join(dir, 'profile'));
  for (const key of ['profile', 'exchange']) {
    folder(join(mounts, 'empty-' + key));
    symlinkSync('empty-' + key, join(mounts, key), 'dir');
  }
  const parents = {
    profile: folder(join(root, '资料')),
    exchange: folder(join(root, '收发')),
    backup: folder(join(root, '备份')),
  };
  const profile = join(parents.profile, '微信工作台资料');
  const home = join(profile, 'home');
  const exchange = join(parents.exchange, '微信工作台收发');
  const backup = join(parents.backup, '微信工作台备份');
  const grants = new Set(Object.values(parents));
  const checks = [];
  const state = { blocked: 0, readable: true, writable: true, listError: false };
  const fnos = {
    async folders() {
      if (state.listError) throw Error('secret: ' + root);
      return [...grants];
    },
    async check(owner, paths) {
      checks.push({ owner, paths: [...paths] });
      await state.wait;
      if (owner !== uid || !paths.every(p => grants.has(p)) || !state.readable || !state.writable) {
        throw Error('secret: ' + root);
      }
    },
  };
  const isLocal = path => path.startsWith(root + '/');
  const options = { dir, target, share, fnos, isLocal, conflicts, reserved };
  let current;
  function start(owner = uid) {
    current?.stop();
    current = createStorage(options);
    current.start(owner, () => { state.blocked++; });
    return current;
  }
  t.after(() => {
    current?.stop();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, dir, target, share, mounts, config, ticket, parents, profile, home, options,
    exchange, backup, state, grants, checks, start, storage: start() };
}

function assertBlocked(storage, ticket) {
  assert.equal(storage.available, false);
  assert.equal(storage.exchange, undefined);
  assert.equal(existsSync(ticket), false);
  assert.equal(storage.status.storageRequired, false);
  assert.ok(storage.status.storageError);
  assert.doesNotMatch(storage.status.storageError, /secret|\/tmp\/|\/private\//);
}

test('three private directories are provisioned, bound to the owner and reused after restart', async t => {
  const { storage, parents, mounts, config, ticket, profile, home, exchange, backup, checks, start } = fixture(t);
  assert.equal(storage.status.storageRequired, true);
  assert.equal(storage.available, false);
  assert.equal(existsSync(ticket), false);
  assert.deepEqual(await storage.folders(), { configured: false, folders: Object.values(parents) });
  await storage.configure(uid, parents, valid);
  assert.deepEqual(checks, [{ owner: uid, paths: Object.values(parents) }]);
  assert.equal(storage.available, true);
  assert.equal(typeof storage.exchange, 'function');
  assert.equal(storage.status.storageRequired, false);
  assert.deepEqual(await storage.folders(), { configured: true, folders: [] });
  for (const path of [profile, home, exchange, join(exchange, '收件'), join(exchange, '待发送'), backup]) {
    assert.ok(lstatSync(path).isDirectory());
    assert.equal(mode(path), 0o700);
  }
  assert.equal(realpathSync.native(join(mounts, 'profile')), home);
  assert.equal(realpathSync.native(join(mounts, 'exchange')), exchange);
  assert.equal(mode(config), 0o600);
  assert.equal(mode(ticket), 0o600);
  const [issued, ...bound] = read(ticket).trim().split(' ');
  assert.ok(Math.abs(Number(issued) - Date.now() / 1000) < 10);
  assert.deepEqual(bound, [id(home), id(exchange)]);
  const saved = read(config);
  assert.deepEqual(JSON.parse(saved).parents, parents);
  assert.equal(JSON.parse(saved).uid, uid);
  const marker = join(home, 'profile-marker');
  writeFileSync(marker, 'retained');
  storage.stop();
  assert.ok(!existsSync(ticket));
  const wrongOwner = start('1002');
  await wrongOwner.refresh();
  assertBlocked(wrongOwner, ticket);
  const restored = start();
  await restored.refresh();
  assert.ok(restored.available && existsSync(ticket));
  assert.equal(read(marker), 'retained');
  assert.equal(read(config), saved);
  assert.deepEqual(checks.at(-1), { owner: uid, paths: Object.values(parents) });
  await refused(restored.configure(uid, parents, valid));
});

test('directory listing and permission failures reveal no upstream details and create nothing', async t => {
  const { storage, state, grants, parents, config, ticket, dir, target, share } = fixture(t);
  state.listError = true;
  await refused(storage.folders());
  state.listError = false;
  for (const p of [dir, target, share, join(dir, 'gateway')]) grants.add(p);
  assert.deepEqual((await storage.folders()).folders, Object.values(parents));
  grants.delete(parents.backup);
  await refused(storage.configure(uid, parents, valid));
  grants.add(parents.backup);
  for (const permission of ['readable', 'writable']) {
    state[permission] = false;
    await refused(storage.configure(uid, parents, valid));
    state[permission] = true;
  }
  await refused(storage.configure(uid, parents, () => false));
  assert.equal(storage.status.storageRequired, true);
  assert.ok(!existsSync(config) && !existsSync(ticket));
  for (const parent of Object.values(parents)) assert.deepEqual(readdirSync(parent), []);
});

test('only trusted fnOS diagnostics pass through listing and configuration errors', async t => {
  const { storage, state, options, parents, root } = fixture(t);
  state.listError = true;
  await assert.rejects(storage.folders(), e =>
    storageMessage(e) === '读取授权目录失败，请检查工作台运行状态并刷新。');
  storage.stop();
  // An absent socket in this fixture cannot reach the platform service.
  const fnos = createFnos({ token: 'test-only', socketPath: join(root, 'missing.sock') });
  const expected = await fnos.folders().catch(fnosMessage);
  assert.ok(typeof expected === 'string' && expected.length > 0);
  assert.doesNotMatch(expected, /test-only|missing.sock|private|tmp/);
  const isolated = createStorage({ ...options, fnos });
  isolated.start(uid, () => {});
  try {
    await assert.rejects(isolated.folders(), e => storageMessage(e) === expected);
    await assert.rejects(isolated.configure(uid, { root: parents.backup }, valid),
      e => storageMessage(e) === expected);
  } finally { isolated.stop(); }
});

test('invalid selections, nested paths, application directories and linked parents are rejected', async t => {
  const { storage, parents, grants, root, dir, target, share, config, ticket } = fixture(t);
  const nested = folder(join(parents.profile, 'nested'));
  const alias = join(root, 'alias');
  symlinkSync(folder(join(root, 'different-parent')), alias, 'dir');
  for (const candidate of [parents.profile, nested, dir, target, share, join(dir, 'gateway'),
    alias, parents.backup + '/', parents.profile + '/../备份']) {
    grants.add(candidate);
    await refused(storage.configure(uid, { ...parents, exchange: candidate }, valid));
  }
  await refused(storage.configure(uid, { ...parents, extra: nested }, valid));
  assert.ok(!existsSync(config) && !existsSync(ticket));
  assert.deepEqual(readdirSync(parents.profile), ['nested']);
  assert.deepEqual(readdirSync(parents.backup), []);
});

test('a pre-existing named destination and its contents survive configuration', async t => {
  const { storage, parents, profile, exchange, backup, config, ticket } = fixture(t);
  const marker = join(folder(backup), 'keep');
  writeFileSync(marker, 'original');
  await refused(storage.configure(uid, parents, valid));
  assert.equal(read(marker), 'original');
  for (const path of [config, ticket, profile, exchange]) assert.equal(existsSync(path), false);
});

test('only the first concurrent configuration may commit', async t => {
  const { storage, state, checks, config, parents, root, grants } = fixture(t);
  const alternative = folder(join(root, 'alternative'));
  grants.add(alternative);
  let release;
  state.wait = new Promise(resolve => { release = resolve; });
  const first = storage.configure(uid, parents, valid);
  const second = storage.configure(uid, { ...parents, backup: alternative }, valid);
  release();
  await Promise.all([first, refused(second)]);
  assert.equal(checks.length, 1);
  assert.deepEqual(JSON.parse(read(config)).parents, parents);
  assert.deepEqual(readdirSync(alternative), []);
});

test('loss of authorization disables mounts until the same paths and ACLs are restored', async t => {
  const { storage, parents, grants, state, ticket, home } = fixture(t);
  await storage.configure(uid, parents, valid);
  const initialHome = id(home);
  grants.delete(parents.exchange);
  await storage.refresh();
  assertBlocked(storage, ticket);
  assert.equal(state.blocked, 1);
  state.writable = false;
  grants.add(parents.exchange);
  await storage.refresh();
  assertBlocked(storage, ticket);
  assert.equal(state.blocked, 1);
  state.writable = true;
  await storage.refresh();
  assert.ok(storage.available && existsSync(ticket));
  assert.equal(storage.status.storageError, '');
  assert.equal(id(home), initialHome);
});

test('replacing a parent during the grant check cannot redirect creation', async t => {
  const { storage, parents, state, config, ticket, backup } = fixture(t);
  let release;
  state.wait = new Promise(resolve => { release = resolve; });
  const pending = storage.configure(uid, parents, valid);
  renameSync(parents.backup, parents.backup + '-old');
  folder(parents.backup);
  release();
  await refused(pending);
  for (const path of [config, ticket, backup]) assert.equal(existsSync(path), false);
});

test('replacing a parent invalidates a saved binding even if the original child is moved back', async t => {
  const { storage, parents, backup, ticket, start } = fixture(t);
  await storage.configure(uid, parents, valid);
  const previous = parents.backup + '-old';
  renameSync(parents.backup, previous);
  folder(parents.backup);
  renameSync(join(previous, '微信工作台备份'), backup);
  await storage.refresh();
  assertBlocked(storage, ticket);
  const restarted = start();
  await restarted.refresh();
  assertBlocked(restarted, ticket);
});

test('a redirected inbox blocks the active exchange until the real directory is restored', async t => {
  const { storage, parents, root, exchange, ticket } = fixture(t);
  await storage.configure(uid, parents, valid);
  const inbox = join(exchange, '收件');
  const other = folder(join(root, 'other-inbox'));
  renameSync(inbox, inbox + '-old');
  symlinkSync(other, inbox, 'dir');
  await storage.refresh();
  assertBlocked(storage, ticket);
  assert.deepEqual(readdirSync(other), []);
  unlinkSync(inbox);
  renameSync(inbox + '-old', inbox);
  await storage.refresh();
  assert.ok(storage.available && existsSync(ticket));
});

test('stop removes the mount ticket and an outstanding refresh cannot recreate it', async t => {
  const { storage, parents, state, ticket } = fixture(t);
  await storage.configure(uid, parents, valid);
  let release;
  state.wait = new Promise(resolve => { release = resolve; });
  const checking = storage.refresh();
  storage.stop();
  assert.equal(existsSync(ticket), false);
  release();
  await checking;
  assert.equal(existsSync(ticket), false);
  assert.equal(storage.available, false);
  assert.equal(storage.exchange, undefined);
});

test('a failed storage manifest commit rolls back only newly created empty directories',async t=>{
  const {storage,parents,dir,ticket}=fixture(t);
  const location=join(dir,'gateway');
  renameSync(location,location+'-unavailable');
  await refused(storage.configure(uid,parents,valid));
  for(const p of Object.values(parents))assert.deepEqual(readdirSync(p),[]);
  assert.ok(!existsSync(ticket));
  renameSync(location+'-unavailable',location);
  await storage.configure(uid,parents,valid);
  assert.ok(storage.available && existsSync(ticket));
});

test('one exact grant creates three private siblings and survives restart and ACL changes', async t => {
  const reserved = [];
  const { root, storage, grants, checks, state, mounts, config, ticket, start } =
    fixture(t, { reserved: paths => reserved.push([...paths]) });
  const location = folder(join(root, '微信备份'));
  const existing = join(location, '旧文件');
  writeFileSync(existing, 'retained');
  grants.clear();
  grants.add(location);
  assert.deepEqual((await storage.folders()).folders, [location]);
  await storage.configure(uid, { root: location }, valid);
  assert.deepEqual(checks, [{ owner: uid, paths: [location] }]);
  assert.deepEqual(reserved, [[location]]);
  const profile = join(location, '微信工作台资料');
  const exchange = join(location, '微信工作台收发');
  const backup = join(location, '微信工作台备份');
  const home = join(profile, 'home');
  for (const path of [profile, home, exchange, join(exchange, '收件'), join(exchange, '待发送'), backup]) {
    assert.ok(lstatSync(path).isDirectory());
    assert.equal(mode(path), 0o700);
  }
  const saved = read(config);
  const record = JSON.parse(saved);
  assert.equal(record.layout, 'single');
  assert.deepEqual(record.parents, { profile: location, exchange: location, backup: location });
  assert.deepEqual(new Set(Object.values(record.ids.parents)), new Set([id(location).split(':')[1]]));
  const markers = [profile, exchange, backup].map(p => read(join(p, '.wxdesk-location')));
  assert.equal(new Set(markers).size, 3);
  assert.deepEqual(markers, [record.ids.markers.profile, record.ids.markers.exchange, record.ids.markers.backup]);
  assert.equal(realpathSync.native(join(mounts, 'profile')), home);
  assert.equal(realpathSync.native(join(mounts, 'exchange')), exchange);
  assert.deepEqual(read(ticket).trim().split(' ').slice(1), [id(home), id(exchange)]);
  const restored = start();
  await restored.refresh();
  assert.ok(restored.available && existsSync(ticket));
  grants.delete(location);
  grants.add(profile);
  grants.add(exchange);
  grants.add(backup);
  await restored.refresh();
  assertBlocked(restored, ticket);
  assert.equal(state.blocked, 1);
  grants.add(location);
  state.writable = false;
  await restored.refresh();
  assertBlocked(restored, ticket);
  state.writable = true;
  await restored.refresh();
  assert.ok(restored.available && existsSync(ticket));
  assert.equal(read(config), saved);
  assert.equal(read(existing), 'retained');
  for (const check of checks) assert.deepEqual(check, { owner: uid, paths: [location] });
});

test('single mode rejects mixed requests, unsafe roots and grants for an ancestor only', async t => {
  const { storage, parents, grants, dir, target, share, state, root, config, ticket } = fixture(t);
  const location = folder(join(parents.profile, '微信备份'));
  const alias = join(root, 'alias');
  symlinkSync(location, alias, 'dir');
  await refused(storage.configure(uid, { root: location }, valid));
  grants.add(location);
  for (const req of [
    null, [], {}, { root: '' }, { root: [location] }, { root: location, backup: location },
    { root: location, ...parents }, { root: location, layout: 'single' },
    { profile: location, exchange: location, backup: location },
    { ...parents, backup: location }, { ...parents, layout: 'single' },
  ]) await refused(storage.configure(uid, req, valid));
  for (const candidate of [dir, target, share, join(dir, 'gateway'), alias, location + '/', location + '/..']) {
    grants.add(candidate);
    await refused(storage.configure(uid, { root: candidate }, valid));
  }
  for (const key of ['readable', 'writable']) {
    state[key] = false;
    await refused(storage.configure(uid, { root: location }, valid));
    state[key] = true;
  }
  await refused(storage.configure(uid, { root: location }, () => false));
  assert.deepEqual(readdirSync(location), []);
  assert.ok(!existsSync(config) && !existsSync(ticket));
});

test('single mode rejects conflicting destinations and preserves unrelated files on rollback', async t => {
  const { storage, parents, dir, config, ticket } = fixture(t);
  const location = parents.profile;
  const request = { root: location };
  const item = join(location, '微信工作台资料');
  const link = join(location, '微信工作台收发');
  const existing = join(location, '微信工作台备份');
  const saved = join(location, '保留');
  writeFileSync(saved, 'retained');
  writeFileSync(item, 'old data');
  await refused(storage.configure(uid, request, valid));
  assert.equal(read(item), 'old data');
  unlinkSync(item);
  symlinkSync(parents.exchange, link, 'dir');
  await refused(storage.configure(uid, request, valid));
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.deepEqual(readdirSync(parents.exchange), []);
  unlinkSync(link);
  folder(existing);
  await refused(storage.configure(uid, request, valid));
  assert.deepEqual(readdirSync(existing), []);
  renameSync(existing, join(parents.backup, 'preserved'));
  const gateway = join(dir, 'gateway');
  renameSync(gateway, gateway + '-away');
  await refused(storage.configure(uid, request, valid));
  assert.deepEqual(readdirSync(location), ['保留']);
  assert.equal(read(saved), 'retained');
  renameSync(gateway + '-away', gateway);
  assert.ok(!existsSync(config) && !existsSync(ticket));
});

// A failed first setup can leave the app's own otherwise empty profile root
// behind. It is the only pre-existing destination eligible for recovery.
function residual(t, single, bits = 0o705) {
  const data = fixture(t);
  const {parents, profile} = data;
  const request = single ? {root: parents.profile} : parents;
  const exchange = single ? join(parents.profile, '微信工作台收发') : data.exchange;
  const backup = single ? join(parents.profile, '微信工作台备份') : data.backup;
  chmodSync(folder(profile), bits); // independent of the invoking user's umask
  return {...data, request, exchange, backup, original: id(profile)};
}

for (const single of [true, false]) {
  const layout = single ? 'single root' : 'three roots';
  for (const bits of [0o705, 0o700]) {
    test(layout + ' recovers an owned empty profile in place, mode ' + bits.toString(8), async t => {
      const {storage, request, profile, original, config, ticket, home, exchange, mounts, start} =
        residual(t, single, bits);
      assert.equal(lstatSync(profile).uid, process.getuid());
      await storage.configure(uid, request, valid);
      assert.ok(storage.available);
      assert.equal(id(profile), original);
      assert.equal(lstatSync(profile).mode & 0o7777, 0o700);
      assert.equal(mode(home), 0o700);
      assert.equal(realpathSync.native(join(mounts, 'profile')), home);
      assert.deepEqual(read(ticket).trim().split(' ').slice(1), [id(home), id(exchange)]);
      const saved = JSON.parse(read(config));
      assert.equal(saved.ids.profile, original.split(':')[1]);
      assert.equal(mode(join(profile, '.wxdesk-location')), 0o600);
      assert.equal(read(join(profile, '.wxdesk-location')), saved.ids.markers.profile);
      assert.equal(saved.layout, single ? 'single' : undefined);
      const next = start();
      await next.refresh();
      assert.ok(next.available && existsSync(ticket));
      await refused(next.configure(uid, request, valid));
      // A saved account must never reclaim a newly substituted empty folder.
      renameSync(profile, profile + '-saved');
      folder(profile);
      await next.refresh();
      assertBlocked(next, ticket);
      assert.deepEqual(readdirSync(profile), []);
    });
  }

  test(layout + ' leaves the original empty profile intact on failed commit and permits retry', async t => {
    const {storage, request, profile, original, dir, config, ticket, exchange, backup} = residual(t, single);
    const gateway = join(dir, 'gateway');
    renameSync(gateway, gateway + '-away');
    await refused(storage.configure(uid, request, valid));
    assert.equal(storage.status.storageRequired, true);
    assert.equal(id(profile), original);
    assert.equal(mode(profile), 0o700);
    assert.deepEqual(readdirSync(profile), []);
    for (const p of [config, ticket, exchange, backup]) assert.ok(!existsSync(p));
    renameSync(gateway + '-away', gateway);
    await storage.configure(uid, request, valid);
    assert.ok(storage.available && existsSync(ticket));
    assert.equal(id(profile), original);
    assert.equal(mode(profile), 0o700);
  });
}

test('nonempty profiles including hidden entries, old markers and empty home are never adopted', async t => {
  const {storage, request, profile, original, config, ticket, exchange, backup} = residual(t, true);
  for (const name of ['保留.txt', '.hidden', '.wxdesk-location', 'home']) {
    const entry = join(profile, name);
    if (name === 'home') folder(entry);
    else writeFileSync(entry, 'retained');
    await refused(storage.configure(uid, request, valid));
    assert.equal(id(profile), original);
    assert.equal(mode(profile), 0o705);
    assert.deepEqual(readdirSync(profile), [name]);
    if (name === 'home') assert.deepEqual(readdirSync(entry), []);
    else assert.equal(read(entry), 'retained');
    for (const p of [config, ticket, exchange, backup]) assert.ok(!existsSync(p));
    rmSync(entry, {recursive:true});
  }
});

test('an empty profile does not allow adopting pre-existing exchange or backup directories', async t => {
  const {storage, request, profile, original, config, ticket, exchange, backup} = residual(t, true);
  for (const other of [exchange, backup]) {
    const before = id(folder(other));
    await refused(storage.configure(uid, request, valid));
    assert.equal(id(other), before);
    assert.deepEqual(readdirSync(other), []);
    assert.equal(id(profile), original);
    assert.equal(mode(profile), 0o705);
    assert.deepEqual(readdirSync(profile), []);
    assert.ok(!existsSync(config) && !existsSync(ticket));
    rmSync(other, {recursive:true});
  }
});

test('profile recovery rejects symlinks, other owners and modes outside the precise allowlist', async t => {
  const {storage, request, profile, original, config, ticket, exchange, backup} = residual(t, false);
  const real = profile + '-original';
  renameSync(profile, real);
  symlinkSync(real, profile, 'dir');
  await refused(storage.configure(uid, request, valid));
  assert.ok(lstatSync(profile).isSymbolicLink());
  assert.equal(mode(real), 0o705);
  assert.deepEqual(readdirSync(real), []);
  unlinkSync(profile);
  renameSync(real, profile);
  // Simulate a different application uid without requiring a privileged chown.
  const other = process.getuid() + 1;
  const mocked = t.mock.method(process, 'getuid', () => other);
  try { await refused(storage.configure(uid, request, valid)); }
  finally { mocked.mock.restore(); }
  assert.equal(mode(profile), 0o705);
  for (const bits of [0o720, 0o702, 0o777, 0o755, 0o750]) {
    chmodSync(profile, bits);
    await refused(storage.configure(uid, request, valid));
    assert.equal(mode(profile), bits);
    assert.equal(id(profile), original);
    assert.deepEqual(readdirSync(profile), []);
  }
  for (const p of [config, ticket, exchange, backup]) assert.ok(!existsSync(p));
});

for (const operation of ['replace', 'populate']) {
  test('profile recovery rejects a directory ' + (operation === 'replace' ? 'replaced' : 'populated') +
      ' during the ACL wait', async t => {
    const {storage, request, profile, original, state, checks, config, ticket, exchange, backup} = residual(t, true);
    let release;
    state.wait = new Promise(resolve => { release = resolve; });
    const pending = storage.configure(uid, request, valid);
    assert.equal(checks.length, 1);
    assert.equal(mode(profile), 0o705);
    assert.deepEqual(readdirSync(profile), []);
    if (operation === 'replace') {
      renameSync(profile, profile + '-original');
      folder(profile);
    } else writeFileSync(join(profile, '.new'), 'keep');
    release();
    await refused(pending);
    if (operation === 'replace') {
      assert.equal(id(profile + '-original'), original);
      assert.equal(mode(profile + '-original'), 0o705);
      assert.deepEqual(readdirSync(profile + '-original'), []);
      assert.deepEqual(readdirSync(profile), []);
    } else {
      assert.equal(id(profile), original);
      assert.equal(mode(profile), 0o705);
      assert.deepEqual(readdirSync(profile), ['.new']);
      assert.equal(read(join(profile, '.new')), 'keep');
    }
    for (const p of [config, ticket, exchange, backup]) assert.ok(!existsSync(p));
  });
}

test('single mode checks parent identity and competing reservations again after ACL waits', async t => {
  const conflicts = new Set();
  const { storage, parents, state, config, ticket } = fixture(t, { conflicts: p => conflicts.has(p) });
  const location = parents.profile;
  for (const operation of ['replace', 'claim']) {
    let release;
    state.wait = new Promise(resolve => { release = resolve; });
    const pending = storage.configure(uid, { root: location }, valid);
    if (operation === 'replace') {
      renameSync(location, location + '-old');
      folder(location);
    } else conflicts.add(location);
    release();
    await refused(pending);
    assert.ok(!existsSync(config) && !existsSync(ticket));
    assert.deepEqual(readdirSync(location), []);
  }
  assert.deepEqual(readdirSync(location + '-old'), []);
  assert.ok(!(await storage.folders()).folders.includes(location));
});

test('saved single roots require an explicit layout and matching parents and child markers', async t => {
  const { storage, parents, start, config, ticket } = fixture(t);
  const location = parents.profile;
  await storage.configure(uid, { root: location }, valid);
  const raw = read(config);
  for (const modify of [
    record => { delete record.layout; },
    record => { record.layout = 'other'; },
    record => { record.parents.exchange = parents.exchange; },
    record => { record.ids.markers.profile = record.ids.markers.backup; },
  ]) {
    const record = JSON.parse(raw);
    modify(record);
    writeFileSync(config, JSON.stringify(record));
    const restarted = start();
    await restarted.refresh();
    assertBlocked(restarted, ticket);
  }
  writeFileSync(config, raw);
  const restored = start();
  await restored.refresh();
  assert.ok(restored.available);
  const previous = location + '-old';
  renameSync(location, previous);
  folder(location);
  for (const item of readdirSync(previous)) renameSync(join(previous, item), join(location, item));
  await restored.refresh();
  assertBlocked(restored, ticket);
});

test('a second account single root excludes overlapping single and three-folder setups after restart', async t => {
  const { storage, options, parents, grants, dir, root } = fixture(t);
  storage.stop();
  writeFileSync(join(dir, 'internal/password'), 'a'.repeat(64), { mode: 0o600 });
  const location = folder(join(root, '微信备份'));
  const nested = folder(join(location, 'nested'));
  grants.add(location);
  grants.add(nested);
  const accounts = workspaces(options);
  try {
    const second = accounts.add('工作').storage;
    second.start(uid, () => {});
    await second.configure(uid, { root: location }, valid);
  } finally { accounts.close(); }
  const restarted = workspaces(options);
  try {
    const first = restarted.items.get('1').storage;
    const second = restarted.items.get('2').storage;
    first.start(uid, () => {});
    second.start(uid, () => {});
    await second.refresh();
    assert.ok(second.available);
    assert.deepEqual((await first.folders()).folders, Object.values(parents));
    await refused(first.configure(uid, { root: nested }, valid));
    await refused(first.configure(uid, { ...parents, exchange: nested }, valid));
    await first.configure(uid, parents, valid);
    assert.ok(first.available && second.available);
    assert.deepEqual(readdirSync(nested), []);
  } finally { restarted.close(); }
});
