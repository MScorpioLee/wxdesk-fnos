import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {EventEmitter, once} from 'node:events';
import {mkdtemp, readFile, rm, stat} from 'node:fs/promises';
import {createServer, request} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {runtime} from '../fpk/app/gateway/environment.mjs';
import {createGateway} from '../fpk/app/gateway/server.mjs';

// Separate directions like the inherited supervisor socket. A write must never
// loop back into the gateway as a status update.
class Channel extends EventEmitter {
  commands = [];
  destroyed = false;
  setEncoding(name) { assert.equal(name, 'utf8'); return this; }
  write(command) {
    assert.equal(this.destroyed, false);
    this.commands.push(command);
    return true;
  }
  report(state) { this.emit('data', JSON.stringify(state) + '\n'); }
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit('close');
  }
}

async function temporaryState(t) {
  const dir = await mkdtemp(join(tmpdir(), 'wx-environment-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  return dir;
}

function managed(t, stateDir, storage = {available:true}) {
  const channel = new Channel();
  const environment = runtime({stateDir, storage, channel});
  t.after(() => environment.close());
  return {channel, environment};
}

const invalidSources = [null, false, 1, {}, ['hub'], '', 'AUTO', 'hub ', 'ghcr\npause',
  'ghcr.io', 'other', 'https://other.invalid/path', 'system 2'];

test('only fixed image source choices enter the control channel; auto retains the old wire format', async t => {
  const {environment, channel} = managed(t, await temporaryState(t));
  for (const source of invalidSources) assert.equal(environment.install(source), false);
  assert.equal(environment.phase, 'idle');
  assert.deepEqual(channel.commands, []);
  for (const source of ['auto', 'hub', 'ghcr', 'system']) {
    assert.equal(environment.install(source), true);
    assert.equal(environment.install('auto'), false);
    channel.report({phase:'error'});
  }
  assert.equal(environment.install(), true);
  assert.deepEqual(channel.commands, ['install\n','install hub\n','install ghcr\n','install system\n','install\n']);
});

test('first install waits for an explicit request and successful readiness before auto-resume', async t => {
  const stateDir = await temporaryState(t);
  const marker = join(stateDir, 'environment-installed');
  const storage = {available:false};
  assert.equal(runtime({stateDir, storage}), undefined);
  t.mock.timers.enable({apis:['setInterval', 'Date']});
  const tick = ms => t.mock.timers.tick(ms);
  const {environment, channel} = managed(t, stateDir, storage);
  assert.equal(environment.install(), false);
  storage.available = true;
  tick(60000);
  assert.deepEqual(environment.status(false), {phase:'idle', stalled:false});
  assert.deepEqual(channel.commands, []);
  assert.equal(environment.install(), true);
  assert.equal(environment.install(), false);
  assert.deepEqual(channel.commands, ['install\n']);
  channel.report({phase:'starting'});
  await assert.rejects(stat(marker), {code:'ENOENT'});
  assert.equal(environment.status(true), undefined);
  assert.equal(environment.install(), false);
  assert.equal(await readFile(marker, 'utf8'), '1\n');
  assert.equal((await stat(marker)).mode & 0o077, 0);
  environment.close();

  storage.available = false;
  const resumed = managed(t, stateDir, storage);
  tick(4500);
  assert.deepEqual(resumed.channel.commands, []);
  storage.available = true;
  tick(4500);
  assert.deepEqual(resumed.channel.commands, ['install\n']);
  storage.available = false;
  tick(4500);
  assert.deepEqual(resumed.channel.commands, ['install\n', 'pause\n']);
  assert.equal(resumed.environment.status(false).phase, 'idle');
  storage.available = true;
  tick(4500);
  assert.deepEqual(resumed.channel.commands, ['install\n', 'pause\n', 'install\n']);
});

test('a desktop already running when the gateway starts does not need another install', async t => {
  const stateDir = await temporaryState(t);
  t.mock.timers.enable({apis:['setInterval', 'Date']});
  const storage = {available:true};
  const {environment, channel} = managed(t, stateDir, storage);
  assert.equal(environment.status(true), undefined);
  assert.equal(environment.install(), false);
  assert.deepEqual(channel.commands, []);
  storage.available = false;
  t.mock.timers.tick(3000);
  assert.deepEqual(channel.commands, ['pause\n']);
  storage.available = true;
  t.mock.timers.tick(3000);
  assert.deepEqual(channel.commands, ['pause\n', 'install\n']);
  assert.equal(environment.status(true), undefined);
  channel.destroy();
  // The picture can outlive the manager. Once it disappears, show the
  // disconnected state instead of waiting for a restart that cannot happen.
  assert.equal(environment.status(true), undefined);
  assert.equal(environment.status(false).phase, 'error');
  assert.equal(environment.install(), false);
});

test('progress handles split and coalesced records, stalls, startup timeouts and retry', async t => {
  const stateDir = await temporaryState(t);
  t.mock.timers.enable({apis:['setInterval', 'Date']});
  const {environment, channel} = managed(t, stateDir);
  assert.equal(environment.install(), true);
  const progress = {phase:'downloading', downloaded:512, total:0, speed:120,
    layersDone:1, layersTotal:4, message:'正在下载镜像'};
  const line = JSON.stringify(progress);
  channel.emit('data', line.slice(0, 17));
  assert.equal(environment.status(false).phase, 'checking');
  channel.emit('data', line.slice(17) + '\n');
  assert.deepEqual(environment.status(false), {...progress, stalled:false});
  t.mock.timers.tick(26000);
  assert.equal(environment.status(false).stalled, true);
  channel.emit('data', '{"phase":"checking"}\n{"phase":"extracting","layersDone":3}\n');
  assert.deepEqual(environment.status(false), {phase:'extracting', layersDone:3, stalled:false});
  channel.report({phase:'starting'});
  t.mock.timers.tick(151000);
  assert.equal(environment.status(false).phase, 'error');
  assert.equal(environment.install(), true);
  assert.deepEqual(channel.commands, ['install\n', 'install\n']);
});

test('a disconnected or invalid supervisor cannot receive another command', async t => {
  const dir = await temporaryState(t);
  for (const disconnect of [
    c => c.destroy(),
    c => c.emit('error', new Error('private transport detail')),
    c => c.emit('data', '{bad json}\n'),
    c => c.report({phase:'unknown'}),
    c => c.emit('data', 'x'.repeat(65537)),
  ]) {
    const {environment, channel} = managed(t, dir);
    assert.equal(environment.install(), true);
    disconnect(channel);
    const status = environment.status(false);
    assert.equal(status.phase, 'error');
    assert.doesNotMatch(status.message, /private transport detail/);
    assert.equal(environment.install(), false);
    assert.deepEqual(channel.commands, ['install\n']);
    environment.close();
  }
});

const loopback = '127.0.0.1';
const base = '/app/wxdesk/';
async function listen(t, server) {
  server.listen(0, loopback);
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return server.address().port;
}

function client(port) {
  let cookie = '';
  return async (path, data, headers = {}) => {
    const post = data !== undefined;
    const req = request({
      host:loopback, port, path:base + path, method:post ? 'POST' : 'GET',
      agent:false, signal:AbortSignal.timeout(5000),
      // Both listeners get the same fnOS headers. The paired listener must
      // ignore them and admit only its own redeemed cookie.
      headers:{Host:'desk.test', 'X-Forwarded-Proto':'https', 'X-Trim-Userid':'1001',
        'X-Trim-Isadmin':'true', Cookie:cookie, ...(post ? {Origin:'https://desk.test',
          'X-Wxdesk':'1', 'Content-Type':'application/json'} : {}), ...headers}
    });
    const reply = once(req, 'response');
    req.end(post ? JSON.stringify(data) : undefined);
    const [res] = await reply;
    if (res.headers['set-cookie']) cookie = res.headers['set-cookie'][0].split(';')[0];
    let raw = '';
    res.setEncoding('utf8');
    for await (const part of res) raw += part;
    return {status:res.statusCode, body:path.startsWith('api/') ? JSON.parse(raw) : raw};
  };
}

test('only an unlocked administrator can choose an install source; paired devices see progress', {timeout:15000}, async t => {
  const stateDir = await temporaryState(t);
  const channel = new Channel();
  const storage = {available:false, start(){}, stop(){},
    get status() { return {storageRequired:!this.available}; }};
  const environment = runtime({stateDir, storage, channel});
  let online = false;
  const upstreamPort = await listen(t, createServer((req, res) => {
    res.writeHead(online && req.url === base + 'stream/' ? 200 : 503).end();
  }));
  const gateway = await createGateway({stateDir, storage, environment, upstreamPort,
    internalPassword:randomBytes(32).toString('hex'), forwardMode:'auto'});
  const admin = client(await listen(t, gateway));
  const paired = client(await listen(t, gateway.forwardServer));
  const status = async requester => {
    const response = await requester('api/status');
    assert.equal(response.status, 200);
    return response.body;
  };
  const install = (requester, body = {}, headers) => requester('api/environment', body, headers);

  assert.equal((await admin('environment.js')).status, 200);
  assert.equal((await status(admin)).environment, undefined);
  assert.equal((await install(admin)).status, 403);
  assert.equal((await admin('api/setup', {password:'Test-' + randomBytes(20).toString('hex')})).status, 200);
  assert.equal((await status(admin)).environment, undefined);
  assert.equal((await install(admin)).status, 409);
  storage.available = true;
  assert.equal((await status(admin)).environment.phase, 'idle');
  assert.equal((await status(paired)).environment, undefined);
  assert.equal((await install(paired)).status, 403);
  const {code} = (await admin('api/pair', {})).body;
  assert.equal((await paired('api/redeem', {code})).status, 200);
  assert.equal((await status(paired)).environment.phase, 'idle');
  assert.equal((await install(paired)).status, 403);
  assert.equal((await install(paired, {source:'ghcr'})).status, 403);
  for (const headers of [{'X-Trim-Userid':'1002'}, {'X-Trim-Isadmin':'false'},
    {'X-Wxdesk':'0'}, {Origin:'https://other.test'}, {'Content-Type':'text/plain'}]) {
    assert.equal((await install(admin, {}, headers)).status, 403);
  }
  for (const body of [{image:'custom'}, {path:'/example'}, {action:'install'}, [], null,
    {source:'ghcr', image:'other'}, {source:'auto', profileId:'2'}, ...invalidSources.map(source => ({source}))]) {
    assert.equal((await install(admin, body)).status, 400);
  }
  assert.equal((await admin('api/environment')).status, 403);
  assert.deepEqual(channel.commands, []);

  const submitted = await Promise.all([install(admin), install(admin)]);
  assert.deepEqual(submitted.map(r => r.status).sort(), [202, 409]);
  assert.deepEqual(submitted.find(r => r.status === 202).body, {ok:true});
  assert.deepEqual(channel.commands, ['install\n']);
  assert.equal((await status(admin)).environment.phase, 'checking');
  const progress = {phase:'downloading', downloaded:300, total:750, speed:150,
    layersDone:2, layersTotal:5, message:'正在下载镜像', stalled:false};
  channel.report(progress);
  for (const requester of [admin, paired]) assert.deepEqual((await status(requester)).environment, progress);
  assert.equal((await install(admin)).status, 409);
  channel.report({phase:'error', message:'下载中断'});
  assert.equal((await status(paired)).environment.message, '下载中断');
  assert.equal((await install(paired)).status, 403);
  assert.equal((await install(admin)).status, 202);
  assert.deepEqual(channel.commands, ['install\n', 'install\n']);
  for (const source of ['auto', 'hub', 'system', 'ghcr']) {
    channel.report({phase:'error', message:'下载中断'});
    assert.equal((await install(admin, {source})).status, 202);
    assert.equal((await install(admin, {source:'hub'})).status, 409);
  }
  const commands = ['install\n','install\n','install\n','install hub\n','install system\n','install ghcr\n'];
  assert.deepEqual(channel.commands, commands);
  channel.report({phase:'starting'});
  online = true;
  for (const requester of [admin, paired]) {
    const state = await status(requester);
    assert.equal(state.ready, true);
    assert.equal(state.environment, undefined);
  }
  assert.equal((await install(admin)).status, 409);
  online = false;
  const lost = await status(paired);
  assert.equal(lost.ready, false);
  assert.equal(lost.environment.phase, 'starting');
  channel.destroy();
  assert.equal((await status(admin)).environment.phase, 'error');
  assert.equal((await install(admin)).status, 409);
  assert.deepEqual(channel.commands, commands);
  assert.equal((await admin('api/lock-all', {})).status, 200);
  for (const requester of [admin, paired]) assert.equal((await status(requester)).environment, undefined);
});

test('background readings require one minute without a view, survive reconnect and expire', async t => {
  const stateDir = await temporaryState(t);
  t.mock.timers.enable({apis:['setInterval', 'Date'], now:100000});
  const {environment, channel} = managed(t, stateDir);
  const sample = memoryBytes => channel.report({phase:'usage', memoryBytes});
  const tick = ms => t.mock.timers.tick(ms);
  assert.equal(environment.install(), true);
  tick(90000);
  channel.report({phase:'starting', started:true});
  tick(30000);
  sample(400);
  assert.equal(environment.status(false).stalled, true);
  assert.equal(environment.memoryBytes, 400);
  assert.equal(environment.backgroundSample, undefined);
  environment.status(true);
  environment.setStreaming(true);
  tick(65000);
  sample(500);
  assert.equal(environment.backgroundSample, undefined);
  environment.setStreaming(false);
  tick(59999);
  sample(450);
  assert.equal(environment.backgroundSample, undefined);
  tick(1);
  sample(320);
  const expected = {at:Date.now(), bytes:320};
  assert.deepEqual(environment.backgroundSample, expected);
  environment.setStreaming(true);
  tick(10000);
  sample(520);
  assert.equal(environment.memoryBytes, 520);
  assert.deepEqual(environment.backgroundSample, expected);
  tick(1790000);
  assert.equal(environment.backgroundSample, undefined);
  assert.equal(environment.memoryBytes, undefined);
  environment.setStreaming(false);
  tick(60000);
  sample(310);
  assert.equal(environment.backgroundSample.bytes, 310);
  channel.report({phase:'error', message:'退出'});
  assert.equal(environment.backgroundSample, undefined);
  assert.equal(environment.memoryBytes, undefined);
  assert.equal(channel.destroyed, false);
});
