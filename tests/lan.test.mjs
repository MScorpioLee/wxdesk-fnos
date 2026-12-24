import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {test} from 'node:test';
import {restoreNativePort} from '../fpk/app/gateway/lan.mjs';
import {createGateway} from '../fpk/app/gateway/server.mjs';

const nas = '192.168.7.8', other = '172.23.4.10', vpn = '10.8.0.23';
const port = 19827, base = '/app/wxdesk/', origin = 'http://' + nas + ':5666';
const page = origin + base;
const admin = {host:nas, referer:page, 'x-trim-userid':'1001', 'x-trim-isadmin':'true'};

// Dispatch to the real handlers with synthetic socket endpoints. No DNS,
// interfaces, HTTP listeners or VPN tunnels are opened by this fixture.
function send(server, path, {method = 'GET', headers, body, localAddress, remoteAddress}) {
  const req = Readable.from(body === undefined ? [] : [typeof body === 'string' ? body : JSON.stringify(body)]);
  req.method = method;
  req.url = base + path;
  req.headers = {...headers};
  for (const key in req.headers) if (req.headers[key] === undefined) delete req.headers[key];
  req.socket = {localAddress, remoteAddress};
  return new Promise((resolve, reject) => {
    const res = {
      writeHead(status, headers) { this.status = status; this.headers = headers; },
      end(raw) {
        const data = this.headers['Content-Type']?.includes('json') ? JSON.parse(raw) : undefined;
        const cookie = this.headers['Set-Cookie']?.split(';')[0];
        resolve({status:this.status, headers:this.headers, data, cookie});
      },
      destroy() { reject(new Error('Unexpected closed response')); },
    };
    server.emit('request', req, res);
  });
}

async function fixture(t) {
  const stateDir = await mkdtemp(join(tmpdir(), 'wxdesk-lan-test-'));
  const addresses = [nas, other];
  const app = await createGateway({stateDir, internalPassword:randomBytes(32).toString('hex'),
    upstreamSocket:join(stateDir, 'absent.sock'), forwardMode:'auto', forwardPort:port,
    forwardAddresses:() => addresses});
  const direct = app.makeLAN();
  t.after(async () => {
    app.close();
    app.forwardServer.close();
    direct.close();
    await rm(stateDir, {recursive:true, force:true});
  });
  const get = (path, headers = {}) => send(app, path, {headers:{...admin, ...headers}});
  const status = (cookie, headers = {}) => get('api/status', {cookie, ...headers});
  const post = (action, body, cookie, headers = {}) => send(app, 'api/' + action,
    {method:'POST', body, headers:{...admin, origin, cookie, 'content-type':'application/json',
      'x-wxdesk':'1', ...headers}});
  const probe = (challenge, {headers, remoteAddress = vpn, localAddress = nas, method = 'POST',
    body = {challenge}, server = direct} = {}) => send(server, 'api/lan-probe', {
    method, remoteAddress, localAddress, body,
    headers:{host:nas + ':' + port, origin, 'content-type':'text/plain', ...headers},
  });
  return {app, addresses, get, status, post, probe};
}

function challengeOf(response) {
  assert.equal(response.status, 200);
  assert.equal(response.data.allowHttp, false);
  assert.equal(response.data.setup, false);
  assert.equal(response.data.unlocked, false);
  assert.equal(response.data.forwardClient, false);
  assert.equal(response.data.forwardPort, port);
  assert.match(response.data.lanCheck, /^[A-Za-z0-9_-]{32}$/);
  assert.match(response.cookie, /^wxdesk_network=[A-Za-z0-9_-]{32}$/);
  assert.notEqual(response.data.lanCheck, response.cookie.split('=')[1]);
  return response.data.lanCheck;
}

test('fnOS restores the stripped web port only from a matching browser origin or referrer', () => {
  for (const browser of [{referer:page}, {referer:page, origin}, {origin, upgrade:'websocket'}, {origin, 'sec-fetch-site':'same-origin'}]) {
    const h = {host:nas, ...browser};
    restoreNativePort(h);
    assert.equal(h.host, nas + ':5666');
  }
  for (const browser of [{origin}, {origin, referer:'http://' + other + ':5666/'},
    {referer:'http://desk.example.test:5666/'}, {origin, referer:page, 'x-forwarded-proto':'https'},
    {referer:'invalid'}, {origin, referer:page, host:nas + ':7777'}]) {
    const h = {host:nas, ...browser};
    restoreNativePort(h);
    assert.equal(h.host, browser.host ?? nas);
  }
});

