import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL('../../fpk/app/gateway/site/picker.js', import.meta.url), 'utf8');

// Simulate only the parent frame's messages. The bundled SDK, including its
// request/response dispatcher, runs unchanged. No network or browser needed.
function page(results, supported = true) {
  const listeners = new Set(), calls = [];
  const origin = 'https://nas.invalid';
  function respond(data) {
    queueMicrotask(() => {
      for (const handler of [...listeners]) handler({ source: parent, data, origin });
    });
  }
  const parent = {
    postMessage(request) {
      calls.push(request);
      if (request.penpal === 'syn') {
        respond({ penpal: 'synAck', id: 'test', appName: 'wxdesk', config: {},
          methodNames: supported ? ['pickSharedFile'] : [] });
      }
      if (request.penpal === 'call') {
        respond({ penpal: 'reply', id: request.id, resolution: 'fulfilled', returnValue: results.shift() });
      }
    }
  };
  const window = {
    parent, setTimeout,
    addEventListener(event, fn) { if (event === 'message') listeners.add(fn); },
    removeEventListener(event, fn) { if (event === 'message') listeners.delete(fn); }
  };
  runInNewContext(source, { window, parent, navigator: { userAgent: 'test' },
    setTimeout, clearTimeout, URL, URLSearchParams }, { codeGeneration: { strings: false, wasm: false } });
  return { ...window.WxFolderPicker, calls, listeners };
}

test('延迟启动 SDK，单选并复用同一宿主连接', async () => {
  const path = '/vol3/1000/微信 资料';
  const { pick, calls, listeners } = page([{ code: 0, data: [path] }, { code: 0, data: [] }]);
  assert.equal(calls.length, 0);
  assert.equal(listeners.size, 0);
  const pending = pick('请选择文件夹');
  await assert.rejects(pick(), /已经打开/);
  assert.equal(await pending, path);
  assert.equal(await pick(), null);
  assert.equal(calls.filter(c => c.penpal === 'syn').length, 1);
  const methods = calls.filter(c => c.penpal === 'call');
  assert.deepEqual(methods.map(c => c.methodName), ['pickSharedFile', 'pickSharedFile']);
  assert.deepEqual(JSON.parse(JSON.stringify(methods[0].args)), [{
    title: '请选择文件夹', okText: '确认授权', multiple: false, creatable: true
  }]);
});

test('区分取消、拒绝、多选与宿主不可用', async () => {
  const { pick } = page([{ code: -1, msg: 'Cancelled', data: [] },
    { code: 1, msg: '仅管理员可进行此操作', data: [] },
    { code: 0, data: ['/vol1/a', '/vol2/b'] }, undefined]);
  assert.equal(await pick(), null);
  await assert.rejects(pick(), /管理员/);
  await assert.rejects(pick(), /单个目录/);
  await assert.rejects(pick(), /飞牛应用设置/);
  await assert.rejects(page([], false).pick(), /飞牛应用设置/);
});
