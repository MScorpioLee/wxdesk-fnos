import assert from 'node:assert/strict';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createStorage, storageMessage } from '../fpk/app/gateway/storage.mjs';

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
function fixture(t) {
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
  let current;
  function start(owner = uid) {
    current?.stop();
    current = createStorage({ dir, target, share, fnos, isLocal });
    current.start(owner, () => { state.blocked++; });
    return current;
  }
  t.after(() => {
    current?.stop();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, dir, target, share, mounts, config, ticket, parents, profile, home,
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
