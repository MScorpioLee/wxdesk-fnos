import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {test} from 'node:test';
import {createGateway} from '../fpk/app/gateway/server.mjs';

const nas = '192.168.7.8', vpn = '10.8.0.23', port = 19827;
const localHost = nas + ':' + port;
const identity = {'x-trim-isadmin':'true', 'x-trim-userid':'1001'};
const credentials = {password:'A72b9z'};

// Use actual gateway handlers, but do not listen, dial a host or create a VPN.
// Missing desktop sockets keep status checks entirely inside this process.
function client(server, host, localAddress, remoteAddress, defaults) {
  return (action, {body, cookie, headers, local = localAddress, peer = remoteAddress} = {}) => {
    const req = Readable.from(body === undefined ? [] : [JSON.stringify(body)]);
    req.url = '/app/wxdesk/api/' + action;
    req.method = body === undefined ? 'GET' : 'POST';
    req.headers = {host, ...defaults, cookie, ...(body === undefined ? {} : {
      origin:(defaults['x-forwarded-proto'] || 'http') + '://' + host,
      'x-wxdesk':'1', 'content-type':'application/json'
    }), ...headers};
    for (const key in req.headers) if (req.headers[key] === undefined) delete req.headers[key];
    req.socket = {localAddress:local, remoteAddress:peer};
    return new Promise((resolve, reject) => {
      server.emit('request', req, {
        writeHead(status, headers) { this.status = status; this.headers = headers; },
        end(raw) {
          resolve({status:this.status, data:JSON.parse(raw), headers:this.headers,
            cookie:this.headers['Set-Cookie']?.split(';')[0]});
        },
        destroy() { reject(new Error('Unexpectedly closed response')); }
      });
    });
  };
}

async function fixture(t, multi = false) {
  const stateDir = await mkdtemp(join(tmpdir(), 'wxdesk-vpn-'));
  const internalPassword = randomBytes(32).toString('hex');
  const upstreamSocket = join(stateDir, 'absent.sock');
  const primary = {available:false, status:{storageRequired:true}, start() {}};
  const profiles = multi ? {
    items:new Map(['1','2'].map(id => [id, {id, name:'微信 ' + id, internalPassword, upstreamSocket,
      storage:id === '1' ? primary : {available:true, status:{storageRequired:false}, start() {}}}])),
    close() {}
  } : undefined;
  const app = await createGateway({stateDir, profiles, upstreamSocket, internalPassword,
    shareRoot:stateDir, forwardMode:'auto', forwardPort:port, forwardAddresses:() => [nas]});
  const direct = app.makeLAN();
  t.after(async () => {
    app.close();
    app.forwardServer.close();
    direct.close();
    await rm(stateDir, {recursive:true, force:true});
  });
  const admin = client(app, nas + ':5667', undefined, undefined, {...identity, 'x-forwarded-proto':'https'});
  const lan = client(direct, localHost, nas, vpn, {});
  const proxy = client(app.forwardServer, 'desk.example.test', '127.0.0.1', '127.0.0.1', {'x-forwarded-proto':'https'});
  async function bind() {
    const owner = await admin('setup', {body:credentials});
    assert.equal(owner.status, 200);
    assert.match(owner.cookie, /^__Secure-wxdesk=/);
    return owner.cookie;
  }
  return {admin, lan, proxy, bind, primary};
}

function denied(result, status = 403) {
  assert.equal(result.status, status);
  assert.equal(result.cookie, undefined);
  assert.equal(typeof result.data.error, 'string');
  assert.ok(!JSON.stringify(result.data).includes(credentials.password));
}

test('OpenVPN password access requires a bound owner and grants an independent client session', async t => {
  const {admin, lan, proxy, bind} = await fixture(t);
  const before = await lan('status');
  assert.equal(before.status, 200);
  assert.equal(before.data.setup, false);
  assert.notEqual(before.data.lanPassword, true);
  denied(await lan('lan-unlock', {body:credentials}));
  denied(await lan('setup', {body:credentials}));
  const owner = await bind();
  const status = await lan('status');
  assert.equal(status.data.forwardClient, true);
  assert.equal(status.data.allowHttp, true);
  assert.equal(status.data.lanPassword, true);
  assert.equal(status.data.unlocked, false);
  assert.equal(status.data.sessionCount, undefined);
  assert.equal((await lan('status', {cookie:owner})).data.unlocked, false);
  denied(await lan('unlock', {body:credentials}));
  denied(await admin('lan-unlock', {body:credentials, cookie:owner}));
  for (const body of [{}, {password:'Z7'}, {password:42}, {...credentials, profileId:'2'}]) {
    denied(await lan('lan-unlock', {body}), 400);
  }

  const login = await lan('lan-unlock', {body:credentials});
  assert.equal(login.status, 200);
  assert.deepEqual(login.data, {ok:true});
  assert.match(login.cookie, /^wxdesk_lan_paired=/);
  assert.match(login.headers['Set-Cookie'], /; Path=\/app\/wxdesk\/; HttpOnly; SameSite=Strict/);
  assert.match(login.headers['Cache-Control'], /no-store/);
  const cookie = login.cookie;
  const session = (await lan('status', {cookie})).data;
  assert.equal(session.unlocked, true);
  assert.equal(session.forwardClient, true);
  assert.equal(session.sessionCount, 2);
  assert.equal(session.pairState, undefined);
  assert.equal((await admin('status', {cookie})).data.unlocked, false);
  assert.equal((await proxy('status', {cookie})).data.unlocked, false);
  assert.deepEqual((await lan('files', {cookie})).data, {files:[]});

  const logout = await lan('lock', {cookie, body:{}});
  assert.equal(logout.status, 200);
  assert.match(logout.headers['Set-Cookie'], /Max-Age=0/);
  assert.equal((await lan('status', {cookie})).data.unlocked, false);
  denied(await lan('files', {cookie}), 401);
  assert.equal((await admin('status', {cookie:owner})).data.sessionCount, 1);
});

