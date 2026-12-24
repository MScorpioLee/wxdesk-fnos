// Account 1 always uses the pre-existing package layout. Only numeric IDs
// ever participate in path construction. User labels live inside account.json.
import {
  closeSync, constants as C, fstatSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readdirSync, readlinkSync, readSync, realpathSync, renameSync,
  rmdirSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import {basename, dirname, isAbsolute, join, normalize} from 'node:path';
import {randomBytes} from 'node:crypto';

const dirs = ['gateway', 'profile', 'internal', 'transport', 'mounts'];
const kinds = ['profile', 'exchange'];
const invalid = '微信账户目录或配置异常，请检查应用数据目录、权限和可用空间。';
const badName = '微信名称须为 1 至 20 个字符，不能包含控制字符、斜杠或反斜杠。';
const duplicate = '微信名称已使用，请换一个名称。';
class Problem extends Error {}
function ensure(ok, message = invalid) {
  if (!ok) throw new Problem(message);
}
function safe(fn) {
  try { return fn(); }
  catch (e) { throw e instanceof Problem ? e : new Problem(invalid); }
}
function displayName(value) {
  ensure(typeof value === 'string' &&
    !/[\/\\\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}\u200b\u2060]/u.test(value), badName);
  const name = value.trim().normalize('NFC');
  ensure(name.length > 0 && [...name].length <= 20, badName);
  return name;
}

const big = {bigint: true};
const stat = path => lstatSync(path, {...big, throwIfNoEntry: false});
const idOf = s => s.dev + ':' + s.ino;
const mine = s => s.uid === BigInt(process.getuid());
const mode = s => s.mode & 0o7777n;

// Pin each parent while opening children. Never follow account paths or
// secrets through symlinks, even if a previous check succeeded.
function directory(path, fn, rootId) {
  const fd = openSync(path, C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW);
  try {
    const s = fstatSync(fd, big);
    if (rootId) ensure(idOf(s) === rootId && realpathSync.native(path) === path);
    else ensure(mine(s) && mode(s) === 0o700n);
    const verify = () => ensure(idOf(stat(path)) === idOf(s));
    verify();
    const anchor = process.platform === 'linux' ? '/proc/self/fd/' + fd : path;
    const result = fn(anchor, idOf(s), verify);
    verify();
    return result;
  } finally { closeSync(fd); }
}
function readPrivate(path, limit) {
  const before = stat(path);
  ensure(before?.isFile() && mine(before) && before.nlink === 1n &&
    mode(before) === 0o600n && before.size > 0n && before.size <= BigInt(limit));
  const fd = openSync(path, C.O_RDONLY | C.O_NONBLOCK | C.O_NOFOLLOW);
  try {
    const s = fstatSync(fd, big);
    ensure(idOf(s) === idOf(before) && s.nlink === 1n && mode(s) === 0o600n);
    const bytes = Buffer.alloc(Number(before.size) + 1);
    const size = readSync(fd, bytes);
    ensure(size === bytes.length - 1 && idOf(stat(path)) === idOf(before));
    return new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes.subarray(0, size));
  } finally { closeSync(fd); }
}

// Storage may replace the two placeholders after authorization. Inspect
// link text only. Resolving targets and checking ACLs belong to storage.mjs.
function checkMounts(mounts, gateway) {
  let saved;
  for (const kind of kinds) {
    directory(join(mounts, 'empty-' + kind), () => {});
    const path = join(mounts, kind);
    const link = stat(path);
    ensure(link?.isSymbolicLink() && mine(link) && link.nlink === 1n);
    const dest = readlinkSync(path);
    if (dest === 'empty-' + kind) continue;
    saved ??= JSON.parse(readPrivate(join(gateway, 'storage.json'), 32768));
    const parent = saved.parents?.[kind];
    const leaf = kind === 'profile' ? '微信工作台资料/home' : '微信工作台收发';
    ensure(saved.version === 1 && typeof parent === 'string' && isAbsolute(parent) &&
      !parent.endsWith('/') && normalize(parent) === parent && dest === join(parent, leaf));
  }
}
function inspect(path, id) {
  return directory(path, base => {
    const raw = readPrivate(join(base, 'account.json'), 512);
    const entry = JSON.parse(raw);
    const name = displayName(entry.name);
    ensure(raw === JSON.stringify({version: 1, id, name}));
    for (const item of dirs) directory(join(base, item), child => {
      if (item === 'internal') {
        ensure(readPrivate(join(child, 'uid'), 16) === String(process.getuid()));
        ensure(readPrivate(join(child, 'gid'), 16) === String(process.getgid()));
        ensure(/^[a-f0-9]{64}$/.test(readPrivate(join(child, 'password'), 64)));
      }
      if (item === 'mounts') directory(join(base, 'gateway'), g => checkMounts(child, g));
    });
    return name;
  });
}

