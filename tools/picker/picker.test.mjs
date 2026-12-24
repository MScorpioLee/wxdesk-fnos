import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL('../../fpk/app/gateway/site/picker.js', import.meta.url), 'utf8');
const path = '/vol3/1000/微信 资料';
const split = ['pickFile', 'authorizeSharedFile'];
const combined = ['pickSharedFile'];
const plain = value => JSON.parse(JSON.stringify(value));

// Only model the surrounding host. The real, bundled SDK negotiates and
// dispatches all API calls, including its own fallback probes and retries.
function page(results, methods = combined, { standalone = false, miss = 0, mobile } = {}) {
  const listeners = new Set(), calls = [], probes = [], handlers = [];
  const origin = 'https://nas.invalid';
  function respond(data) {
    queueMicrotask(() => {
      for (const handler of [...listeners]) handler({ source: parent, data, origin });
    });
  }
  const window = {
    // Speed up the SDK's 1500 ms Penpal discovery timers only.
    setTimeout: (fn, ms) => setTimeout(fn, ms === 1500 ? 5 : ms),
    addEventListener(event, fn) { if (event === 'message') listeners.add(fn); },
    removeEventListener(event, fn) { if (event === 'message') listeners.delete(fn); },
    postMessage(request) {
      probes.push(request);
      respond({ ...request, kind: 'response', payload: { ok: true, result: { available: false } } });
    }
  };
  const parent = window.parent = standalone || mobile ? window : {
    postMessage(request) {
      calls.push(request);
      if (request.penpal === 'syn' && miss-- <= 0) {
        respond({ penpal: 'synAck', id: 'test', appName: 'wxdesk', config: {}, methodNames: methods });
      }
      if (request.penpal === 'call') {
        const result = results.shift();
        respond({ penpal: 'reply', id: request.id,
          resolution: result instanceof Error ? 'rejected' : 'fulfilled', returnValue: result });
      }
    }
  };
  if (mobile) {
    window.flutter_inappwebview = {
      _platformReady: true,
      async callHandler(name, options) {
        handlers.push({ name, options });
        const result = name === 'getAppMessage' ? { appApi: mobile } : results.shift();
        return JSON.stringify({ result: JSON.stringify(result) });
      }
    };
  }
  runInNewContext(source, { window, parent, navigator: { userAgent: mobile ? 'FNAppVer/1.0' : 'test' },
    setTimeout, clearTimeout, URL, URLSearchParams }, { codeGeneration: { strings: false, wasm: false } });
  return { ...window.WxFolderPicker, calls, probes, handlers,
    requests: () => calls.filter(c => c.penpal === 'call') };
}

test('飞牛 iframe 在加载时握手，点击才请求目录，连续单选复用连接', async () => {
  const { pick, calls, requests } = page([{ code: 0, data: [path] }, { code: 0, data: [] }]);
  await nextTurn();
  assert.deepEqual(calls.map(c => c.penpal), ['syn', 'ack']);
  const pending = pick('请选择文件夹');
  await assert.rejects(pick(), /已经打开/);
  assert.equal(await pending, path);
  assert.equal(await pick(), null);
  assert.equal(calls.filter(c => c.penpal === 'syn').length, 1);
  assert.deepEqual(requests().map(c => c.methodName), ['pickSharedFile', 'pickSharedFile']);
  assert.deepEqual(plain(requests()[0].args), [{
    title: '请选择文件夹', okText: '确认授权', multiple: false, creatable: true
  }]);
});

test('初次探测没有宿主，下次点击可重新握手，业务请求只发一次', async () => {
  const { pick, calls, requests } = page([{ code: 0, data: [path] }], combined, { miss: 2 });
  await assert.rejects(pick(), /未能连接/);
  assert.equal(requests().length, 0);
  assert.equal(await pick(), path);
  assert.equal(calls.filter(c => c.penpal === 'syn').length, 3);
  assert.equal(requests().length, 1);
});

test('独立页面加载不探测，主动选择才提示从飞牛桌面打开', async () => {
  const { pick, probes } = page([], combined, { standalone: true });
  await nextTurn();
  assert.equal(probes.length, 0);
  await assert.rejects(pick(), /飞牛桌面/);
  assert.equal(probes.length, 1);
});

test('仅有分步接口时，以目录模式单选，仅授权本次选择的绝对路径', async () => {
  const { pick, requests } = page([[path], { code: 0, data: true }], split);
  assert.equal(await pick(), path);
  assert.deepEqual(requests().map(c => c.methodName), split);
  assert.deepEqual(plain(requests()[0].args), [{
    title: '选择授权目录', okText: '确认授权', multiple: false, creatable: true, directory: true
  }]);
  assert.deepEqual(plain(requests()[1].args), [path]);
});

test('分步接口不完整时不发起选择或授权', async () => {
  for (const methods of [[], ['pickFile'], ['authorizeSharedFile'], ['pickUserFile']]) {
    const { pick, requests } = page([], methods);
    await assert.rejects(pick(), /不支持.*已授权目录/);
    assert.equal(requests().length, 0);
  }
});

test('分步选择取消、返回多选或非法路径时不发起授权', async () => {
  const { pick, requests } = page([[], new Error('取消选择'),
    [path, '/vol2/b'], ['../x'], ['/vol1/../x'], ['//host/x'], ['/'], ['/x\n'], { code: 0, data: [path] }], split);
  assert.equal(await pick(), null);
  assert.equal(await pick(), null);
  for (let i = 0; i < 7; i++) await assert.rejects(pick(), /单个目录/);
  assert.ok(requests().every(c => c.methodName === 'pickFile'));
});

test('分步授权必须明确成功，拒绝、取消和缺少授权证明均不接受路径', async () => {
  const { pick } = page([[path], { code: 0, data: false }, [path], { code: 2, data: true },
    [path], { code: -1 }, [path], { code: 0, data: [path] }], split);
  await assert.rejects(pick(), /未能完成目录授权/);
  await assert.rejects(pick(), /未能完成目录授权/);
  assert.equal(await pick(), null);
  await assert.rejects(pick(), /未能完成目录授权/);
});

test('优先使用合并接口，失败和取消均不触发第二次授权，不回显宿主错误详情', async () => {
  const { pick, requests } = page([{ code: -1, msg: 'Cancelled', data: [] },
    { code: 1, msg: '仅管理员可进行此操作', data: [] },
    { code: 0, data: ['/vol1/a', '/vol2/b'] }, undefined,
    new Error('unexpected private details')], [...combined, ...split]);
  assert.equal(await pick(), null);
  await assert.rejects(pick(), /管理员/);
  await assert.rejects(pick(), /单个目录/);
  await assert.rejects(pick(), /飞牛应用设置/);
  await assert.rejects(pick(), error => /授权/.test(error.message) && !/private/.test(error.message));
  assert.ok(requests().every(c => c.methodName === 'pickSharedFile'));
});

test('移动宿主保留 SDK 原生选择流程，低版本显示兼容提示', async () => {
  const { pick, handlers } = page([{ code: 0, data: [path] }], [], { mobile: 'v1.0' });
  assert.equal(await pick(), path);
  assert.deepEqual(handlers.map(c => c.name), ['getAppMessage', 'pickSharedFile']);
  assert.equal('directory' in JSON.parse(handlers[1].options), false);
  await assert.rejects(page([], [], { mobile: 'v0.9' }).pick(), /不支持/);
});
