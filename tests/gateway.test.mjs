import { strict as assert } from 'node:assert';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createGateway } from '../fpk/app/gateway/server.mjs';

const loopback = '127.0.0.1';
const prefix = '/app/wxdesk/';
const origin = 'https://nas.test';
const wsPath = 'stream/api/websockets';
const otherUser = { 'X-Trim-Userid': '1002' };
const wsAccept = key => createHash('sha1')
  .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');

function accepted({ status }) {
  assert.ok(status >= 200 && status < 300, `Expected success, received HTTP ${status}`);
}

function denied({ status }) {
  assert.ok(status >= 400, `Expected rejection, received HTTP ${status}`);
}

function sessionCookie(response) {
  accepted(response);
  const [cookie] = response.headers['set-cookie'] ?? [];
  assert.ok(cookie, 'Session cookie missing');
  assert.match(cookie, /;\s*Secure(?:;|$)/i);
  assert.match(cookie, /;\s*HttpOnly(?:;|$)/i);
  assert.match(cookie, /;\s*SameSite=Strict(?:;|$)/i);
  assert.match(cookie, /^[^=;]+=.+?;/);
  return cookie.split(';')[0];
}

async function listen(server) {
  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  server.listen(0, loopback);
  await once(server, 'listening');
  return {
    port: server.address().port,
    async close() {
      const closed = new Promise(resolve => server.close(resolve));
      for (const socket of sockets) socket.destroy();
      await closed;
    },
  };
}

