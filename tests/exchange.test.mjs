import { strict as assert } from 'node:assert';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp, {
  chmod, link, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createExchange } from '../fpk/app/gateway/exchange.mjs';

const base = '/app/wxdesk/api/files';
const upload = name => '/upload?' + new URLSearchParams({ name });
const download = (name, box = 'inbox') => '/download?' + new URLSearchParams({ name, box });

async function fixture(t) {
  const temp = await mkdtemp(join(tmpdir(), 'wxdesk-exchange-'));
  const share = join(temp, 'share');
  const root = join(temp, 'share-link');
  const inbox = join(share, '收件');
  const outbox = join(share, '待发送');
  const stage = join(share, '.wxdesk-uploads');
  const outside = join(temp, 'unrelated');
  await mkdir(share);
  await mkdir(outside);
  await symlink(share, root, 'dir');
  await writeFile(join(outside, 'other'), 'PRIVATE');
  const handler = createExchange(root);
  const controller = new AbortController();
  let active = true;
  const server = createServer((req, res) => handler(req, res, {
    isActive: () => active, signal: controller.signal,
  }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await closed;
    await rm(temp, { recursive: true, force: true });
  });
  function begin(path, method = 'GET', headers = {}) {
    const req = request({ host: '127.0.0.1', port: server.address().port,
      path: base + path, method, headers, agent: false });
    req.setTimeout(4000, () => req.destroy(new Error('Request timed out')));
    const result = (async () => {
      const [res] = await once(req, 'response');
      const chunks = [];
      for await (const chunk of res) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      assert.match(res.headers['cache-control'], /no-store/);
      if (res.statusCode >= 400) {
        assert.deepEqual(Object.keys(JSON.parse(body)), ['error']);
        assert.match(JSON.parse(body).error, /[\u4e00-\u9fff]/);
        assert.ok(!body.includes(temp) && !body.includes('PRIVATE'));
      }
      return { status: res.statusCode, body, headers: res.headers };
    })();
    return { req, result };
  }
  function send(path = '', data) {
    const action = data === undefined ? begin(path) :
      begin(path, 'POST', { 'Content-Length': Buffer.byteLength(data) });
    action.req.end(data);
    return action.result;
  }
  async function partial() {
    const action = begin(upload('test.bin'), 'POST', { 'Content-Length': 8 });
    action.req.write('1234');
    for (let i = 0; i < 150; i++) {
      const [name] = await readdir(stage).catch(() => []);
      if (name && (await stat(join(stage, name))).size === 4) return { ...action, name };
      await delay(10);
    }
    assert.fail('Upload did not reach private staging');
  }
  return { send, begin, partial, controller, deactivate: () => { active = false; },
    share, root, inbox, outbox, stage, outside };
}

test('binary files round-trip through a trusted share link with existing permissions preserved', async t => {
  const { send, inbox, outbox, stage } = await fixture(t);
  await mkdir(inbox);
  await chmod(inbox, 0o750);
  await writeFile(join(inbox, '报告.pdf'), 'hello');
  const name = "设备 + (1)'%.bin";
  const bytes = Buffer.from([0, 1, 2, 124, 255]);
  const result = await send(upload(name), bytes);
  assert.equal(result.status, 201);
  assert.equal(JSON.parse(result.body).file.size, bytes.length);
  assert.equal((await stat(join(outbox, name))).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(stage), []);
  assert.equal((await stat(stage)).mode & 0o777, 0o700);
  const { files } = JSON.parse((await send()).body);
  assert.equal(files.length, 2);
  assert.deepEqual(files.map(f => f.box).sort(), ['inbox', 'outbox']);
  assert.ok(files.every(f => f.size === 5 && f.mtimeMs > 0));
  assert.equal((await stat(inbox)).mode & 0o777, 0o750);
  const attachment = await send(download(name, 'outbox'));
  assert.deepEqual(attachment.body, bytes);
  assert.equal(attachment.headers['content-type'], 'application/octet-stream');
  const disposition = attachment.headers['content-disposition'];
  assert.match(disposition, /^attachment;/);
  assert.equal(decodeURIComponent(disposition.split("UTF-8''")[1]), name);
  assert.equal((await send(download('报告.pdf'))).body.toString(), 'hello');
  assert.equal((await send(upload('empty'), Buffer.alloc(0))).status, 201);
  assert.equal((await send(download('empty', 'outbox'))).body.length, 0);
});

test('rejects invalid methods, path components, header controls and duplicate query keys', async t => {
  const { send, outside } = await fixture(t);
  for (const name of ['', '.', '..', '../other', '/other', 'foo\\bar', 'a\0b', 'a\r\nb', '水'.repeat(86)]) {
    assert.equal((await send(upload(name), 'bad')).status, 400);
    assert.equal((await send(download(name))).status, 400);
  }
  assert.equal((await send(download('other', 'constructor'))).status, 400);
  assert.equal((await send(download('other') + '&name=x')).status, 400);
  assert.equal((await send('/unknown')).status, 404);
  assert.equal((await send(upload('other'))).status, 405);
  assert.equal((await send('', 'bad')).status, 405);
  assert.equal(await readFile(join(outside, 'other'), 'utf8'), 'PRIVATE');
});