test('native VPN HTTPS keeps the browser port and a Secure session across an HTTP internal hop', async t => {
  const {status, post, addresses} = await fixture(t);
  const https = 'https://' + nas + ':5667';
  const headers = {referer:https + base, 'x-forwarded-proto':'http', 'x-real-ip':vpn};
  const send = {...headers, origin:https};
  const password = 'A72b9z';
  assert.equal((await status(undefined, headers)).data.setup, true);
  const setup = await post('setup', {password}, undefined, send);
  assert.equal(setup.status, 200);
  assert.match(setup.headers['Set-Cookie'], /^__Secure-wxdesk=.*; Secure/);
  assert.equal((await status(setup.cookie, headers)).data.unlocked, true);
  assert.equal((await status(setup.cookie, {...headers, referer:page})).data.unlocked, false);
  assert.equal((await post('lock', {}, setup.cookie, send)).status, 200);
  const login = await post('unlock', {password}, undefined, {...send,host:nas+':5667'});
  assert.equal(login.status, 200);
  assert.equal((await status(login.cookie, headers)).data.unlocked, true);
  const socket = {...send, host:nas, referer:undefined, upgrade:'websocket'};
  restoreNativePort(socket, addresses);
  assert.equal(socket.host, nas+':5667');
  assert.equal(socket['x-forwarded-proto'], 'https');
});

test('native HTTPS compatibility does not override public, conflicting or unauthenticated evidence', async t => {
  const {post, addresses} = await fixture(t);
  const https = 'https://' + nas + ':5667';
  const send = {origin:https, referer:https+base, 'x-forwarded-proto':'http', 'x-real-ip':vpn};
  for (const change of [
    {'x-real-ip':undefined}, {'x-real-ip':'203.0.113.8'}, {'x-forwarded-for':vpn+', 203.0.113.8'},
    {'x-trim-userid':undefined}, {'x-trim-isadmin':'false'}, {origin:'null'}, {via:'proxy'},
    {'x-forwarded-host':other}, {'x-forwarded-proto':'https,http'}, {'sec-fetch-site':'cross-site'},
    {referer:undefined,'sec-fetch-site':'same-origin'}, {referer:page}, {referer:'https://'+other+':5667/'},
    {origin:'https://'+nas+':7777'}, {host:nas+':7777'}, {host:other}, {host:'nas.example.test'},
  ]) {
    const result = await post('setup', {password:'A72b9z'}, undefined, {...send,...change});
    assert.equal(result.status,403,JSON.stringify(change));
    assert.equal(result.cookie,undefined);
  }
  addresses.shift();
  const result = await post('setup', {password:'A72b9z'}, undefined, send);
  assert.equal(result.status,403);
  assert.match(result.data.error, /协议、主机或端口/);
});

test('OpenVPN client proves direct reachability, then sets a six-character password through fnOS', async t => {
  const {get, status, post, probe} = await fixture(t);
  const shell = await get('');
  assert.equal(shell.status, 200);
  const csp = shell.headers['Content-Security-Policy'];
  assert.ok(csp.includes("connect-src 'self' http://" + nas + ':' + port + base + 'api/lan-probe'));
  assert.ok(!csp.includes('http://*'));
  const first = await status();
  const challenge = challengeOf(first);
  const network = first.cookie;
  assert.match(first.headers['Set-Cookie'], /; Path=\/app\/wxdesk\/; HttpOnly; SameSite=Strict/);
  assert.match(first.headers['Cache-Control'], /no-store/);
  const password = 'A72b9z';
  assert.equal((await post('setup', {password}, network)).status, 403);
  const proof = await probe(challenge);
  assert.equal(proof.status, 200);
  assert.deepEqual(proof.data, {ok:true});
  assert.equal(proof.headers['Access-Control-Allow-Origin'], origin);
  assert.equal(proof.headers.Vary, 'Origin');
  assert.equal(proof.headers['Access-Control-Allow-Credentials'], undefined);
  assert.equal(proof.cookie, undefined);
  const valid = await status(network);
  assert.equal(valid.data.allowHttp, true);
  assert.equal(valid.data.setup, true);
  assert.equal(valid.data.unlocked, false);
  assert.equal(valid.data.lanCheck, undefined);
  assert.equal((await post('setup', {password:'A72b9'}, network)).status, 400);
  const login = await post('setup', {password}, network);
  assert.equal(login.status, 200);
  assert.match(login.cookie, /^wxdesk_lan=/);
  const both = network + '; ' + login.cookie;
  assert.equal((await status(both)).data.unlocked, true);
  assert.equal((await status(network)).data.unlocked, false);
  challengeOf(await status(login.cookie));
  assert.equal((await status(both, {'x-trim-userid':'1002'})).status, 403);
  assert.equal((await post('lock-all', {}, both)).status, 200);
  challengeOf(await status(both));
});

