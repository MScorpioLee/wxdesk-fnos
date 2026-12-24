import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {EventEmitter, once} from 'node:events';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {createServer, request} from 'node:http';
import {join} from 'node:path';
import test from 'node:test';
import {createGateway} from '../fpk/app/gateway/server.mjs';
import {routeProgress, workspaces} from '../fpk/app/gateway/workspaces.mjs';

const base = '/app/wxdesk/';
const admin = {'X-Trim-Userid': '1001', 'X-Trim-Isadmin': 'true'};
const mkdir = path => { mkdirSync(path, {mode: 0o700}); return path; };
const read = path => readFileSync(path, 'utf8');
const password = () => 'Wx5-' + randomBytes(20).toString('hex');

class Control extends EventEmitter {
  commands = [];
  setEncoding() { return this; }
  write(command) { this.commands.push(command); return true; }
  destroy() { this.emit('close'); }
  report(...reports) {
    const text = reports.map(r => JSON.stringify(r) + '\n').join('');
    this.emit('data', text.slice(0, 7));
    this.emit('data', text.slice(7));
  }
}

test('control channels add only their own account ID to validated source and pause commands', t => {
  const control = new Control();
  const bus = routeProgress(control);
  t.after(() => bus.close());
  for (const id of [2, '00', '100', '1 ghcr', '2\npause']) assert.throws(() => bus.channel(id));
  const primary = bus.channel('1'), extra = bus.channel('2');
  for (const command of ['install 2\n', 'install 1 ghcr\n', 'install ghcr\npause\n', 'install hub\n\n',
    'install registry\n', 'install hub ', 'pause hub\n', 'pause 2\n', 'install\r\n', ['install\n']]) {
    extra.write(command);
  }
  assert.deepEqual(control.commands, []);
  for (const c of [primary, extra]) {
    c.write('install\n');
    c.write('install ghcr\n');
    c.write('install hub\n');
    c.write('install system\n');
    c.write('pause\n');
  }
  assert.deepEqual(control.commands, [
    'install\n', 'install ghcr\n', 'install hub\n', 'install system\n', 'pause\n',
    'install 2\n', 'install 2 ghcr\n', 'install 2 hub\n', 'install 2 system\n', 'pause 2\n'
  ]);
});

function temporary(t) {
  // Keep the account-specific transport below Darwin's Unix socket path limit.
  const root = realpathSync.native(mkdtempSync('/tmp/wxw-'));
  const dir = mkdir(join(root, 'var')), share = mkdir(join(root, 'share')), target = mkdir(join(root, 'app'));
  for (const sub of ['internal', 'transport', 'gateway', 'mounts', 'profile']) mkdir(join(dir, sub));
  const internalPassword = randomBytes(32).toString('hex');
  writeFileSync(join(dir, 'internal/password'), internalPassword, {mode: 0o600});
  const grants = new Set();
  function grant(path) { grants.add(mkdir(path)); return path; }
  function parents(key) {
    const group = grant(join(root, key));
    return Object.fromEntries(['profile', 'exchange', 'backup'].map(k => [k, grant(join(group, k))]));
  }
  const first = parents('A'), second = parents('B');
  const fnos = {
    async folders() { return [...grants]; },
    async check(uid, paths) {
      if (uid !== '1001' || !paths.every(p => grants.has(p))) throw Error('Access denied');
    },
  };
  const options = {dir, target, share, fnos, isLocal: path => path.startsWith(root + '/')};
  const control = new Control();
  const profiles = workspaces({...options, control});
  const servers = [];
  async function listen(server, socketPath) {
    servers.push(server);
    if (socketPath) server.listen(socketPath);
    else server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return socketPath ? {socketPath} : {host: '127.0.0.1', port: server.address().port};
  }
  t.after(async () => {
    for (const server of servers.reverse()) {
      if (server.listening) await new Promise(resolve => server.close(resolve));
    }
    if (!servers.length) profiles.close();
    rmSync(root, {recursive: true, force: true});
  });
  async function desktop(id) {
    const home = id === '1' ? dir : join(dir, 'accounts', id);
    const key = read(join(home, 'internal/password'));
    const expected = 'Basic ' + Buffer.from('wxdesk:' + key).toString('base64');
    const server = createServer((req, res) => {
      if (req.headers.authorization !== expected || req.headers.cookie || req.headers['x-trim-userid']) {
        res.writeHead(403).end();
      } else res.end('desktop-' + id);
    });
    await listen(server, join(home, 'transport/desktop.sock'));
  }
  async function gateway() {
    const server = await createGateway({stateDir: join(dir, 'gateway'), profiles, internalPassword,
      upstreamSocket: join(dir, 'transport/desktop.sock'), forwardMode: 'proxy'});
    const nas = client(await listen(server, join(target, 'app.sock')), admin);
    const remote = client(await listen(server.forwardServer), {});
    const cookie = session(await nas('setup', null, {password: password()}));
    return {nas, remote, cookie};
  }
  return {root, dir, first, second, grants, grant, options, control, profiles, desktop, gateway};
}