test('listing and download exclude hidden entries, directories, symlinks and hard links', async t => {
  const { send, inbox, outside } = await fixture(t);
  await mkdir(inbox);
  await mkdir(join(inbox, 'sub'));
  await writeFile(join(inbox, 'sub', 'inside'), 'ignored');
  await writeFile(join(inbox, '.hidden'), 'ignored');
  await symlink(join(outside, 'other'), join(inbox, 'soft'));
  await link(join(outside, 'other'), join(inbox, 'hard'));
  assert.deepEqual(JSON.parse((await send()).body), { files: [] });
  for (const name of ['sub', '.hidden', 'soft', 'hard']) {
    assert.ok((await send(download(name))).status >= 400);
  }
});

test('no overwrite even on simultaneous upload, no implicit or oversized request bodies', async t => {
  const { send, begin, stage, outbox } = await fixture(t);
  const transfers = await Promise.all(['first', 'second'].map(text => send(upload('one'), text)));
  assert.deepEqual(transfers.map(v => v.status).sort(), [201, 409]);
  const saved = await readFile(join(outbox, 'one'), 'utf8');
  assert.equal(saved, transfers[0].status === 201 ? 'first' : 'second');
  for (const [headers, status] of [
    [{ 'Transfer-Encoding': 'chunked' }, 411], [{ 'Content-Length': 1024 ** 3 + 1 }, 413],
  ]) {
    const { req, result } = begin(upload('two'), 'POST', headers);
    req.end('x');
    assert.equal((await result).status, status);
  }
  assert.deepEqual(await readdir(stage), []);
  assert.deepEqual(await readdir(outbox), ['one']);
});

test('refuses redirected box directories and unsafe staging directories', async t => {
  const { send, inbox, stage, outside } = await fixture(t);
  await symlink(outside, inbox, 'dir');
  assert.equal((await send()).status, 403);
  assert.equal((await send(download('other'))).status, 403);
  await mkdir(stage);
  await chmod(stage, 0o755);
  assert.equal((await send(upload('one'), 'data')).status, 403);
  assert.deepEqual(await readdir(outside), ['other']);
});

// Simulate ACL inheritance after a successful creation, before the gateway
// receives the new inode. Each test still uses real temporary files and fds.
function inheritModes(t, { ignore, replace, directory = 0o705, file = 0o700 } = {}) {
  const { mkdirSync, openSync, fchmodSync } = fs;
  const open = fsp.open;
  const changes = [];
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  t.mock.method(fs, 'mkdirSync', (path, options) => {
    const result = mkdirSync(path, options);
    if (path.endsWith('/.wxdesk-uploads')) fs.chmodSync(path, directory);
    return result;
  });
  t.mock.method(fs, 'openSync', (path, ...args) => {
    if (replace && path.endsWith('/.wxdesk-uploads')) {
      fs.renameSync(path, path + '.old');
      mkdirSync(path);
      fs.chmodSync(path, 0o705);
    }
    return openSync(path, ...args);
  });
  t.mock.method(fsp, 'open', async (path, flags, ...args) => {
    const handle = await open(path, flags, ...args);
    if (flags & fs.constants.O_EXCL) await handle.chmod(file);
    return handle;
  });
  t.mock.method(fs, 'fchmodSync', (fd, mode) => {
    const s = fs.fstatSync(fd);
    const kind = s.isDirectory() ? 'directory' : 'file';
    changes.push([kind, s.mode & 0o777, mode, s.isFile() ? s.size : null]);
    if (kind !== ignore) fchmodSync(fd, mode);
  });
  syncBuiltinESMExports();
  return changes;
}

test('new staging and upload inodes are tightened before any bytes are written', async t => {
  const { partial, stage, outbox } = await fixture(t);
  const changes = inheritModes(t);
  const { req, result, name } = await partial();
  assert.deepEqual(changes, [['directory', 0o705, 0o700, null], ['file', 0o700, 0o600, 0]]);
  assert.equal((await stat(stage)).mode & 0o777, 0o700);
  assert.equal((await stat(join(stage, name))).mode & 0o777, 0o600);
  req.end('5678');
  assert.equal((await result).status, 201);
  assert.equal((await stat(join(outbox, 'test.bin'))).mode & 0o777, 0o600);
  assert.equal(await readFile(join(outbox, 'test.bin'), 'utf8'), '12345678');
});

test('new private objects with the requested mode need no chmod', async t => {
  const { send } = await fixture(t);
  const changes = inheritModes(t, { directory: 0o700, file: 0o600 });
  assert.equal((await send(upload('ok'), 'safe')).status, 201);
  assert.deepEqual(changes, []);
});