test('the direct LAN probe requires a private socket, exact target, browser origin and no proxy credentials', async t => {
  const {app, status, probe} = await fixture(t);
  const first = await status();
  const challenge = challengeOf(first);
  for (const options of [
    {remoteAddress:'203.0.113.9'}, {remoteAddress:'127.0.0.1'}, {remoteAddress:'169.254.1.4'},
    {localAddress:'127.0.0.1', server:app.forwardServer}, {localAddress:'203.0.113.3'},
    {localAddress:other, headers:{host:other + ':' + port}}, {headers:{host:nas + ':5666'}},
    {headers:{origin:'http://other.example.test'}}, {headers:{origin:'http://' + nas + ':5667'}},
    {headers:{origin:'https://' + nas + ':5666'}}, {headers:{origin:undefined}},
    {headers:{cookie:first.cookie}}, {headers:{authorization:'Basic invalid'}},
    {headers:{'content-type':'application/json'}}, {method:'GET'}, {body:{challenge:'incorrect'}},
    ...['forwarded', 'x-forwarded-for', 'x-real-ip', 'x-forwarded-host', 'x-forwarded-proto',
      'via', 'cf-connecting-ip', 'true-client-ip'].map(key => ({headers:{[key]:vpn}})),
  ]) {
    const denied = await probe(challenge, options);
    assert.equal(denied.status, 403);
    assert.equal(denied.headers['Access-Control-Allow-Origin'], undefined);
    assert.equal(denied.cookie, undefined);
  }
  assert.equal((await probe(challenge, {body:'{'})).status, 400);
  const results = await Promise.all([probe(challenge), probe(challenge)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 403]);
  assert.equal((await probe(challenge)).status, 403);
  assert.equal((await status(first.cookie)).data.allowHttp, true);
});

test('public, unbound, forwarded, cross-origin and non-admin requests receive no challenge', async t => {
  const {status, post} = await fixture(t);
  for (const headers of [
    {host:'203.0.113.1'}, {host:'nas.example.test'}, {host:'192.168.10.22'}, {host:'127.0.0.1'},
    {'x-trim-isadmin':'false'}, {'x-trim-userid':undefined}, {'x-trim-userid':'not-a-uid'},
    {'sec-fetch-site':'cross-site'}, {origin:'http://other.example.test'},
    {'x-forwarded-for':vpn + ', 203.0.113.1'}, {'x-real-ip':'203.0.113.1'},
    {forwarded:'for=203.0.113.1'}, {'x-forwarded-host':other}, {via:'proxy'},
    {'cf-connecting-ip':vpn}, {'true-client-ip':vpn},
  ]) {
    const denied = await status(undefined, {'x-forwarded-proto':'http', ...headers});
    assert.equal(denied.status, 403);
    assert.equal(denied.cookie, undefined);
    assert.equal(denied.data.lanCheck, undefined);
  }
  const fake = 'wxdesk_network=' + randomBytes(24).toString('base64url');
  assert.equal((await post('setup', {password:'A72b9z'}, fake)).status, 403);
  challengeOf(await status(undefined, {'x-real-ip':'127.0.0.1', 'x-forwarded-for':'unix:'}));
});

test('the network cookie is scoped to one user, one native host and one live interface', async t => {
  const {status, probe, post, addresses} = await fixture(t);
  const original = await status();
  const challenge = challengeOf(original);
  assert.equal((await probe(challenge, {remoteAddress:'192.168.7.5'})).status, 200);
  const cookie = original.cookie;
  assert.equal((await status(cookie)).data.allowHttp, true);
  challengeOf(await status(cookie, {'x-trim-userid':'1002'}));
  challengeOf(await status(cookie, {referer:'http://' + nas + ':5667/'}));
  challengeOf(await status(cookie, {host:other, referer:'http://' + other + ':5666/'}));
  challengeOf(await status(cookie + '; ' + cookie));
  assert.equal((await post('setup', {password:'A72b9z'}, cookie, {origin:'http://other.test'})).status, 403);
  assert.equal((await status(cookie, {'x-trim-isadmin':'false'})).status, 403);
  addresses.shift();
  assert.equal((await status(cookie)).status, 403);
});

test('pending challenges expire separately from verified network cookies', async t => {
  const {status, probe} = await fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const first = await status();
  const expired = challengeOf(first);
  now += 21000;
  assert.equal((await probe(expired)).status, 403);
  const next = await status(first.cookie);
  const fresh = challengeOf(next);
  assert.notEqual(fresh, expired);
  assert.equal((await probe(fresh)).status, 200);
  now += 21000;
  assert.equal((await status(next.cookie)).data.allowHttp, true);
  now += 2400000;
  challengeOf(await status(next.cookie));
});