function client(connection, identity) {
  return async (action, cookie, data, extra = {}) => {
    const post = data !== undefined;
    const content = Buffer.isBuffer(data) ? 'application/octet-stream' : 'application/json';
    const headers = {Host: 'nas.test', 'X-Forwarded-Proto': 'https', ...identity,
      ...(cookie ? {Cookie: cookie} : {}),
      ...(post ? {Origin: 'https://nas.test', 'X-Wxdesk': '1', 'Content-Type': content} : {}), ...extra};
    const path = base + (action === 'stream/' ? action : 'api/' + action);
    const req = request({...connection, path, agent: false, method: post ? 'POST' : 'GET', headers,
      signal: AbortSignal.timeout(5000)});
    const reply = once(req, 'response');
    req.end(Buffer.isBuffer(data) ? data : JSON.stringify(data));
    const [res] = await reply;
    let body = '';
    res.setEncoding('utf8');
    for await (const chunk of res) body += chunk;
    return {status: res.statusCode, headers: res.headers, body};
  };
}
function ok(reply) {
  assert.ok(reply.status >= 200 && reply.status < 300, 'Unexpected HTTP ' + reply.status);
  return reply;
}
const json = reply => JSON.parse(ok(reply).body);
function denied(reply) {
  assert.ok(reply.status >= 400 && reply.status < 500, 'Expected rejection, got HTTP ' + reply.status);
}
function session(reply) {
  const set = ok(reply).headers['set-cookie']?.[0];
  assert.ok(set?.includes('; HttpOnly') && set.includes('; Secure') && set.includes('; SameSite=Strict'));
  return set.split(';')[0];
}

