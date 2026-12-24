// Trusted Macs prove possession of a P-256 private key. Only public keys
// and their authorization scopes survive a restart. Cookies and challenges
// remain in memory and are never stored here.
import {createPublicKey, randomBytes, verify} from 'node:crypto';
import {
  closeSync, constants as C, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync,
  readSync, realpathSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import {join} from 'node:path';

const maxDevices = 64;
const lifetime = 60_000;
const idValid = s => typeof s === 'string' && /^[0-9a-f]{32}$/.test(s);
const big = {bigint:true};
const stat = path => lstatSync(path, {...big, throwIfNoEntry:false});
const same = (a,b) => a && b && a.dev === b.dev && a.ino === b.ino;
const owned = st => st.uid === BigInt(process.getuid()) && !(st.mode & 0o077n);
const unavailable = '无法安全读取或保存受信任设备，请检查工作台私有目录和可用空间。';

export class DeviceError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
function check(ok, status = 503, text = unavailable) {
  if (!ok) throw new DeviceError(status, text);
}
function input(ok) {
  check(ok, 400, '设备请求格式无效。');
}
export function deviceOrigin(origin) {
  if (typeof origin !== 'string' || !origin.startsWith('https://') || origin.length > 300) return false;
  try { return new URL(origin).origin === origin; } catch { return false; }
}
function decode(value, min, max = min) {
  if (typeof value !== 'string' || value.length > Math.ceil(max * 4 / 3)) return;
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.length >= min && bytes.length <= max && bytes.toString('base64url') === value) return bytes;
}
function keyFromPoint(value) {
  const point = decode(value, 65);
  if (point?.[0] !== 4) return;
  try {
    return createPublicKey({format:'jwk', key:{
      kty:'EC', crv:'P-256', x:point.subarray(1,33).toString('base64url'),
      y:point.subarray(33).toString('base64url'),
    }});
  } catch { return; }
}
function proof(key, signature, fields) {
  const bytes = decode(signature, 8, 72);
  input(key && bytes);
  let ok = false;
  try { ok = verify('sha256', Buffer.from(fields.join('\n')), {key, dsaEncoding:'der'}, bytes); }
  catch { /* Do not expose OpenSSL diagnostics. */ }
  check(ok, 403, '设备签名验证失败，请重新连接。');
}

function load(file, before, account) {
  if (!before) return [];
  check(before.isFile() && owned(before) && before.nlink === 1n && before.size > 0n && before.size <= 65536n);
  const fd = openSync(file, C.O_RDONLY | C.O_NONBLOCK | C.O_NOFOLLOW);
  try {
    const s = fstatSync(fd, big);
    check(same(s, before) && owned(s) && s.nlink === 1n && s.size === before.size);
    const data = Buffer.alloc(Number(s.size) + 1);
    const n = readSync(fd, data);
    check(n === data.length - 1 && same(stat(file), s));
    const state = JSON.parse(data.toString('utf8', 0, n));
    check(state.version === 1 && typeof state.uid === 'string' && idValid(state.salt));
    // Resetting the owner or password invalidates all earlier authorizations.
    if (state.uid !== account.uid || state.salt !== account.salt) return [];
    const rows = state.devices;
    check(Array.isArray(rows) && rows.length <= maxDevices);
    const ids = new Set();
    for (const d of rows) {
      check(idValid(d.id) && !ids.has(d.id) && typeof d.desk === 'string' && /^[1-9][0-9]?$/.test(d.desk) &&
        deviceOrigin(d.origin) && typeof d.paused === 'boolean' && Number.isSafeInteger(d.createdAt) &&
        d.createdAt > 0 && decode(d.publicKey, 65)?.[0] === 4);
      ids.add(d.id);
    }
    return rows;
  } finally { closeSync(fd); }
}

// The gateway is the sole writer. The bounded read, decision and replacement
// run synchronously in one event-loop turn, without an await between them.
function save(dir, root, file, before, account, devices) {
  const tmp = join(root, '.devices-' + randomBytes(16).toString('hex'));
  const fd = openSync(tmp, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o600);
  let original, published = false;
  try {
    original = fstatSync(fd, big);
    check(original.isFile() && original.nlink === 1n && original.uid === BigInt(process.getuid()));
    if ((original.mode & 0o7777n) !== 0o600n) fchmodSync(fd, 0o600);
    check((fstatSync(fd, big).mode & 0o7777n) === 0o600n);
    writeFileSync(fd, JSON.stringify({version:1, uid:account.uid, salt:account.salt, devices}));
    fsyncSync(fd);
    const current = stat(file), staged = stat(tmp);
    check((before ? same(current, before) && current.ctimeNs === before.ctimeNs : !current) &&
      same(staged, original) && owned(staged) && staged.nlink === 1n);
    renameSync(tmp, file);
    published = true;
    if (process.platform === 'linux') fsyncSync(dir);
  } finally {
    try { if (!published && same(original, stat(tmp))) unlinkSync(tmp); }
    finally { closeSync(fd); }
  }
}

