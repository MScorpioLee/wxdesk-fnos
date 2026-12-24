import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createGateway } from '../fpk/app/gateway/server.mjs';

const loopback = '127.0.0.1';
const forwardPort = 18443;
const host = 'desk.example.test:9443';
const admin = { 'X-Trim-Userid': '1001', 'X-Trim-Isadmin': 'true' };
const spoofed = { ...admin, 'X-Trim-Username': 'sample', 'X-Trim-Token': 'dummy' };

function accepted(response) {
  assert.ok(response.status >= 200 && response.status < 300, 'Expected success, got HTTP ' + response.status);
  return response;
}

function denied({ status }) {
  assert.ok(status >= 400, 'Expected denial, got HTTP ' + status);
}

function cookie(response) {
  const value = accepted(response).headers['set-cookie']?.[0];
  assert.ok(value && /;\s*Secure(?:;|$)/i.test(value) && /;\s*HttpOnly(?:;|$)/i.test(value) &&
    /;\s*SameSite=Strict(?:;|$)/i.test(value), 'Expected a protected HTTPS session cookie');
  return value.split(';')[0];
}

// Use the same Host on both channels to ensure that Host checks alone cannot
// satisfy the cookie isolation tests. All sockets only listen on loopback.
function client(port, defaults) {
  return async (path, data, overrides = {}) => {
    const post = data !== undefined;
    const headers = {
      Host: host, 'X-Forwarded-Proto': 'https', ...defaults,
      ...(post ? { Origin: 'https://' + host, 'X-Wxdesk': '1', 'Content-Type': 'application/json' } : {}),
      ...overrides,
    };
    for (const key of Object.keys(headers)) if (headers[key] === undefined) delete headers[key];
    const req = request({
      host: loopback, port, path: '/app/wxdesk/' + path, agent: false,
      method: post ? 'POST' : 'GET', headers, signal: AbortSignal.timeout(5000),
    });
    const reply = once(req, 'response');
    req.end(post ? JSON.stringify(data) : undefined);
    const [res] = await reply;
    let body = '';
    res.setEncoding('utf8');
    for await (const part of res) body += part;
    return { status: res.statusCode, headers: res.headers, body, json: () => JSON.parse(body) };
  };
}

async function fixture(t, forwardMode) {
  const stateDir = await mkdtemp(join(tmpdir(), 'wxdesk-forward-'));
  const servers = [];
  t.after(async () => {
    for (const server of servers.reverse()) {
      if (server.listening) await new Promise(resolve => server.close(resolve));
    }
    await rm(stateDir, { recursive: true, force: true });
  });
  async function listen(server) {
    assert.equal(server.listening, false);
    servers.push(server);
    server.listen(0, loopback);
    await once(server, 'listening');
    return server.address().port;
  }
  const upstreamPort = await listen(createServer((req, res) => res.end('private desktop')));
  const gateway = await createGateway({
    stateDir, upstreamPort, internalPassword: randomBytes(32).toString('hex'),
    ...(forwardMode === undefined ? {} : { forwardMode, forwardPort }),
  });
  const nas = client(await listen(gateway), admin);
  if (!forwardMode || forwardMode === 'off') {
    assert.equal(gateway.forwardServer, null);
    return { nas };
  }
  assert.ok(gateway.forwardServer, 'Forward listener missing');
  const remote = client(await listen(gateway.forwardServer), {});
  return { nas, remote };
}

async function issue(nas, Cookie) {
  const before = Date.now();
  const result = accepted(await nas('api/pair', {}, { Cookie }));
  const { ok, code, expiresAt } = result.json();
  assert.equal(ok, true);
  assert.ok(typeof code === 'string' && /^[a-zA-Z0-9_-]{16}$/.test(code), 'Expected a 16-character pairing code');
  assert.ok(expiresAt >= before + 119000 && expiresAt <= Date.now() + 121000, 'Expected two-minute expiry');
  assert.match(result.headers['cache-control'], /no-store/);
  return code;
}