test('admin creation and selection rotate one cookie, cancel pending pairing and isolate storage', async t => {
  const {root, dir, first, second, grant, gateway} = temporary(t);
  const {nas, remote, cookie} = await gateway();
  const initial = json(await nas('status', cookie));
  assert.equal(initial.profileId, '1');
  assert.equal(initial.profiles[0].state, 'unconfigured');
  denied(await nas('profiles'));
  denied(await nas('profiles', null, {name: '未登录'}));
  denied(await nas('profiles', cookie, {name: '越权'}, {'X-Trim-Userid': '1002'}));
  denied(await nas('profiles', cookie, {name: '越权'}, {'X-Trim-Isadmin': 'false'}));
  denied(await nas('profiles', cookie, {name: '跨站'}, {Origin: 'https://other.test'}));
  denied(await nas('profiles', cookie, {name: '工作', dir: root}));
  denied(await nas('profiles/select', cookie, {id: '../1'}));
  ok(await nas('storage', cookie, first));
  const code = json(await nas('pair', cookie, {})).code;
  const next = session(await nas('profiles', cookie, {name: ' 工作 '}));
  assert.ok(next !== cookie);
  assert.equal(json(await nas('status', cookie)).unlocked, false);
  denied(await nas('profiles', cookie));
  denied(await nas('files', cookie));
  denied(await remote('redeem', null, {code}));
  const state = json(await nas('status', next));
  assert.equal(state.profileId, '2');
  assert.equal(state.profileName, '工作');
  assert.equal(state.expiresAt, initial.expiresAt);
  assert.equal(state.storageRequired, true);
  assert.equal(state.sessionCount, 1);
  assert.deepEqual(state.profiles.map(p => p.id), ['1', '2']);
  assert.ok(!JSON.stringify(state.profiles).includes(root));
  denied(await nas('profiles', next, {name: '工作'}));
  denied(await nas('environment', next, {}));
  denied(await nas('pair', next, {}));
  const nested = grant(join(first.backup, 'nested'));
  const choices = json(await nas('storage', next)).folders;
  assert.ok(Object.values(second).every(p => choices.includes(p)));
  for (const p of [first.profile, first.exchange, nested, join(root, 'A')]) {
    assert.ok(!choices.includes(p));
    denied(await nas('storage', next, {...second, profile: p}));
  }
  assert.ok(!existsSync(join(dir, 'accounts/2/gateway/storage.json')));
  ok(await nas('storage', next, second));
  for (const [home, parents] of [[dir, first], [join(dir, 'accounts/2'), second]]) {
    assert.equal(realpathSync.native(join(home, 'mounts/profile')), join(parents.profile, '微信工作台资料/home'));
    assert.equal(realpathSync.native(join(home, 'mounts/exchange')), join(parents.exchange, '微信工作台收发'));
    assert.ok(existsSync(join(home, 'internal/mounts.ready')));
  }
  const selected = session(await nas('profiles/select', next, {id: '1'}));
  denied(await nas('profiles/select', next, {id: '1'}));
  assert.equal(json(await nas('status', selected)).profileId, '1');
});

test('a paired device stays on its own Unix desktop and exchange after the admin switches', async t => {
  const {first, second, profiles, grants, gateway, desktop} = temporary(t);
  const {nas, remote, cookie} = await gateway();
  ok(await nas('storage', cookie, first));
  const next = session(await nas('profiles', cookie, {name: '工作'}));
  ok(await nas('storage', next, second));
  await desktop('1');
  await desktop('2');
  const code = json(await nas('pair', next, {})).code;
  const paired = session(await remote('redeem', null, {code}));
  assert.equal(json(await nas('status', next)).pairState, 'used');
  assert.equal(ok(await nas('stream/', next)).body, 'desktop-2');
  const owner = session(await nas('profiles/select', next, {id: '1'}));
  denied(await nas('stream/', next));
  assert.equal(ok(await nas('stream/', owner)).body, 'desktop-1');
  assert.equal(ok(await remote('stream/', paired)).body, 'desktop-2');
  const state = json(await remote('status', paired));
  assert.equal(state.profileId, '2');
  assert.equal(state.profileName, '工作');
  assert.equal(state.ready, true);
  assert.equal(state.sessionCount, 2);
  for (const k of ['profiles', 'pairState', 'storageRequired', 'storageError']) assert.ok(!(k in state));
  for (const [action, data] of [['profiles'], ['profiles', {name: '额外'}], ['profiles/select', {id: '1'}],
    ['storage'], ['storage', first], ['environment', {}], ['pair', {}], ['lock-all', {}]]) {
    denied(await remote(action, paired, data, admin));
  }
  const upload = 'files/upload?name=same.txt';
  const download = 'files/download?box=outbox&name=same.txt';
  ok(await nas(upload, owner, Buffer.from('primary')));
  assert.deepEqual(json(await remote('files', paired)).files, []);
  ok(await remote(upload, paired, Buffer.from('secondary')));
  assert.equal(ok(await nas(download, owner)).body, 'primary');
  assert.equal(ok(await remote(download, paired)).body, 'secondary');
  grants.delete(second.profile);
  await profiles.items.get('2').storage.refresh();
  denied(await remote('stream/', paired));
  denied(await remote('files', paired));
  assert.equal(ok(await nas('stream/', owner)).body, 'desktop-1');
  assert.equal(json(await nas('status', owner)).sessionCount, 1);
});

