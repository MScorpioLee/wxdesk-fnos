// Session and CSRF checks belong to the gateway. Never accept filesystem paths
// from clients, and never traverse links below the provisioned fnOS share.
import { randomUUID } from 'node:crypto';
import {
  closeSync, constants as C, fchmodSync, fstatSync, linkSync, lstatSync, mkdirSync,
  openSync, realpathSync, rmdirSync, unlinkSync,
} from 'node:fs';
import { lstat, open, opendir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const endpoint = '/app/wxdesk/api/files';
const boxes = { inbox: '收件', outbox: '待发送' };
const maxBytes = 1024 ** 3;
const big = { bigint: true };
const headers = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; sandbox",
  'Referrer-Policy': 'no-referrer',
};
const json = (res, status, data) => {
  res.writeHead(status, { ...headers, 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
};
const problems = {
  400: '文件名或请求参数无效。', 401: '会话已锁定，请重新解锁。',
  403: '无法安全访问收发目录，请检查目录和权限。', 404: '文件或接口不存在。',
  405: '不支持此请求方式。', 409: '文件已存在或已发生变化，请刷新后重试。',
  411: '请提供文件大小。', 413: '文件不能超过 1 GiB。',
  500: '文件传输失败，请检查存储状态。', 507: '存储空间或配额不足。',
};
const filesystemError = {
  EEXIST: 409, ENOENT: 404, ENOSPC: 507, EDQUOT: 507,
  EACCES: 403, EPERM: 403, ELOOP: 403, ENOTDIR: 403, EXDEV: 403, EROFS: 403,
};
class Rejected extends Error {
  constructor(status) { super(problems[status]); this.status = status; }
}
function requireThat(ok, status) {
  if (!ok) throw new Rejected(status);
}
function validName(name) {
  return typeof name === 'string' && name.trim().length > 0 && !name.startsWith('.') &&
    Buffer.byteLength(name) <= 255 && !/[/\\:\p{Cc}\u2028-\u202e\u2066-\u2069\ufffd]/u.test(name);
}
const same = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino;
const owned = s => s.uid === BigInt(process.getuid());
const mode = s => s.mode & 0o7777n;
const ordinary = (s, dir) => s.isFile() && s.nlink === 1n && s.dev === dir.id.dev;
const describe = (box, name, s) => ({
  name, size: Number(s.size), mtimeMs: Number(s.mtimeNs) / 1e6, box,
});

// A directory handle pins the selected inode across asynchronous operations.
// Only the trusted root can be a fnOS-managed symlink. Never chmod existing ACLs.
function pinDirectory(path, fds, { parent, privateOnly = false, shareLink } = {}) {
  let created;
  if (parent) {
    try {
      mkdirSync(path, { mode: 0o700 });
      if (privateOnly) created = lstatSync(path, big);
    }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  const fd = openSync(path, C.O_DIRECTORY | C.O_RDONLY | C.O_NOFOLLOW);
  fds.push(fd);
  const id = fstatSync(fd, big);
  requireThat(id.isDirectory() && (!parent || id.dev === parent.id.dev), 403);
  const anchored = process.platform === 'linux' ? '/proc/self/fd/' + fd : realpathSync.native(path);
  const verifyPath = () => {
    parent?.verify();
    if (shareLink) requireThat(realpathSync.native(shareLink) === path, 403);
    const current = lstatSync(path, big);
    requireThat(same(id, current), 403);
    if (process.platform !== 'linux') requireThat(realpathSync.native(path) === anchored, 403);
    return current;
  };
  const verify = () => {
    const current = verifyPath();
    if (privateOnly) requireThat(owned(current) && mode(current) === 0o700n, 403);
  };
  if (created) {
    // fnOS can add inherited permissions despite mkdir's requested mode.
    // Only tighten the newly created staging inode, never an existing ACL.
    requireThat(created.isDirectory() && owned(created) && owned(id) && same(id, created), 403);
    requireThat(owned(verifyPath()), 403);
    try {
      if (mode(id) !== 0o700n) {
        fchmodSync(fd, 0o700);
        const result = fstatSync(fd, big);
        requireThat(same(id, result) && owned(result) && mode(result) === 0o700n, 403);
      }
      verify();
    } catch (e) {
      // A failed first attempt must not strand an unsafe empty staging area.
      try { if (owned(verifyPath())) rmdirSync(path); } catch {}
      throw e;
    }
  } else verify();
  return { path: anchored, id, verify };
}

async function list(box, dir, check, files) {
  for await (const entry of await opendir(dir.path)) {
    check();
    if (!validName(entry.name) || !entry.isFile()) continue;
    try {
      const info = await lstat(join(dir.path, entry.name), big);
      if (ordinary(info, dir)) files.push(describe(box, entry.name, info));
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }
  dir.verify();
}

async function download(res, dir, name, check, signal) {
  const path = join(dir.path, name);
  const before = await lstat(path, big);
  requireThat(ordinary(before, dir), 404);
  const file = await open(path, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
  const verifyFile = async () => {
    const current = await file.stat(big);
    requireThat(ordinary(current, dir) && same(current, before) &&
      current.ctimeNs === before.ctimeNs && current.size === before.size, 409);
    check();
  };
  try {
    await verifyFile();
    dir.verify();
    const encoded = encodeURIComponent(name).replace(/['()*]/g,
      c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
    res.writeHead(200, {
      ...headers, 'Content-Type': 'application/octet-stream',
      'Content-Length': String(before.size),
      'Content-Disposition': "attachment; filename=\"download\"; filename*=UTF-8''" + encoded,
    });
    if (!before.size) return res.end();
    await pipeline(file.createReadStream({ autoClose: false, end: Number(before.size) - 1 }),
      async function* (source) {
        for await (const chunk of source) {
          await verifyFile();
          yield chunk;
        }
      }, res, { signal });
  } finally {
    await file.close();
  }
}

async function receive(req, file, length, check, signal) {
  // Allow an idle upload to be cancelled immediately without destroying the
  // response socket before the gateway can return a localized error.
  const input = new PassThrough();
  const stop = () => input.destroy(new Rejected(401));
  const disconnected = () => input.destroy(new Rejected(400));
  signal?.addEventListener('abort', stop, { once: true });
  req.once('aborted', disconnected);
  req.once('error', disconnected);
  let count = 0;
  try {
    check();
    req.pipe(input);
    for await (const chunk of input) {
      check();
      count += chunk.length;
      requireThat(count <= length, 400);
      await file.writeFile(chunk);
    }
    requireThat(count === length, 400);
    await file.sync();
  } finally {
    req.unpipe(input);
    signal?.removeEventListener('abort', stop);
    req.off('aborted', disconnected);
    req.off('error', disconnected);
    input.destroy();
  }
}

async function upload(req, dir, stage, name, check, signal) {
  const raw = req.headers['content-length'];
  requireThat(typeof raw === 'string' && /^(0|[1-9]\d*)$/.test(raw), 411);
  requireThat(!req.headers['transfer-encoding'], 400);
  const length = Number(raw);
  requireThat(length <= maxBytes, 413);
  const dest = join(dir.path, name);
  requireThat(!lstatSync(dest, { throwIfNoEntry: false }), 409);
  const tmp = join(stage.path, randomUUID());
  const file = await open(tmp, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, 0o600);
  let original;
  try {
    original = fstatSync(file.fd, big);
    const privateFile = s => ordinary(s, stage) && owned(s) && same(original, s) && mode(s) === 0o600n;
    stage.verify();
    requireThat(ordinary(original, stage) && owned(original) && original.size === 0n &&
      same(original, lstatSync(tmp, big)), 403);
    // O_EXCL guarantees this is our new file. Verify the actual result of
    // fchmod before consuming a single byte, including on ACL-backed shares.
    if (mode(original) !== 0o600n) fchmodSync(file.fd, 0o600);
    const ready = fstatSync(file.fd, big);
    requireThat(privateFile(ready) && ready.size === 0n && same(ready, lstatSync(tmp, big)), 403);
    await receive(req, file, length, check, signal);
    const finished = await file.stat(big);
    requireThat(privateFile(finished) && finished.size === BigInt(length), 409);
    check();
    stage.verify();
    dir.verify();
    const source = lstatSync(tmp, big);
    requireThat(privateFile(source) &&
      source.ctimeNs === finished.ctimeNs, 409);
    // link(2) publishes all bytes at once and fails if any destination exists.
    // Keep this commit and the removal of the private name in one event-loop turn.
    linkSync(tmp, dest);
    return describe('outbox', name, finished);
  } finally {
    try {
      // If the trusted share link was retargeted, clean the original staging
      // directory only. On macOS there is no /proc/self/fd directory anchor.
      if (process.platform !== 'linux') {
        requireThat(realpathSync.native(stage.path) === stage.path &&
          same(stage.id, lstatSync(stage.path, big)), 403);
      }
      if (same(original, lstatSync(tmp, { ...big, throwIfNoEntry: false }))) unlinkSync(tmp);
    } finally {
      await file.close();
    }
  }
}

export function createExchange(root, folder = '.') {
  requireThat(folder === '.' || /^[一-鿿a-zA-Z0-9_-]{1,48}$/u.test(folder), 403);
  requireThat(isAbsolute(root), 403);
  const canonical = realpathSync.native(root);
  const identity = lstatSync(canonical, big);
  requireThat(identity.isDirectory(), 403);
  return async (req, res, { isActive, signal }) => {
    const fds = [];
    const check = () => {
      requireThat(!signal?.aborted && isActive(), 401);
      requireThat(!res.destroyed && !req.aborted, 400);
    };
    try {
      check();
      const split = req.url.indexOf('?');
      const path = split === -1 ? req.url : req.url.slice(0, split);
      const query = new URLSearchParams(split === -1 ? '' : req.url.slice(split + 1));
      const isList = path === endpoint;
      const isUpload = path === endpoint + '/upload';
      requireThat(isList || isUpload || path === endpoint + '/download', 404);
      requireThat(req.method === (isUpload ? 'POST' : 'GET'), 405);
      requireThat(query.size === (isList ? 0 : isUpload ? 1 : 2), 400);
      const name = query.get('name');
      const box = isUpload ? 'outbox' : query.get('box');
      requireThat(isList || (validName(name) && Object.hasOwn(boxes, box)), 400);
      const anchor = pinDirectory(canonical, fds, { shareLink: root });
      requireThat(same(anchor.id, identity), 403);
      const share = folder === '.' ? anchor :
        pinDirectory(join(anchor.path, folder), fds, { parent: anchor });
      const child = (label, privateOnly = false) =>
        pinDirectory(join(share.path, label), fds, { parent: share, privateOnly });
      if (isList) {
        const files = [];
        for (const [key, label] of Object.entries(boxes)) {
          await list(key, child(label), check, files);
        }
        check();
        files.sort((a, b) => b.mtimeMs - a.mtimeMs);
        return json(res, 200, { files });
      }
      const dir = child(boxes[box]);
      if (isUpload) {
        const file = await upload(req, dir, child('.wxdesk-uploads', true), name, check, signal);
        return json(res, 201, { ok: true, file });
      }
      await download(res, dir, name, check, signal);
    } catch (e) {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) return res.destroy();
      if (!req.complete) res.setHeader('Connection', 'close');
      const status = e instanceof Rejected ? e.status : filesystemError[e.code] ?? 500;
      json(res, status, { error: problems[status] });
    } finally {
      for (const fd of fds.reverse()) closeSync(fd);
    }
  };
}