for (const ignore of ['directory', 'file']) {
  test('an ineffective ' + ignore + ' chmod fails closed and publishes nothing', async t => {
    const { send, stage, outbox } = await fixture(t);
    const changes = inheritModes(t, { ignore });
    assert.equal((await send(upload('blocked'), 'secret')).status, 403);
    assert.equal(changes.at(-1)[0], ignore);
    assert.deepEqual(await readdir(outbox), []);
    if (ignore === 'directory') await assert.rejects(stat(stage), {code:'ENOENT'});
    else assert.deepEqual(await readdir(stage), []);
  });
}

for (const replace of [false, true]) {
  test((replace ? 'a swapped' : 'a pre-existing') + ' 0705 staging directory is never chmodded', async t => {
    const { send, stage, outbox } = await fixture(t);
    if (!replace) {
      await mkdir(stage);
      await chmod(stage, 0o705);
    }
    const changes = inheritModes(t, { replace });
    assert.equal((await send(upload('unsafe'), 'blocked')).status, 403);
    assert.deepEqual(changes, []);
    assert.equal((await stat(stage)).mode & 0o777, 0o705);
    if (replace) assert.equal((await stat(stage + '.old')).mode & 0o777, 0o705);
    assert.deepEqual(await readdir(outbox), []);
  });
}

test('multiple chunks appear as one complete file only after publication', async t => {
  const { send, partial, outbox, stage } = await fixture(t);
  const { req, result } = await partial();
  assert.deepEqual(await readdir(outbox), []);
  assert.equal((await send(download('test.bin', 'outbox'))).status, 404);
  req.end('5678');
  assert.equal((await result).status, 201);
  assert.equal((await send(download('test.bin', 'outbox'))).body.toString(), '12345678');
  assert.equal((await stat(join(outbox, 'test.bin'))).nlink, 1);
  assert.deepEqual(await readdir(stage), []);
});

for (const changeStage of [true, false]) {
  test('mid-upload permission changes block publication of ' + (changeStage ? 'staged contents' : 'the upload'), async t => {
    const { partial, stage, outbox } = await fixture(t);
    const { req, result, name } = await partial();
    if (changeStage) await chmod(stage, 0o705);
    else await chmod(join(stage, name), 0o700);
    req.end('5678');
    assert.equal((await result).status, changeStage ? 403 : 409);
    assert.deepEqual(await readdir(stage), []);
    assert.deepEqual(await readdir(outbox), []);
    assert.equal((await stat(stage)).mode & 0o777, changeStage ? 0o705 : 0o700);
  });
}

test('replacing the destination directory while writing does not redirect publication', async t => {
  const { partial, outbox, outside, stage } = await fixture(t);
  const { req, result } = await partial();
  await rename(outbox, outbox + '.old');
  await symlink(outside, outbox, 'dir');
  req.end('5678');
  assert.ok((await result).status >= 400);
  assert.deepEqual(await readdir(outside), ['other']);
  assert.deepEqual(await readdir(outbox + '.old'), []);
  assert.deepEqual(await readdir(stage), []);
});

test('moving the trusted share link during upload revokes access to the original directory', async t => {
  const { partial, root, outbox, outside, stage, send } = await fixture(t);
  const { req, result } = await partial();
  await rename(root, root + '.old');
  await symlink(outside, root, 'dir');
  req.end('5678');
  assert.equal((await result).status, 403);
  assert.equal((await send()).status, 403);
  assert.deepEqual(await readdir(stage), []);
  assert.deepEqual(await readdir(outbox), []);
  assert.deepEqual(await readdir(outside), ['other']);
});

test('a disconnected client leaves no partial file', async t => {
  const { partial, outbox, stage } = await fixture(t);
  const { req, result } = await partial();
  req.destroy();
  await assert.rejects(result);
  for (let i = 0; i < 150 && (await readdir(stage)).length; i++) await delay(10);
  assert.deepEqual(await readdir(stage), []);
  assert.deepEqual(await readdir(outbox), []);
});

test('a replaced temporary file is neither published nor followed during cleanup', async t => {
  const { partial, stage, outbox, outside } = await fixture(t);
  const { req, result, name } = await partial();
  const path = join(stage, name);
  await rename(path, path + '.old');
  await symlink(join(outside, 'other'), path);
  req.end('5678');
  assert.ok((await result).status >= 400);
  assert.deepEqual(await readdir(outbox), []);
  assert.equal(await readFile(join(outside, 'other'), 'utf8'), 'PRIVATE');
});

for (const idle of [true, false]) {
  test(idle ? 'lock cancels a stalled upload' : 'expiry prevents a partial upload from committing', async t => {
    const { partial, controller, deactivate, send, stage, outbox } = await fixture(t);
    const { req, result } = await partial();
    assert.deepEqual(JSON.parse((await send()).body), { files: [] });
    if (idle) controller.abort();
    else { deactivate(); req.end('5678'); }
    assert.equal((await result).status, 401);
    assert.deepEqual(await readdir(stage), []);
    assert.deepEqual(await readdir(outbox), []);
    assert.equal((await send()).status, 401);
  });
}