test('default and explicit off modes never construct a forwarding listener', async t => {
  for (const mode of [undefined, 'off']) {
    const { nas } = await fixture(t, mode);
    const state = accepted(await nas('api/status')).json();
    assert.equal(state.forwardClient, false);
    assert.equal(state.forwardMode, 'off');
    denied(await nas('api/pair', {}));
  }
});

test('LAN mode does not treat a loopback peer as a private LAN client', async t => {
  const { nas, remote } = await fixture(t, 'lan');
  const state = accepted(await nas('api/status')).json();
  assert.equal(state.forwardMode, 'lan');
  assert.equal(state.forwardPort, forwardPort);
  const headers = { Host: '192.168.8.2:' + forwardPort, 'X-Forwarded-Proto': undefined };
  denied(await remote('api/status', undefined, headers));
  denied(await remote('api/status', undefined, {
    ...headers, ...spoofed, 'X-Forwarded-For': '192.168.8.30', 'X-Real-IP': '192.168.8.30',
  }));
});

test('only an unlocked NAS owner can issue codes, and locking or reissuing invalidates old codes', async t => {
  const { nas, remote } = await fixture(t, 'proxy');
  const login = { password: 'Pw1-' + randomBytes(24).toString('base64url') };
  denied(await remote('api/setup', login, spoofed));
  denied(await nas('api/pair', {}));
  const first = cookie(await nas('api/setup', login));
  denied(await nas('api/pair', {}));
  denied(await nas('api/pair', {}, { Cookie: first, 'X-Trim-Userid': '1002' }));
  denied(await nas('api/pair', {}, { Cookie: first, 'X-Wxdesk': undefined }));
  denied(await nas('api/pair', {}, { Cookie: first, Origin: 'https://unrelated.test' }));
  const replaced = await issue(nas, first);
  const beforeLock = await issue(nas, first);
  assert.ok(replaced !== beforeLock, 'Reissuance did not rotate the pairing code');
  denied(await remote('api/redeem', { code: replaced }));
  accepted(await nas('api/lock', {}, { Cookie: first }));
  denied(await nas('api/pair', {}, { Cookie: first }));
  const next = cookie(await nas('api/unlock', login));
  denied(await remote('api/redeem', { code: beforeLock }));
  accepted(await nas('stream/', undefined, { Cookie: next }));
});

test('proxy requires HTTPS and CSRF protection, isolates credentials and grants a separate session to the paired device', async t => {
  const { nas, remote } = await fixture(t, 'proxy');
  const login = { password: 'Pw1-' + randomBytes(24).toString('base64url') };
  const owner = cookie(await nas('api/setup', login));
  const forged = { ...spoofed, Cookie: owner };
  const state = accepted(await remote('api/status', undefined, forged)).json();
  assert.equal(state.forwardClient, true);
  assert.equal(state.unlocked, false);
  const nasState = accepted(await nas('api/status', undefined, { Cookie: owner })).json();
  assert.equal(nasState.forwardClient, false);
  assert.equal(nasState.forwardMode, 'proxy');
  assert.equal(nasState.forwardPort, forwardPort);
  denied(await remote('stream/', undefined, forged));
  denied(await remote('api/unlock', login, forged));
  denied(await remote('api/pair', {}, forged));
  denied(await remote('api/status', undefined, { 'X-Forwarded-Proto': undefined }));
  denied(await remote('api/status', undefined, { 'X-Forwarded-Proto': 'http' }));

  const code = await issue(nas, owner);
  denied(await nas('api/redeem', { code }, { Cookie: owner }));
  for (const bad of [
    { Origin: undefined }, { Origin: 'https://desk.example.test' },
    { 'X-Wxdesk': undefined }, { 'Content-Type': 'text/plain' },
    { 'X-Forwarded-Proto': 'http', Origin: 'http://' + host },
  ]) denied(await remote('api/redeem', { code }, bad));
  accepted(await nas('stream/', undefined, { Cookie: owner }));
  const result = await remote('api/redeem', { code });
  const Cookie = cookie(result);
  assert.equal(result.json().ok, true);
  assert.ok(!result.body.includes(code) && Cookie !== owner);
  denied(await remote('api/redeem', { code }));
  accepted(await nas('stream/', undefined, { Cookie: owner }));
  denied(await nas('stream/', undefined, { Cookie }));
  const desktop = await remote('stream/', undefined, { Cookie, 'X-Trim-Userid': '9002' });
  assert.equal(accepted(desktop).body, 'private desktop');
  denied(await remote('api/pair', {}, { Cookie }));
  accepted(await remote('api/lock', {}, { Cookie }));
  denied(await remote('stream/', undefined, { Cookie }));
  denied(await remote('api/redeem', { code }));
});

