import assert from 'node:assert/strict';
import {createHash, generateKeyPairSync, randomBytes, sign} from 'node:crypto';
import {once} from 'node:events';
import {chmodSync, lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {createServer, request} from 'node:http';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import test from 'node:test';
import {createGateway} from '../fpk/app/gateway/server.mjs';

const host = 'desk.example.test:8888';
const origin = 'https://' + host;
const local = '127.0.0.1';
const ownerHeaders = {'x-trim-userid':'1001', 'x-trim-isadmin':'true'};
const random = n => randomBytes(n).toString('hex');
const good = res => { assert.equal(res.status, 200); return res; };
const no = (res, status) => { assert.equal(res.status, status); assert.ok(!res.cookie); };

function mac() {
  const {publicKey, privateKey} = generateKeyPairSync('ec', {namedCurve:'prime256v1'});
  const {x,y} = publicKey.export({format:'jwk'});
  const point = Buffer.concat([Buffer.of(4), Buffer.from(x,'base64url'), Buffer.from(y,'base64url')]).toString('base64url');
  const signature = parts => sign('sha256', Buffer.from(parts.join('\n')), privateKey).toString('base64url');
  return {
    enroll(code, site = origin) {
      return {code, publicKey:point, signature:signature(['wxdesk-enroll-v1', site, point, code])};
    },
    login(id, nonce, intent = 'auto', site = origin) {
      return {id, nonce, intent, signature:signature(['wxdesk-login-v1', site, id, nonce, intent])};
    },
  };
}

// Dispatch ordinary requests locally with synthetic fnOS, VPN and same-host
// proxy peers. Only the WebSocket test needs a listener, on loopback.
async function fixture(t) {
  const stateDir = mkdtempSync('/tmp/wxd-trust-');
  const path = join(stateDir, 'devices.json');
  const password = 'Wx-' + random(18);
  const items = new Map(['1','2'].map(id => [id, {
    id, name:'微信 ' + id, storage:{available:true, status:{}, start(){}, stop(){}},
    upstreamSocket:join(stateDir, 'desk' + id + '.sock'), internalPassword:random(32),
  }]));
  const options = {stateDir, profiles:{items, close(){}}, internalPassword:random(32),
    forwardMode:'auto', forwardAddresses:() => ['192.168.7.8']};
  let app, lan, admin;
  async function stop() {
    if (!app) return;
    app.emit('wxdesk:lock');
    await Promise.all([lan,app.forwardServer,app].map(server => new Promise(done => server.close(done))));
  }
  t.after(async () => { await stop(); rmSync(stateDir,{recursive:true,force:true}); });
  async function restart() {
    await stop();
    app = await createGateway(options);
    lan = app.makeLAN();
    admin = undefined;
  }
  function send(channel, route, data, cookie, overrides = {}) {
    const direct = channel === 'lan';
    const native = channel === 'owner';
    const name = native ? 'nas.test:5667' : direct ? '192.168.7.8:18790' : host;
    const req = Readable.from(data === undefined ? [] : [JSON.stringify(data)]);
    req.method = data === undefined ? 'GET' : 'POST';
    req.url = '/app/wxdesk/' + (route.startsWith('drag.') ? route : 'api/' + route);
    req.headers = {host:name, ...(!direct ? {'x-forwarded-proto':'https'} : {}),
      ...(native ? ownerHeaders : {}), ...(cookie ? {cookie} : {}),
      ...(data === undefined ? {} : {origin:(direct?'http://':'https://') + name,
        'x-wxdesk':'1', 'content-type':'application/json'}), ...overrides};
    req.socket = direct ? {remoteAddress:'10.8.0.6',localAddress:'192.168.7.8'} :
      {remoteAddress:local, localAddress:local};
    const server = native ? app : direct ? lan : app.forwardServer;
    return new Promise((resolve,reject) => {
      server.emit('request',req,{
        writeHead(status, headers) { this.status = status; this.headers = headers; },
        end(raw) {
          const set = this.headers['Set-Cookie'];
          const body = this.headers['Content-Type']?.includes('json') ? JSON.parse(raw) : undefined;
          resolve({status:this.status, headers:this.headers, body, cookie:set?.split(';')[0]});
        },
        destroy() { reject(Error('unexpected disconnect')); },
      });
    });
  }
  const owner = (action, data, headers) => send('owner', action, data, admin, headers);
  const remote = (action, data, cookie, headers) => send('proxy', action, data, cookie, headers);
  async function unlock(action = 'unlock', headers) {
    admin = good(await owner(action,{password},headers)).cookie;
  }
  async function select(id) {
    admin = good(await owner('profiles/select',{id})).cookie;
  }
  async function issue() {
    const {body} = good(await owner('pair',{trusted:true}));
    assert.equal(body.trusted,true);
    return body.code;
  }
  async function enroll() {
    const client = mac();
    const proof = client.enroll(await issue());
    const {body, cookie, headers} = good(await remote('redeem',proof));
    assert.match(body.id,/^[0-9a-f]{32}$/);
    assert.deepEqual(body,{ok:true,trusted:true,id:body.id});
    assert.ok(headers['Set-Cookie'].startsWith('__Secure-wxdesk_paired='));
    assert.ok(headers['Set-Cookie'].endsWith('; HttpOnly; SameSite=Strict; Secure'));
    return {client, proof, cookie, id:body.id};
  }
  async function challenge(id) {
    const result = good(await remote('device-challenge',{id}));
    assert.match(result.body.nonce,/^[A-Za-z0-9_-]{43}$/);
    assert.match(result.headers['Cache-Control'],/no-store/);
    return result.body.nonce;
  }
  const login = async ({client,id}, intent, cookie) =>
    remote('device-login',client.login(id,await challenge(id),intent),cookie);
  const list = async () => good(await owner('devices')).body.devices;
  await restart();
  await unlock('setup');
  return {app,items,path,stateDir,send,owner,remote,restart,unlock,select,issue,enroll,challenge,login,list};
}

test('trusted pairing requires an HTTPS owner, a dedicated code, a TLS proxy and a signed P-256 key', async t => {
  const f = await fixture(t);
  assert.equal(good(await f.remote('status')).body.deviceAuth,true);
  assert.ok(!('deviceAuth' in good(await f.send('lan','status')).body));
  assert.ok(!('deviceAuth' in good(await f.owner('status')).body));
  no(await f.send('owner','pair',{trusted:true}),403);
  no(await f.remote('pair',{trusted:true},null,ownerHeaders),403);
  no(await f.owner('pair',{trusted:'yes'}),400);
  const client = mac();
  const ordinary = good(await f.owner('pair',{})).body.code;
  const temp = good(await f.remote('redeem',client.enroll(ordinary)));
  assert.deepEqual(temp.body,{ok:true});
  assert.deepEqual(await f.list(),[]);
  const code = await f.issue();
  const enrollment = client.enroll(code);
  no(await f.send('lan','redeem',enrollment),403);
  no(await f.remote('redeem',{code}),400);
  no(await f.remote('redeem',client.enroll(code,'https://desk.example.test')),403);
  no(await f.remote('redeem',{...enrollment,publicKey:enrollment.publicKey+'='}),400);
  no(await f.remote('redeem',{...enrollment,signature:'not-a-signature!'}),400);
  assert.deepEqual(await f.list(),[]);
  const attempts = await Promise.all([f.remote('redeem',enrollment),f.remote('redeem',enrollment)]);
  assert.deepEqual(attempts.map(r=>r.status).sort(),[200,403]);
  const authorized = attempts.find(r=>r.status===200);
  const {id} = authorized.body;
  const [row] = await f.list();
  assert.ok(Number.isSafeInteger(row.createdAt));
  assert.deepEqual(row,{id,origin,createdAt:row.createdAt,paused:false});
  no(await f.remote('devices',undefined,authorized.cookie,ownerHeaders),403);
  no(await f.remote('devices/revoke',{id},authorized.cookie,ownerHeaders),403);
  no(await f.send('lan','device-challenge',{id}),403);
  no(await f.owner('device-challenge',{id}),403);
  no(await f.remote('device-challenge',{id},null,{'x-forwarded-proto':'http'}),403);
  no(await f.remote('device-challenge',{id},null,{'x-wxdesk':'0'}),403);
  no(await f.remote('device-challenge',{id},null,{origin:'https://elsewhere.test'}),403);
  const alternate = 'desk.example.test:8889';
  no(await f.remote('device-challenge',{id},null,{host:alternate,origin:'https://'+alternate}),403);
  assert.equal(lstatSync(f.path).mode & 0o777,0o600);
  const saved = readFileSync(f.path,'utf8');
  assert.ok(saved.includes(enrollment.publicKey));
  for (const secret of [code,enrollment.signature,authorized.cookie.split('=')[1]]) assert.ok(!saved.includes(secret));
  const localHeaders = {host:'192.168.7.8:5666', origin:'http://192.168.7.8:5666',
    'x-real-ip':'192.168.7.5', 'x-forwarded-proto':'http'};
  await f.unlock('unlock',localHeaders);
  no(await f.owner('pair',{trusted:true},localHeaders),403);
  good(await f.owner('pair',{},localHeaders));
});

test('challenges bind origin, device and intent, expire, and are consumed at most once', async t => {
  const f = await fixture(t);
  const a = await f.enroll(), b = await f.enroll();
  const {client,id} = a;
  const nonce = await f.challenge(id);
  no(await f.remote('device-login',b.client.login(b.id,nonce)),409);
  no(await f.remote('device-login',b.client.login(id,nonce)),403);
  no(await f.remote('device-login',client.login(id,nonce)),409);
  const wrongOrigin = client.login(id,await f.challenge(id),'auto','https://desk.example.test');
  no(await f.remote('device-login',wrongOrigin),403);
  const wrongIntent = client.login(id,await f.challenge(id),'auto');
  no(await f.remote('device-login',{...wrongIntent,intent:'manual'}),403);
  no(await f.remote('device-login',client.login(id,await f.challenge(id),'invalid')),400);
  const token = client.login(id,await f.challenge(id));
  const repeated = await Promise.all([f.remote('device-login',token),f.remote('device-login',token)]);
  assert.deepEqual(repeated.map(r=>r.status).sort(),[200,409]);
  const expired = client.login(id,await f.challenge(id));
  const now = Date.now();
  const time = t.mock.method(Date,'now',()=>now+61000);
  no(await f.remote('device-login',expired),409);
  for (let i=0;i<8;i++) await f.challenge(id);
  no(await f.remote('device-challenge',{id}),429);
  good(await f.remote('device-challenge',{id:b.id}));
  time.mock.restore();
});

test('lock-all persists across restart, requires a fresh signed manual login and resumes only that device', async t => {
  const f = await fixture(t);
  const a = await f.enroll();
  const b = await f.enroll();
  const stale = a.client.login(a.id,await f.challenge(a.id),'manual');
  no(await f.remote('lock-all',{},a.cookie),403);
  good(await f.owner('lock-all',{}));
  no(await f.remote('device-login',stale),409);
  no(await f.login(a,'auto'),423);
  assert.equal(good(await f.remote('status',undefined,a.cookie)).body.unlocked,false);
  await f.restart();
  no(await f.login(a,'auto'),423);
  f.items.get('1').storage.available=false;
  no(await f.login(a,'manual'),503);
  f.items.get('1').storage.available=true;
  no(await f.login(a,'auto'),423);
  const active=good(await f.login(a,'manual'));
  assert.deepEqual(active.body,{ok:true,trusted:true,id:a.id,renewed:false});
  no(await f.login(b,'auto'),423);
  await f.unlock();
  assert.deepEqual((await f.list()).map(d=>d.paused),[false,true]);
  good(await f.remote('lock',{},active.cookie));
  good(await f.login(a,'auto'));
  await f.restart();
  good(await f.login(a,'auto'));
  no(await f.login(b,'auto'),423);
});

test('signed authorization is bound to its desk and owner UID and salt', async t => {
  const f = await fixture(t);
  await f.select('2');
  const mac = await f.enroll();
  const {id} = mac;
  await f.select('1');
  assert.deepEqual(await f.list(),[]);
  no(await f.owner('devices/revoke',{id}),404);
  const result = good(await f.login(mac,'auto'));
  assert.equal(good(await f.remote('status',undefined,result.cookie)).body.profileId,'2');
  const ownerPath = join(f.stateDir,'owner.json');
  const previous = JSON.parse(readFileSync(ownerPath,'utf8'));
  for (const change of [{uid:'1002'},{salt:random(16)}]) {
    writeFileSync(ownerPath,JSON.stringify({...previous,...change}));
    await f.restart();
    no(await f.remote('device-challenge',{id}),401);
  }
});

test('unsafe device records fail closed without following links or overwriting them', async t => {
  const f=await fixture(t);
  const {id} = await f.enroll();
  const original = f.path + '.saved';
  const saved = readFileSync(f.path,'utf8');
  chmodSync(f.path,0o644);
  no(await f.remote('device-challenge',{id}),503);
  chmodSync(f.path,0o600);
  renameSync(f.path,original);
  symlinkSync(original,f.path);
  no(await f.owner('devices'),503);
  no(await f.owner('devices/revoke',{id}),503);
  no(await f.remote('device-challenge',{id}),503);
  assert.equal(readFileSync(original,'utf8'),saved);
  assert.ok(lstatSync(f.path).isSymbolicLink());
});

test('failed lock-all closes sessions and applies the pause once private storage recovers', async t => {
  const f = await fixture(t);
  const device = await f.enroll();
  chmodSync(f.path,0o644);
  no(await f.owner('lock-all',{}),503);
  assert.equal(good(await f.remote('status',undefined,device.cookie)).body.unlocked,false);
  chmodSync(f.path,0o600);
  no(await f.login(device,'auto'),423);
  await f.restart();
  no(await f.login(device,'auto'),423);
  good(await f.login(device,'manual'));
});

test('renewal keeps the WebSocket open, revocation closes every device session and survives restart',
  {timeout:10000}, async t => {
  const f = await fixture(t);
  const device = await f.enroll();
  const {id, cookie} = device;
  const desktop = createServer((_,res)=>res.end('mock desktop'));
  desktop.on('upgrade',(req,socket)=>{
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] +
      '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.on('error',()=>socket.destroy());
    socket.on('end',()=>socket.end());
    socket.on('data',data=>socket.write(Buffer.of(0x8a,1,data[6]^data[2])));
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
      'Sec-WebSocket-Accept: '+accept+'\r\n\r\n');
  });
  desktop.listen(f.items.get('1').upstreamSocket);
  await once(desktop,'listening');
  t.after(()=>desktop.close());
  f.app.forwardServer.listen(0,local);
  await once(f.app.forwardServer,'listening');
  async function websocket(token) {
    const req=request({host:local, port:f.app.forwardServer.address().port, agent:false,
      path:'/app/wxdesk/stream/api/websockets',
      headers:{host,origin,cookie:token,'x-forwarded-proto':'https',connection:'Upgrade',upgrade:'websocket',
        'sec-websocket-key':randomBytes(16).toString('base64'),'sec-websocket-version':'13'}});
    const opened=once(req,'upgrade');
    req.end();
    const [reply,socket]=await opened;
    assert.equal(reply.statusCode,101);
    socket.on('error',()=>socket.destroy());
    return socket;
  }
  async function ping(socket) {
    const reply=once(socket,'data');
    socket.write(Buffer.of(0x89,0x81,1,2,3,4,8));
    assert.deepEqual((await reply)[0],Buffer.of(0x8a,1,9));
  }
  const first=await websocket(cookie);
  await ping(first);
  const expiry = good(await f.remote('status',undefined,cookie)).body.expiresAt;
  const now=Date.now();
  t.mock.method(Date,'now',()=>now+5000);
  const renewed=good(await f.login(device,'auto',cookie));
  assert.deepEqual(renewed.body,{ok:true,trusted:true,id,renewed:true});
  assert.ok(renewed.cookie===cookie);
  const state=good(await f.remote('status',undefined,cookie)).body;
  assert.equal(state.sessionCount,2);
  assert.ok(state.expiresAt>expiry);
  await ping(first);
  const fresh=good(await f.login(device,'auto'));
  assert.equal(fresh.body.renewed,false);
  assert.ok(fresh.cookie!==cookie);
  const other=await websocket(fresh.cookie);
  await ping(other);
  const challenge=await f.challenge(id);
  const closed=Promise.all([once(first,'close'),once(other,'close')]);
  good(await f.owner('devices/revoke',{id}));
  await closed;
  for (const token of [cookie,fresh.cookie]) {
    assert.equal(good(await f.remote('status',undefined,token)).body.unlocked,false);
  }
  assert.deepEqual(await f.list(),[]);
  assert.equal(good(await f.owner('status')).body.sessionCount,1);
  no(await f.remote('device-login',device.client.login(id,challenge)),401);
  no(await f.remote('device-challenge',{id}),401);
  await f.restart();
  no(await f.remote('device-challenge',{id}),401);
});

test('an expired device cookie receives a new session after a fresh proof', async t => {
  const f=await fixture(t);
  const device=await f.enroll();
  const now=Date.now();
  t.mock.method(Date,'now',()=>now+101000);
  const fresh=good(await f.login(device,'auto',device.cookie));
  assert.equal(fresh.body.renewed,false);
  assert.ok(fresh.cookie && fresh.cookie!==device.cookie);
  assert.equal(good(await f.remote('status',undefined,device.cookie)).body.unlocked,false);
  assert.equal(good(await f.remote('status',undefined,fresh.cookie)).body.unlocked,true);
});