test('only the primary storage unlocks password access, even while the owner uses another account', async t => {
  const {admin, lan, bind, primary} = await fixture(t, true);
  const first = await bind();
  const selected = await admin('profiles/select', {cookie:first, body:{id:'2'}});
  assert.equal(selected.status, 200);
  const owner = selected.cookie;
  assert.equal((await admin('status', {cookie:owner})).data.profileId, '2');
  for (const status of [{storageRequired:true}, {storageRequired:false, storageError:'授权失效'}]) {
    primary.status = status;
    assert.notEqual((await lan('status')).data.lanPassword, true);
    denied(await lan('lan-unlock', {body:credentials}));
  }
  primary.available = true;
  primary.status = {storageRequired:false};
  assert.equal((await lan('status')).data.lanPassword, true);
  const login = await lan('lan-unlock', {body:credentials});
  assert.equal(login.status, 200);
  const cookie = login.cookie;
  const client = (await lan('status', {cookie})).data;
  assert.equal(client.profileId, '1');
  assert.equal(client.profileName, '微信 1');
  for (const field of ['profiles','storageRequired','pairState']) assert.ok(!(field in client));
  for (const [action, body] of [
    ['setup', credentials], ['unlock', credentials], ['storage'], ['storage', {}],
    ['profiles'], ['profiles', {name:'工作微信'}], ['profiles/select', {id:'2'}],
    ['pair', {}], ['lock-all', {}], ['environment', {}]
  ]) {
    denied(await lan(action, {body, cookie}));
    denied(await lan(action, {body, cookie, headers:identity}));
  }
  assert.equal((await lan('status', {cookie})).data.profileId, '1');
  assert.equal((await admin('lock-all', {cookie:owner, body:{}})).status, 200);
  assert.equal((await lan('status', {cookie})).data.unlocked, false);
});

test('revoking the primary storage while the password is checked prevents issuing a session', async t => {
  const {admin, lan, bind, primary} = await fixture(t, true);
  const owner = await bind();
  primary.status = {storageRequired:false};
  let available = true;
  Object.defineProperty(primary, 'available', {get() {
    // Simulate a storage callback between the initial check and async verification.
    queueMicrotask(() => { available = false; });
    return available;
  }});
  denied(await lan('lan-unlock', {body:credentials}), 409);
  assert.notEqual((await lan('status')).data.lanPassword, true);
  assert.equal((await admin('status', {cookie:owner})).data.sessionCount, 1);
});

test('proxy, wrong socket addresses, forwarded headers and cross-origin writes cannot use password access', async t => {
  const {admin, lan, proxy, bind} = await fixture(t);
  const owner = await bind();
  const external = await proxy('status');
  assert.equal(external.status, 200);
  assert.equal(external.data.forwardClient, true);
  assert.notEqual(external.data.lanPassword, true);
  denied(await proxy('lan-unlock', {body:credentials}));
  denied(await proxy('unlock', {body:credentials}));
  denied(await proxy('lan-unlock', {body:credentials, headers:{
    ...identity, host:localHost, origin:'https://' + localHost, 'x-real-ip':vpn, 'x-forwarded-for':vpn
  }}));
  const forged = ['forwarded','x-forwarded-for','x-real-ip','x-forwarded-host',
    'x-forwarded-proto','via','cf-connecting-ip','true-client-ip'];
  for (const request of [
    {peer:'203.0.113.5'}, {peer:'127.0.0.1'}, {peer:'169.254.1.2'},
    {local:'203.0.113.5'}, {local:'10.1.0.1'}, {peer:'203.0.113.5', headers:{'x-forwarded-for':vpn}},
    {headers:{host:nas + ':5666'}}, {headers:{origin:'https://other.example.test'}},
    {headers:{'sec-fetch-site':'cross-site'}},
    ...forged.map(key => ({headers:{[key]:key === 'x-forwarded-proto' ? 'http' : vpn}}))
  ]) {
    denied(await lan('status', request));
    denied(await lan('lan-unlock', {...request, body:credentials}));
  }
  for (const headers of [{origin:undefined}, {'x-wxdesk':undefined}, {'content-type':'text/plain'}]) {
    denied(await lan('lan-unlock', {body:credentials, headers}));
  }
  // The denied password request must not disable the ordinary HTTPS pairing flow.
  const pair = await admin('pair', {cookie:owner, body:{}});
  assert.equal(pair.status, 200);
  const paired = await proxy('redeem', {body:{code:pair.data.code}});
  assert.equal(paired.status, 200);
  assert.match(paired.cookie, /^__Secure-wxdesk_paired=/);
});

test('wrong VPN passwords do not create sessions and repeated failures throttle even the correct password', async t => {
  const {admin, lan, bind} = await fixture(t);
  const owner = await bind();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (let i = 0; i < 5; i++) denied(await lan('lan-unlock', {body:{password:'Z72b9z'}}), 401);
  denied(await lan('lan-unlock', {body:credentials}), 429);
  assert.equal((await lan('status')).data.unlocked, false);
  assert.equal((await admin('status', {cookie:owner})).data.sessionCount, 1);
  // VPN failures must not lock out the owner, nor can an owner login lift the VPN limit.
  assert.equal((await admin('unlock', {cookie:owner, body:credentials})).status, 200);
  now += 29000;
  denied(await lan('lan-unlock', {body:credentials}), 429);
  now += 2000;
  const result = await lan('lan-unlock', {body:credentials});
  assert.equal(result.status, 200);
  assert.equal((await lan('status', {cookie:result.cookie})).data.unlocked, true);
});