export function createDevices(stateDir, owner) {
  const pending = new Map();
  let pausePending = false;
  const initial = stat(stateDir);
  const directory = realpathSync.native(stateDir);
  function access(fn) {
    try {
      const account = owner();
      check(account && initial?.isDirectory() && same(initial, stat(stateDir)));
      const dir = openSync(directory, C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW);
      try {
        const info = fstatSync(dir, big);
        check(same(info, initial) && owned(info));
        const root = process.platform === 'linux' ? '/proc/self/fd/' + dir : directory;
        const file = join(root, 'devices.json');
        let before = stat(file);
        const rows = load(file, before, account);
        // If a lock-all write failed, never resume automatic logins in this
        // process just because the volume becomes writable again. Complete
        // the outstanding pause before processing any subsequent operation.
        if (pausePending) {
          if (rows.some(d => !d.paused)) {
            for (const d of rows) d.paused = true;
            save(dir, root, file, before, account, rows);
            before = stat(file);
          }
          pausePending = false;
        }
        return fn(rows, () => save(dir, root, file, before, account, rows));
      } finally { closeSync(dir); }
    } catch (e) {
      throw e instanceof DeviceError ? e : new DeviceError(503, unavailable);
    }
  }
  function find(rows, origin, id) {
    input(idValid(id));
    const device = rows.find(d => d.id === id);
    check(device, 401, '设备授权已失效，请重新配对。');
    check(origin === device.origin, 403, '请使用配对时的 HTTPS 地址和端口。');
    return device;
  }
  function clear(desk) {
    if (!desk) pending.clear();
    else for (const [nonce, c] of pending) if (c.desk === desk) pending.delete(nonce);
  }
  return {
    clear,
    list(desk) {
      return access(rows => rows.filter(d => d.desk === desk)
        .map(({id, origin, createdAt, paused}) => ({id, origin, createdAt, paused})));
    },
    enroll(desk, origin, {code, publicKey, signature}) {
      input(deviceOrigin(origin));
      proof(keyFromPoint(publicKey), signature, ['wxdesk-enroll-v1', origin, publicKey, code]);
      return access((rows, commit) => {
        check(rows.length < maxDevices, 409, '受信任设备已达上限，请先撤销不使用的设备。');
        const id = randomBytes(16).toString('hex');
        rows.push({id, desk, origin, publicKey, createdAt:Date.now(), paused:false});
        commit();
        return id;
      });
    },
    challenge(origin, id) {
      return access(rows => {
        const {desk} = find(rows, origin, id);
        const now = Date.now();
        let count = 0;
        for (const [nonce, c] of pending) {
          if (c.expires <= now) pending.delete(nonce);
          else if (c.id === id) count++;
        }
        check(count < 8 && pending.size < maxDevices * 8, 429, '连接请求过多，请稍后重试。');
        const nonce = randomBytes(32).toString('base64url');
        pending.set(nonce, {id, desk, origin, expires:now + lifetime});
        return nonce;
      });
    },
    login(origin, {id, nonce, intent, signature}, available) {
      input(decode(nonce, 32) && ['auto', 'manual'].includes(intent));
      return access((rows, commit) => {
        const device = find(rows, origin, id);
        const challenge = pending.get(nonce);
        check(challenge && challenge.id === id && challenge.origin === origin &&
          challenge.desk === device.desk && challenge.expires > Date.now(), 409, '验证请求已失效，请重新连接。');
        // A failed signature also consumes its challenge.
        pending.delete(nonce);
        proof(keyFromPoint(device.publicKey), signature, ['wxdesk-login-v1', origin, id, nonce, intent]);
        check(!device.paused || intent === 'manual', 423, '管理员已锁定全部会话，请手动连接。');
        check(available(device.desk), 503, '此微信账号的存储暂不可用，请在飞牛上检查授权。');
        if (device.paused) { device.paused = false; commit(); }
        return device.desk;
      });
    },
    revoke(desk, id) {
      input(idValid(id));
      access((rows, commit) => {
        const i = rows.findIndex(d => d.id === id && d.desk === desk);
        check(i >= 0, 404, '此账号没有该设备。');
        rows.splice(i, 1);
        commit();
      });
      for (const [nonce, c] of pending) if (c.id === id) pending.delete(nonce);
    },
    pauseAll() {
      clear();
      pausePending = true;
      access(() => {});
    },
  };
}