test('simultaneous redemption grants one session and its lock leaves other devices active',async t=>{
  const {nas,remote}=await fixture(t,'proxy');
  const login={password:'Pw1-'+randomBytes(20).toString('hex')};
  const owner=cookie(await nas('api/setup',login));
  const code=await issue(nas,owner);
  const results=await Promise.all([remote('api/redeem',{code}),remote('api/redeem',{code})]);
  assert.deepEqual(results.map(r=>r.status).sort(),[200,403]);
  const first=cookie(results.find(r=>r.status===200));
  const second=cookie(await remote('api/redeem',{code:await issue(nas,owner)}));
  const renewed=cookie(await nas('api/unlock',login,{Cookie:owner}));
  assert.notEqual(renewed,owner);
  denied(await nas('stream/',undefined,{Cookie:owner}));
  assert.equal((await nas('api/status',undefined,{Cookie:renewed})).json().sessionCount,3);
  accepted(await remote('api/lock',{},{Cookie:first}));
  denied(await remote('stream/',undefined,{Cookie:first}));
  accepted(await remote('stream/',undefined,{Cookie:second}));
  accepted(await nas('stream/',undefined,{Cookie:renewed}));
  denied(await nas('api/lock-all',{},{Cookie:renewed,'X-Wxdesk':undefined}));
  accepted(await nas('api/lock-all',{},{Cookie:renewed}));
  denied(await remote('stream/',undefined,{Cookie:second}));
});

test('heartbeats, idle timeouts and invitation lifetimes are independent',async t=>{
  let time=Date.now();
  t.mock.method(Date,'now',()=>time);
  const {nas,remote}=await fixture(t,'proxy');
  const owner=cookie(await nas('api/setup',{password:'Pw1-'+randomBytes(20).toString('hex')}));
  const member=cookie(await remote('api/redeem',{code:await issue(nas,owner)}));
  const invite=await issue(nas,owner);
  const me=async()=>accepted(await nas('api/status',undefined,{Cookie:owner})).json();
  const other=async()=>accepted(await remote('api/status',undefined,{Cookie:member})).json();
  time+=75000;
  assert.equal((await me()).sessionCount,2);
  time+=46000;
  assert.equal((await me()).pairState,'expired');
  assert.equal((await me()).sessionCount,1);
  assert.equal((await other()).unlocked,false);
  denied(await remote('api/redeem',{code:invite}));
  const active=cookie(await remote('api/redeem',{code:await issue(nas,owner)}));
  const pending=await issue(nas,owner);
  time+=65000;
  assert.equal((await remote('api/status',undefined,{Cookie:active})).json().sessionCount,2);
  time+=47000;
  denied(await remote('api/redeem',{code:pending}));
  assert.equal((await me()).unlocked,false);
  assert.equal((await remote('api/status',undefined,{Cookie:active})).json().sessionCount,1);
  for(let n=0;n<22;n++){
    time+=75000;
    assert.equal((await remote('api/status',undefined,{Cookie:active})).json().unlocked,true);
  }
  time+=38000;
  assert.equal((await remote('api/status',undefined,{Cookie:active})).json().unlocked,false);
});