// The upstream records only requests received over this test's loopback port.
async function fixture(t, environment) {
  const stateDir = await mkdtemp(join(tmpdir(), 'wxdesk-test-'));
  const password = 'A1-' + randomBytes(24).toString('base64url');
  const internalPassword = randomBytes(32).toString('base64url');
  const received = [];
  const upstream = createServer((req, res) => {
    received.push(req);
    res.end('desktop');
  });
  upstream.on('upgrade', (req, socket) => {
    received.push(req);
    const accept = wsAccept(req.headers['sec-websocket-key']);
    socket.on('end', () => socket.end());
    socket.resume();
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\n' +
      `Upgrade: websocket\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  });
  const backend = await listen(upstream);
  const start = async () => listen(await createGateway({
    stateDir, upstreamPort: backend.port, internalPassword, lifetimeMs: 120000, environment,
  }));
  let gateway;
  t.after(async () => {
    await gateway?.close();
    await backend.close();
    await rm(stateDir, { recursive: true, force: true });
  });
  gateway = await start();

  async function send(path, { method = 'GET', headers = {}, body, ws = false } = {}) {
    const key = ws ? randomBytes(16).toString('base64') : undefined;
    const fields = {
      Host: 'nas.test', 'X-Trim-Userid': '1001', 'X-Trim-Isadmin': 'true',
      ...(ws || method === 'POST' ? { Origin: origin } : {}),
      ...(method === 'POST' ? { 'X-Wxdesk': '1', 'Content-Type': 'application/json' } : {}),
      ...(ws ? { Connection: 'Upgrade', Upgrade: 'websocket',
        'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13' } : {}),
      ...headers,
    };
    for (const name in fields) if (fields[name] === undefined) delete fields[name];
    const response = await new Promise((resolve, reject) => {
      const req = request({ host: loopback, port: gateway.port, agent: false,
        method, path: prefix + path, headers: fields });
      req.setTimeout(5000, () => req.destroy(new Error('Gateway request timed out')));
      req.once('error', reject);
      req.once('upgrade', (res, socket) => {
        socket.setTimeout(0);
        socket.resume();
        resolve({ status: res.statusCode, headers: res.headers, body: '', socket });
      });
      req.once('response', res => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', part => { data += part; });
        res.once('error', reject);
        res.once('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
      });
      req.end(body);
    });
    if (response.socket) assert.equal(response.headers['sec-websocket-accept'], wsAccept(key));
    const wire = JSON.stringify([response.headers, response.body]);
    assert.ok(!wire.includes(password) && !wire.includes(internalPassword), 'Password leaked in response');
    return response;
  }
  const post = (action, data = {}, headers) => send('api/' + action,
    { method: 'POST', body: JSON.stringify(data), headers });
  const setup = async () => sessionCookie(await post('setup', { password }));
  const restart = async () => {
    await gateway.close();
    gateway = await start();
  };
  function checkUpstream(req, path) {
    assert.equal(req.url, prefix + path);
    const expected = 'Basic ' + Buffer.from('wxdesk:' + internalPassword).toString('base64');
    assert.ok(req.headers.authorization === expected, 'Incorrect upstream authentication');
    assert.ok(!req.headers.cookie, 'NAS cookies forwarded upstream');
    assert.ok(!Object.keys(req.headers).some(k => k.startsWith('x-trim-')), 'NAS identity forwarded');
  }
  return { send, post, setup, restart, checkUpstream, received, password, stateDir };
}

test('display controls use a same-origin script without widening the stream proxy', async t => {
  const {send, received} = await fixture(t);
  const shell=await send('');
  accepted(shell);
  assert.match(shell.body, /src="\/app\/wxdesk\/display\.js" defer/);
  assert.match(shell.body, /<select id="display-mode".* hidden>/);
  assert.match(shell.headers['content-security-policy'],/script-src 'self';/);
  const script=await send('display.js');
  accepted(script);
  assert.match(script.headers['content-type'], /^text\/javascript/);
  assert.match(script.body,/wxdeskDisplay/);
  denied(await send('display.js',{headers:{'X-Trim-Userid':undefined}}));
  denied(await send('stream/display.js'));
  assert.equal(received.length,0);
});

test('status and initial setup require a numeric fnOS administrator identity', async t => {
  const { send, post, password, received } = await fixture(t);
  for (const headers of [
    { 'X-Trim-Userid': undefined }, { 'X-Trim-Userid': 'invalid' },
    { 'X-Trim-Isadmin': undefined }, { 'X-Trim-Isadmin': 'false' },
  ]) {
    denied(await send('api/status', { headers }));
    denied(await post('setup', { password }, headers));
  }
  const initial = await send('api/status');
  accepted(initial);
  const state = JSON.parse(initial.body);
  assert.equal(state.setup, true);
  assert.equal(state.unlocked, false);
  denied(await send('stream/'));
  assert.equal(received.length, 0);
});

test('setup enforces origin, JSON, request header and password length', async t => {
  const { send, post, password } = await fixture(t);
  for (const headers of [
    { Origin: undefined }, { Origin: 'https://other.test' },
    { 'X-Wxdesk': undefined }, { 'X-Wxdesk': '0' }, { 'Content-Type': 'text/plain' },
  ]) denied(await post('setup', { password }, headers));
  denied(await send('api/setup', { method: 'POST', body: '{' }));
  for (const invalid of ['Abc12', 'abcd🔒', 'abcdef', '123456', '!!!!!!', '1' + 'a'.repeat(128)]) {
    const response = await post('setup', { password: invalid });
    assert.equal(response.status, 400);
    assert.match(JSON.parse(response.body).error, /6–128/);
  }
  accepted(await post('setup', { password: '1' + 'a'.repeat(127) }));
});

test('a six-character password can set up and unlock the same workbench after locking', async t => {
  const { send, post } = await fixture(t);
  const password = 'Abcd12';
  const first = sessionCookie(await post('setup', { password }));
  accepted(await post('lock', {}, { Cookie: first }));
  denied(await send('stream/', { headers: { Cookie: first } }));
  assert.equal((await post('unlock', { password: 'Abc12' })).status, 400);
  assert.equal((await post('unlock', { password: '123456' })).status, 400);
  const Cookie = sessionCookie(await post('unlock', { password }));
  assert.notEqual(Cookie, first);
  accepted(await send('stream/', { headers: { Cookie } }));
});

test('the first administrator stays bound after restart and the password is not stored in cleartext', async t => {
  const { post, setup, password, restart, stateDir, send } = await fixture(t);
  const previousCookie = await setup();
  await restart();
  denied(await send('stream/', { headers: { Cookie: previousCookie } }));
  for (const entry of await readdir(stateDir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) {
      const data = await readFile(join(entry.parentPath, entry.name));
      assert.ok(!data.includes(password), 'Plaintext password found in state');
    }
  }
  denied(await post('setup', { password }, otherUser));
  denied(await post('unlock', { password }, otherUser));
  denied(await post('setup', { password }));
  const Cookie = sessionCookie(await post('unlock', { password }));
  const state = JSON.parse((await send('api/status', { headers: { Cookie } })).body);
  assert.equal(state.setup, false);
  assert.equal(state.unlocked, true);
  assert.equal(state.ready, true);
  accepted(await send('stream/', { headers: { Cookie } }));
  accepted(await post('lock', {}, { Cookie }));
  denied(await post('unlock', { password: 'B2-' + randomBytes(20).toString('hex') }));
  denied(await send('stream/', { headers: { Cookie } }));
});

test('LAN HTTP requires a private host and an entirely private proxy chain', async t => {
  const { send, post, password } = await fixture(t);
  const lan = { Host: '192.168.5.1:5666', Origin: 'http://192.168.5.1:5666',
    'X-Forwarded-Proto': 'http', 'X-Forwarded-For': '192.168.5.2, 10.1.2.3' };
  for (const overrides of [
    { 'X-Forwarded-For': undefined },
    { 'X-Forwarded-For': '203.0.113.18, 10.1.2.3' },
    { Host: 'nas.test', Origin: 'http://nas.test' },
  ]) denied(await post('setup', { password }, { ...lan, ...overrides }));
  const setup = await post('setup', { password }, lan);
  accepted(setup);
  const Cookie = setup.headers['set-cookie'][0].split(';')[0];
  accepted(await send('stream/', { headers: { ...lan, Cookie } }));
  denied(await send('stream/', { headers: { ...lan, Cookie, 'X-Real-IP': '203.0.113.18' } }));
});

test('HTTP proxy checks session ownership and sends only internal credentials', async t => {
  const { send, setup, received, checkUpstream } = await fixture(t);
  const Cookie = await setup();
  for (const headers of [
    {}, { Cookie, ...otherUser }, { Cookie, 'X-Trim-Isadmin': 'false' },
  ]) denied(await send('stream/', { headers }));
  assert.equal(received.length, 0);
  const path = 'stream/app.js?v=3';
  const result = await send(path, { headers: {
    Cookie: 'nas_session=dummy; ' + Cookie,
    Authorization: 'Bearer dummy', 'X-Trim-Username': 'test-user',
  } });
  accepted(result);
  assert.equal(result.body, 'desktop');
  assert.equal(received.length, 1);
  checkUpstream(received[0], path);
});

test('WebSocket upgrade requires the right origin and cookie, lock disconnects the desktop', async t => {
  const { send, post, setup, received, checkUpstream } = await fixture(t);
  const Cookie = await setup();
  const connect = headers => send(wsPath, { ws: true, headers });
  for (const headers of [
    {}, { Cookie, ...otherUser }, { Cookie, Origin: undefined }, { Cookie, Origin: 'https://other.test' },
  ]) denied(await connect(headers));
  assert.equal(received.length, 0);
  const { socket, status } = await connect({ Cookie, Authorization: 'Bearer dummy' });
  assert.equal(status, 101);
  assert.equal(received.length, 1);
  checkUpstream(received[0], wsPath);
  const closed = once(socket, 'close', { signal: AbortSignal.timeout(4000) });
  accepted(await post('lock', {}, { Cookie }));
  await closed;
  denied(await connect({ Cookie }));
  denied(await send('stream/', { headers: { Cookie } }));
  assert.equal(received.length, 1);
});

test('one of two connected screens can detach without putting the other in background',async t=>{
  const changes=[];
  const environment={setStreaming(value){changes.push(value)}, close(){}};
  const {send,setup,received}=await fixture(t,environment);
  const Cookie=await setup();
  const connect=async()=> (await send(wsPath,{ws:true,headers:{Cookie}})).socket;
  const first=await connect(),second=await connect();
  const detach=async (socket,index)=>{
    const closed=once(received[index].socket,'close',{signal:AbortSignal.timeout(4000)});
    socket.end();
    await closed;
  };
  assert.deepEqual(changes,[true,true]);
  await detach(first,0);
  assert.ok(!changes.includes(false));
  assert.equal(second.destroyed,false);
  await detach(second,1);
  for(let i=0;i<100&&!changes.includes(false);i++)await new Promise(r=>setTimeout(r,10));
  assert.deepEqual(changes,[true,true,false]);
});

test('the mirror exposes only web assets and the normal controller transport',async t=>{
  const {send,setup,received}=await fixture(t);
  const Cookie=await setup(),headers={Cookie};
  for(const path of ['assets/main.123.js?v=1','codecs/h264.wasm','api/status','api/websockets','api/websockets/'])
    accepted(await send('stream/'+path,{headers}));
  const count=received.length;
  for(const path of ['api/diagnostics','api/sessions','api/session','api/tokens','api/switch','api/metrics'])
    denied(await send('stream/'+path,{headers}));
  denied(await send('stream/',{headers,method:'POST',body:'{}'}));
  denied(await send('stream/app.js',{headers,ws:true}));
  assert.equal(received.length,count);
  assert.equal((await send(wsPath+'/',{headers,ws:true})).status,101);
});
