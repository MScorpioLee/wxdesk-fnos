import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const install = fileURLToPath(new URL('../fpk/cmd/install_callback', import.meta.url));
const main = fileURLToPath(new URL('../fpk/app/gateway/main.mjs', import.meta.url));
const preload=new URL('./loopback-only.mjs',import.meta.url).href;
const PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
const app = '/app/wxdesk/';
const uid = process.getuid?.();
const gid = process.getgid?.();
const skip = !uid || !gid ? 'Run as a non-root Unix package user' : false;
const mode = async path => (await lstat(path)).mode & 0o777;

async function provision(t, legacy=true) {
  // Unix socket names are short on Darwin. No real fnOS environment is inherited.
  const temp = await mkdtemp('/tmp/wxd-');
  const dir = join(temp, 'var');
  const target = join(temp, 'app');
  const share = join(temp, 'share');
  t.after(() => rm(temp, { recursive: true, force: true }));
  for (const path of [dir, target, share]) await mkdir(path, { mode: 0o700 });
  const initialize = () => promisify(execFile)('/bin/bash', [install], {
    cwd: temp, timeout: 5000, env: {
      PATH, TRIM_UID: String(uid), TRIM_GID: String(gid), TRIM_APPDEST: target,
      TRIM_PKGVAR: dir, TRIM_DATA_SHARE_PATHS: share,
    },
  });
  if(legacy){
    await mkdir(join(dir,'profile','home'),{mode:0o700,recursive:true});
    await mkdir(join(share,'收件'));await mkdir(join(share,'待发送'));
  }
  await initialize();
  return { initialize, dir, target, share, secret: join(dir, 'internal', 'password') };
}

test('fnOS legacy upgrade and re-entry preserves identity, existing data and share permissions', { skip }, async t => {
  const { initialize, dir, share, secret } = await provision(t);
  const key = await readFile(secret, 'utf8');
  assert.ok(/^[a-f0-9]{64}$/.test(key));
  const profile = join(dir, 'profile/home/marker');
  const inbox = join(share, '收件');
  const attachment = join(inbox, 'sample.txt');
  await writeFile(profile, 'session');
  await writeFile(attachment, 'attachment');
  await chmod(inbox, 0o750);
  await initialize();
  assert.ok((await readFile(secret, 'utf8')) === key, 'Reinstall rotated the internal key');
  assert.equal(await readFile(profile, 'utf8'), 'session');
  assert.equal(await readFile(attachment, 'utf8'), 'attachment');
  assert.equal(await mode(inbox), 0o750);
  assert.ok((await lstat(join(share, '待发送'))).isDirectory());
  for (const name of ['gateway', 'profile', 'profile/home', 'internal', 'transport']) {
    assert.equal(await mode(join(dir, name)), 0o700);
  }
  for (const [name, id] of [['uid', uid], ['gid', gid]]) {
    assert.equal(await readFile(join(dir, 'internal', name), 'utf8'), String(id));
  }
  assert.equal(await mode(secret), 0o600);
  await writeFile(secret, 'invalid');
  await assert.rejects(initialize);
  assert.equal(await readFile(secret, 'utf8'), 'invalid');
});

async function send(socketPath, path, { headers = {}, body } = {}) {
  const req = request({
    socketPath, path, agent: false, method: body === undefined ? 'GET' : 'POST',
    headers: { Host: 'nas.test', ...headers },
    signal: AbortSignal.timeout(5000),
  });
  const response = once(req, 'response');
  req.end(body);
  const [res] = await response;
  const chunks = [];
  for await (const chunk of res) chunks.push(chunk);
  return { status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) };
}

