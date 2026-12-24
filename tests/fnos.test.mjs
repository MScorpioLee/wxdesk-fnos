import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { createFnos, fnosMessage } from '../fpk/app/gateway/fnos.mjs';

const list = 'trim.file.getSharedAccessibleFolders';
const acl = 'trim.file.checkUserACL';
const first = '/vol1/1000/收件';
const second = '/vol2/1000/待发送';
const token = 'fixture-token-only';
const writable = path => ({ path, readable: true, writable: true, deletable: false });

async function fixture(t, respond) {
  const dir = await mkdtemp('/tmp/wxd-api-');
  const socketPath = join(dir, 'api.sock');
  const calls = [];
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', part => { body += part; });
    req.on('end', () => {
      const message = JSON.parse(body);
      calls.push({ method: req.method, url: req.url, headers: req.headers, message });
      const ok = data => res.end(JSON.stringify({ reqId: message.reqId, code: 0, msg: '', data }));
      respond(message, res, ok);
    });
  });
  server.listen(socketPath);
  await once(server, 'listening');
  t.after(async () => {
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await closed;
    await rm(dir, { recursive: true, force: true });
  });
  return { socketPath, calls, api: createFnos({ socketPath, token }) };
}

async function rejectsSafely(promise) {
  await assert.rejects(promise, error =>
    error instanceof Error && /[\u4e00-\u9fff]/u.test(error.message) &&
    !error.cause && !/fixture-token|upstream-secret|\/vol[12]|\/tmp\/|Bearer/i.test(error.message));
}

test('uses the fnOS socket contract, deduplicates paths and checks the bound user in one ACL request', async t => {
  const { calls, api } = await fixture(t, ({ req }, res, ok) => {
    if (req === list) ok({ paths: [first, second, first] });
    else ok([writable(second), writable(first)]);
  });
  assert.deepEqual(await api.folders(), [first, second]);
  assert.equal(await api.check('1000', [first, first, second]), undefined);
  assert.deepEqual(calls.map(c => c.message.req), [list, list, acl]);
  assert.deepEqual(calls[0].message.data, {});
  assert.deepEqual(calls[2].message.data, { uid: 1000, path: [first, second] });
  assert.equal(new Set(calls.map(c => c.message.reqId)).size, calls.length);
  for (const call of calls) {
    assert.equal(call.method, 'POST');
    assert.equal(call.url, '/api/v1/trimapp');
    assert.equal(call.headers['content-type'], 'application/json');
    assert.ok(call.headers.authorization === 'Bearer ' + token);
    assert.equal(call.message.appName, 'wxdesk');
    assert.equal(typeof call.message.reqId, 'string');
    assert.ok(!JSON.stringify(call.message).includes(token));
  }
});

test('missing tokens fail only on use and a changed environment token is read on every call', async t => {
  const original = process.env.TRIM_API_TOKEN;
  t.after(() => {
    if (original === undefined) delete process.env.TRIM_API_TOKEN;
    else process.env.TRIM_API_TOKEN = original;
  });
  delete process.env.TRIM_API_TOKEN;
  const { socketPath, calls } = await fixture(t, (msg, res, ok) => ok({ paths: [] }));
  const api = createFnos({ socketPath });
  await rejectsSafely(api.folders());
  await rejectsSafely(api.check('1000', [first]));
  await rejectsSafely(createFnos({ socketPath, token: token + '\r\n' }).folders());
  assert.equal(calls.length, 0);
  for (const value of ['fixture-token-old', 'fixture-token-new']) {
    process.env.TRIM_API_TOKEN = value;
    assert.deepEqual(await api.folders(), []);
    assert.ok(calls.at(-1).headers.authorization === 'Bearer ' + value);
  }
  assert.equal(calls.length, 2);
});