// Publish a fully initialized, nonempty directory in one rename. Concurrent
// writers pick the same next ID, so a losing rename cannot replace a winner.
// No recursive deletion, including on failed or interrupted creation.
function publish(accounts, id, name, verify) {
  const stage = mkdtempSync(join(accounts, '.new-'));
  const stageId = idOf(stat(stage));
  const dest = join(accounts, id);
  const made = new Map();
  function create(parent, key, fn) {
    const path = join(parent, basename(key));
    fn(path);
    made.set(key, idOf(stat(path)));
  }
  const mkdir = path => mkdirSync(path, {mode: 0o700});
  const write = value => path => writeFileSync(path, value, {mode: 0o600, flag: 'wx', flush: true});
  try {
    directory(stage, (base, current) => {
      ensure(current === stageId);
      for (const item of dirs) create(base, item, mkdir);
      directory(join(base, 'mounts'), (mounts, current) => {
        ensure(current === made.get('mounts'));
        for (const kind of kinds) {
          create(mounts, 'mounts/empty-' + kind, mkdir);
          create(mounts, 'mounts/' + kind, path => symlinkSync('empty-' + kind, path));
        }
      });
      directory(join(base, 'internal'), (internal, current) => {
        ensure(current === made.get('internal'));
        create(internal, 'internal/uid', write(String(process.getuid())));
        create(internal, 'internal/gid', write(String(process.getgid())));
        create(internal, 'internal/password', write(randomBytes(32).toString('hex')));
      });
      create(base, 'account.json', write(JSON.stringify({version: 1, id, name})));
    });
    ensure(inspect(stage, id) === name);
    verify();
    ensure(!stat(dest) && idOf(stat(stage)) === stageId);
    renameSync(stage, dest);
  } catch (error) {
    try {
      directory(stage, (base, current) => {
        ensure(current === stageId);
        for (const [key, expected] of [...made].reverse()) {
          const parent = dirname(key);
          if (parent !== '.') ensure(idOf(stat(join(base, parent))) === made.get(parent));
          const path = join(base, key);
          const s = stat(path);
          if (s && idOf(s) === expected) s.isDirectory() ? rmdirSync(path) : unlinkSync(path);
        }
      });
      rmdirSync(stage);
    } catch {}
    throw error;
  }
}

export function openProfiles(dir) {
  const rootId = safe(() => {
    ensure(isAbsolute(dir) && dir !== '/' && realpathSync.native(dir) === dir);
    const s = stat(dir);
    ensure(s.isDirectory());
    return idOf(s);
  });
  let accountsId;
  function access(value, adding) {
    return safe(() => directory(dir, (root, _, verifyRoot) => {
      const name = adding && displayName(value);
      const items = [{id: '1', name: '微信 1', dir}];
      ensure(name !== items[0].name, duplicate);
      const path = join(root, 'accounts');
      if (!stat(path)) {
        ensure(!accountsId);
        if (!adding) return items;
        try { mkdirSync(path, {mode: 0o700}); }
        catch (e) { if (e.code !== 'EEXIST') throw e; }
      }
      return directory(path, (accounts, identity, verifyAccounts) => {
        accountsId ??= identity;
        ensure(identity === accountsId);
        const names = new Set([items[0].name]);
        const ids = readdirSync(accounts).filter(id => !id.startsWith('.'));
        for (const id of ids.sort((a, b) => Number(a) - Number(b))) {
          ensure(/^(?:[2-9]|[1-9][0-9])$/.test(id));
          const label = inspect(join(accounts, id), id);
          ensure(!names.has(label));
          names.add(label);
          items.push({id, name: label, dir: join(dir, 'accounts', id)});
        }
        if (!adding) return items;
        ensure(!names.has(name), duplicate);
        const id = String(Number(items.at(-1).id) + 1);
        ensure(Number(id) <= 99, '微信账户数量已达上限。');
        publish(accounts, id, name, () => { verifyRoot(); verifyAccounts(); });
        return {id, name, dir: join(dir, 'accounts', id)};
      });
    }, rootId));
  }
  return {list: () => access(null, false), add: name => access(name, true)};
}