test('native gateway serves files independently, proxies a Unix desktop and stops privately',
  { skip, timeout: 20000 }, async t => {
    const { dir, target, share, secret } = await provision(t);
    const front = join(target, 'app.sock');
    const control = join(dir, 'gateway/control.sock');
    const desktop = join(dir, 'transport/desktop.sock');
    const holder=createServer();
    holder.listen(0,'127.0.0.1');
    await once(holder,'listening');
    const port=holder.address().port;
    await writeFile(join(dir,'internal/forward_port'),String(port));
    await new Promise(resolve=>holder.close(resolve));
    const child = spawn(process.execPath, ['--import',preload,main], {
      cwd: target, stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH, WXDESK_DIR: dir, WXDESK_TARGET: target, WXDESK_SHARE: share },
    });
    const exited = once(child, 'exit');
    const calls = [];
    const upstream = createServer((req, res) => {
      calls.push({ url: req.url, headers: req.headers });
      res.end('mock desktop');
    });
    try {
      const started = once(child.stdout, 'data', { signal: AbortSignal.timeout(5000) });
      await Promise.race([started, exited.then(() => assert.fail('Native gateway exited during startup'))]);
      assert.equal(await mode(front), 0o660);
      assert.equal(await mode(control), 0o600);
      const health = await send(front, '/healthz');
      assert.equal(health.status, 200);
      assert.deepEqual(JSON.parse(health.body), { ok: true, mode: 'native' });
      assert.equal((await send(front, app)).status, 403);
      const identity = { 'X-Trim-Userid': '1001', 'X-Trim-Isadmin': 'true' };
      const writes = { ...identity, Origin: 'https://nas.test', 'X-Wxdesk': '1',
        'Content-Type': 'application/json' };
      const setup = await send(front, app + 'api/setup', { headers: writes,
        body: JSON.stringify({ password: 'A1-' + randomBytes(24).toString('base64url') }) });
      assert.equal(setup.status, 200);
      const Cookie = setup.headers['set-cookie'][0].split(';')[0];
      const get = path => send(front, app + path, { headers: { ...identity, Cookie } });
      const state=JSON.parse((await get('api/status')).body);
      assert.equal(state.ready,false);
      assert.equal(state.forwardMode,'auto');
      assert.equal(state.forwardPort,port);
      const local=async headers=>{
        const req=request({host:'127.0.0.1',port,path:app+'api/status',agent:false,headers:{Host:'nas.test',...headers}});
        const reply=once(req,'response');
        req.end();
        const [response]=await reply;
        response.resume();
        return response.statusCode;
      };
      assert.equal(await local({'X-Forwarded-Proto':'http'}),403);
      assert.equal(await local({'X-Forwarded-Proto':'https'}),200);
      assert.equal((await get('stream/')).status, 503);

      const name = '测试附件.bin';
      const data = Buffer.from([0, 127, 255, 2]);
      const upload = app + 'api/files/upload?' + new URLSearchParams({ name });
      const uploadHeaders = { ...writes, Cookie, 'Content-Type': 'application/octet-stream',
        'Content-Length': data.length };
      assert.equal((await send(front, upload, {
        headers: { ...uploadHeaders, 'X-Wxdesk': '0' }, body: data,
      })).status, 403);
      assert.equal((await send(front, upload, { headers: uploadHeaders, body: data })).status, 201);
      assert.deepEqual(await readFile(join(share, '待发送', name)), data);
      await writeFile(join(share, '收件', name), data);
      const { files } = JSON.parse((await get('api/files')).body);
      assert.deepEqual(files.map(f => f.box).sort(), ['inbox', 'outbox']);
      const download = 'api/files/download?' + new URLSearchParams({ name, box: 'inbox' });
      assert.deepEqual((await get(download)).body, data);

      upstream.listen(desktop);
      await once(upstream, 'listening');
      assert.equal(JSON.parse((await get('api/status')).body).ready, true);
      assert.equal((await get('stream/')).body.toString(), 'mock desktop');
      const internal = await readFile(secret, 'utf8');
      const expected = 'Basic ' + Buffer.from('wxdesk:' + internal).toString('base64');
      assert.equal(calls.length, 2);
      for (const { url, headers } of calls) {
        assert.equal(url, app + 'stream/');
        assert.ok(headers.authorization === expected, 'Missing desktop credentials');
        assert.ok(!headers.cookie && !headers['x-trim-userid']);
      }

      assert.equal((await send(front, app + 'api/lock', {
        headers: { ...writes, Cookie }, body: '{}',
      })).status, 200);
      for (const path of ['api/files', download, 'stream/']) assert.equal((await get(path)).status, 401);
      assert.equal(calls.length, 2);
      assert.equal((await send(front, '/stop', { headers: identity, body: '' })).status, 404);
      assert.equal((await send(control, '/stop')).status, 404);
      assert.equal((await send(control, '/stop', { body: '' })).status, 204);
      assert.deepEqual(await exited, [0, null]);
      await assert.rejects(local({'X-Forwarded-Proto':'https'}));
      for (const path of [front, control]) await assert.rejects(lstat(path), { code: 'ENOENT' });
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        await exited;
      }
      if (upstream.listening) await new Promise(resolve => upstream.close(resolve));
    }
  });

test('native rejects port conflicts without relying on obsolete mode or address settings',{skip,timeout:12000},async t=>{
  const {dir,target,share}=await provision(t,false);
  const holder=createServer();
  holder.listen(0,'127.0.0.1');
  await once(holder,'listening');
  t.after(()=>holder.close());
  await writeFile(join(dir,'internal/forward_port'),String(holder.address().port));
  await writeFile(join(dir,'internal/forward_mode'),'off');
  await writeFile(join(dir,'internal/forward_ip'),'203.0.113.8');
  const child=spawn(process.execPath,['--import',preload,main],{
    cwd:target,stdio:['ignore','pipe','pipe'],
    env:{PATH,WXDESK_DIR:dir,WXDESK_TARGET:target,WXDESK_SHARE:share}
  });
  t.after(()=>{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGTERM')});
  let message='';
  child.stderr.on('data',chunk=>message+=chunk);
  assert.equal((await once(child,'close'))[0],1);
  assert.match(message,/服务转发端口已占用/);
  await assert.rejects(lstat(join(target,'app.sock')),{code:'ENOENT'});
});