test('authorization is exact and revoked grants stop access before any further ACL request', async t => {
  let authorized = [first, second];
  const { calls, api } = await fixture(t, ({ req, data }, res, ok) => {
    if (req === list) ok({ paths: authorized });
    else ok(data.path.map(writable));
  });
  await api.check(1000, [first]);
  authorized = ['/vol1/1000', second, first + '-copy'];
  await rejectsSafely(api.check('1000', [first, second]));
  await rejectsSafely(api.check('1000', [second + '/child']));
  await rejectsSafely(api.check('1000', [second + '/']));
  assert.deepEqual(calls.map(c => c.message.req), [list, acl, list, list, list]);
  for (const uid of [null, -1, 1.5, '1e3', '', ' 1000', '4294967295']) {
    await rejectsSafely(api.check(uid, [second]));
  }
  for (const paths of [null, [], [null], ['relative'], [second + '/../other']]) {
    await rejectsSafely(api.check('1000', paths));
  }
  assert.equal(calls.length, 5);
});

test('every ACL result must match exactly once and contain both literal boolean grants', async t => {
  let rows;
  const { api } = await fixture(t, ({ req }, res, ok) =>
    ok(req === list ? { paths: [first, second] } : rows));
  const a = writable(first);
  const b = writable(second);
  for (rows of [
    null, {}, [], [a], [a, a], [a, b, b], [a, null], [a, writable(second + '/other')],
    [a, { ...b, readable: false }], [a, { ...b, writable: false }],
    [a, { ...b, readable: 'true' }], [a, { ...b, writable: 1 }],
  ]) await rejectsSafely(api.check('1000', [first, second]));
});

test('server failures, invalid responses, oversized bodies and socket errors remain private', async t => {
  let reply;
  const { api, socketPath } = await fixture(t, (msg, res) => reply(res));
  const ok = JSON.stringify({ code: 0, data: { paths: [first] } });
  for (reply of [
    res => res.writeHead(503).end('upstream-secret'),
    res => res.end('not JSON: upstream-secret'),
    res => res.end(JSON.stringify({ code: 1, msg: 'upstream-secret ' + token, data: { paths: [first] } })),
    res => res.end(JSON.stringify({ reqId: 'wrong', code: 0, data: { paths: [first] } })),
    res => res.end(JSON.stringify({ code: 0, data: { paths: [first, null] } })),
    res => res.end(JSON.stringify({ code: 0, data: {} })),
    res => res.end(ok + ' '.repeat(1024 ** 2)),
    res => { res.write(ok); res.end(' '.repeat(1024 ** 2)); },
  ]) await rejectsSafely(api.folders());
  await rejectsSafely(createFnos({ socketPath: socketPath + '.missing', token }).folders());
  await rejectsSafely(createFnos({ socketPath: '', token }).folders());
});

test('timeout covers a stalled response after its headers arrive', { timeout: 6000 }, async t => {
  const { api } = await fixture(t, (msg, res) => res.write('{"code":0,'));
  await rejectsSafely(api.folders());
});

test('a platform failure never asks the user to reauthorize a folder or exposes a raw message', async t => {
  let status = 200, code = 0;
  const { api, socketPath } = await fixture(t, ({reqId}, res) => {
    res.statusCode = status;
    res.end(JSON.stringify({reqId, code, msg: 'upstream-secret', data: {paths:[]}}));
  });
  assert.equal(fnosMessage(new Error('upstream-secret')), undefined);
  assert.deepEqual(await api.folders(), []);
  const safe = pattern => error => pattern.test(fnosMessage(error)) && !error.message.includes('upstream-secret');
  await assert.rejects(api.check(1000,[first]),safe(/可访问文件/));
  await assert.rejects(createFnos({socketPath,token:''}).folders(),safe(/凭据/));
  for (const [http, application, expected] of [
    [401,200004,/凭据/], [403,200003,/授权服务/], [404,200005,/接口/],
  ]) {
    status = http; code = 0;
    await assert.rejects(api.folders(), safe(expected));
    status = 200; code = application;
    await assert.rejects(api.folders(), safe(expected));
  }
});