test('supervisor commands, split progress and memory samples stay with their own account', async t => {
  const {first, second, control, gateway, desktop} = temporary(t);
  const {nas, cookie} = await gateway();
  ok(await nas('storage', cookie, first));
  ok(await nas('environment', cookie, {}));
  const next = session(await nas('profiles', cookie, {name: '工作'}));
  ok(await nas('storage', next, second));
  ok(await nas('environment', next, {}));
  assert.deepEqual(control.commands, ['install\n', 'install 2\n']);
  control.report({phase: 'downloading'}, {profileId: '2', phase: 'starting', started: true});
  const status = json(await nas('status', next));
  assert.equal(status.environment.phase, 'starting');
  assert.deepEqual(status.profiles.map(d => d.state), ['installing', 'starting']);
  await desktop('1');
  await desktop('2');
  assert.equal(json(await nas('status', next)).ready, true);
  const owner = session(await nas('profiles/select', next, {id: '1'}));
  assert.equal(json(await nas('status', owner)).ready, true);
  const a = 100 * 1024 ** 2, b = 321 * 1024 ** 2;
  control.report({profileId: '2', phase: 'usage', memoryBytes: b},
    {profileId: '1', phase: 'usage', memoryBytes: a},
    {profileId: '99', phase: 'usage', memoryBytes: 42});
  const list = json(await nas('profiles', owner)).profiles;
  assert.deepEqual(list.map(d => [d.id, d.state, d.memoryBytes]), [['1', 'online', a], ['2', 'online', b]]);
  control.report({profileId: '2', phase: 'usage', memoryBytes: b + 1});
  assert.deepEqual(json(await nas('status', owner)).profiles.map(d => d.memoryBytes), [a, b + 1]);
  control.report({profileId: '2', phase: 'usage', memoryBytes: -1},
    {profileId: '1', phase: 'usage', memoryBytes: 'invalid'});
  assert.deepEqual(json(await nas('profiles', owner)).profiles.map(d => d.memoryBytes), [a, b + 1]);
  const now = Date.now();
  const clock = t.mock.method(Date, 'now', () => now + 61000);
  try {
    control.report({profileId: '1', phase: 'usage', memoryBytes: 0});
    const stale = json(await nas('profiles', owner)).profiles;
    assert.equal(stale[0].memoryBytes, 0);
    assert.ok(!('memoryBytes' in stale[1]));
  } finally { clock.mock.restore(); }
  assert.deepEqual(control.commands, ['install\n', 'install 2\n']);
  control.report({profileId:'2', phase:'error', message:'下载中断'});
  const retry = session(await nas('profiles/select', owner, {id:'2'}));
  ok(await nas('environment', retry, {source:'ghcr'}));
  assert.deepEqual(control.commands, ['install\n', 'install 2\n', 'install 2 ghcr\n']);
});

test('overlapping reservations are rechecked after ACL waits and survive restart', async t => {
  const {profiles, first, second, options} = temporary(t);
  const a = profiles.items.get('1').storage, b = profiles.add('工作').storage;
  a.start('1001', () => {});
  b.start('1001', () => {});
  const original = options.fnos.check;
  let unblock, entered;
  const gate = new Promise(resolve => { unblock = resolve; });
  const waiting = new Promise(resolve => { entered = resolve; });
  options.fnos.check = async (uid, paths) => {
    await original(uid, paths);
    if (paths.includes(second.profile)) { entered(); await gate; }
  };
  const attempt = b.configure('1001', {...second, backup: first.exchange}, () => true);
  await waiting;
  try { await a.configure('1001', first, () => true); } finally { unblock(); }
  await assert.rejects(attempt);
  assert.equal(b.status.storageRequired, true);
  assert.ok(!existsSync(join(second.profile, '微信工作台资料')));
  profiles.close();
  options.fnos.check = original;
  const restarted = workspaces(options);
  try {
    const restored = restarted.items.get('1').storage;
    const empty = restarted.items.get('2').storage;
    for (const store of [restored, empty]) store.start('1001', () => {});
    await restored.refresh();
    assert.ok(restored.available);
    await assert.rejects(empty.configure('1001', {...second, profile: first.backup}, () => true));
    await empty.configure('1001', second, () => true);
    assert.ok(empty.available);
  } finally { restarted.close(); }
});
