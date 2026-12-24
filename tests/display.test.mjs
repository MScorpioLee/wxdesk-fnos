import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';

const source = await readFile(new URL('../fpk/app/gateway/site/display.js', import.meta.url), 'utf8');
const page = new URL('https://nas.invalid:5667/app/wxdesk/');
const stream = page.href + 'stream/';
const origin = page.origin;

function events() {
  const listeners = new Map();
  return {
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(listener);
    },
    removeEventListener(type, listener) { listeners.get(type)?.delete(listener); },
    dispatchEvent(event) { for (const listener of listeners.get(event.type) || []) listener(event); },
    count(type) { return listeners.get(type)?.size || 0; },
  };
}

function desktop(href = stream) {
  const sent = [];
  const child = {
    ...events(), document: {}, location: {href},
    postMessage(data, target) {
      assert.equal(target, origin);
      sent.push(structuredClone(data));
    },
  };
  const notify = (data, sender = child, from = origin) =>
    child.dispatchEvent({type: 'message', data, source: sender, origin: from});
  return {
    child, sent, notify, iframe: {src: href, hasAttribute: () => false, contentWindow: child},
    ready: (payload = {}) => notify({type: 'serverSettings', payload}),
    role: role => notify({type: 'clientRoleUpdate', role}),
  };
}

// No browser, sockets, timer or file-backed storage. A load can replace the
// inner Document without replacing the iframe (or its WindowProxy).
function workbench({saved, loading = false, initial, blocked = false, location = page} = {}) {
  let iframe = initial?.iframe;
  const screen = events(), changes = [], writes = [], observers = [];
  const window = {...events(), localStorage: {
    getItem(key) {
      if (blocked) throw new Error('disabled');
      assert.equal(key, 'wxdesk.display.mode');
      return saved;
    },
    setItem(key, value) {
      if (blocked) throw new Error('disabled');
      writes.push([key, value]);
    },
  }};
  const document = {
    ...events(), readyState: loading ? 'loading' : 'complete', hidden: false,
    getElementById: id => id === 'screen' ? screen : null,
    querySelector: selector => selector === '#screen > iframe' ? iframe : null,
  };
  class MutationObserver {
    constructor(fn) { this.observe = element => { assert.equal(element, screen); observers.push(fn); }; }
  }
  class CustomEvent {
    constructor(type, {detail}) { Object.assign(this, {type, detail}); }
  }
  window.addEventListener('wxdesk-display-mode', e => changes.push(e.detail));
  function inject() {
    runInNewContext(source, {window, document, location, MutationObserver, CustomEvent});
    return window.wxdeskDisplay;
  }
  return {
    api: inject(), changes, writes, inject, screen, document,
    replace(next) {
      iframe = next?.iframe;
      for (const fn of observers) fn();
    },
    load() { screen.dispatchEvent({type: 'load', target: iframe}); },
    visible(value) { document.hidden = !value; document.dispatchEvent({type: 'visibilitychange'}); },
  };
}

test('sharp is applied once after the core handshake without claiming a fixed size or DPI', () => {
  const box = workbench({loading: true});
  const view = desktop();
  assert.equal(box.api.getMode(), 'sharp');
  assert.equal(box.inject(), box.api);
  box.document.dispatchEvent({type: 'DOMContentLoaded'});
  box.replace(view);
  box.load();
  assert.equal(box.screen.count('load'), 1);
  assert.equal(view.child.count('message'), 1);
  assert.deepEqual(view.sent, []);
  view.ready();
  assert.deepEqual(view.sent, [
    {type: 'setUseCssScaling', value: false},
    {type: 'settings', settings: {
      rate_control_mode: 'crf', framerate: 24, video_crf: 19, video_streaming_mode: false,
      use_paint_over_quality: true, video_paintover_crf: 14, video_lossless_still: true,
      jpeg_quality: 75, paint_over_jpeg_quality: 95,
    }},
  ]);
  for (let i = 0; i < 5; i++) {
    view.ready();
    view.role('controller');
    box.load();
    box.visible(false);
    box.visible(true);
    box.api.setMode('sharp');
  }
  assert.equal(view.sent.length, 2);
  assert.deepEqual(box.writes, []);
  assert.deepEqual(box.changes, []);
});

test('manual selection persists only the mode, with identical behavior when storage is blocked', () => {
  for (const blocked of [false, true]) {
    const view = desktop();
    const box = workbench({initial: view, saved: 'invalid', blocked});
    assert.equal(box.api.getMode(), 'sharp');
    box.api.setMode('smooth');
    assert.equal(box.api.getMode(), 'smooth');
    assert.deepEqual(view.sent, []);
    view.ready();
    assert.deepEqual(view.sent[0], {type: 'setUseCssScaling', value: true});
    assert.equal(view.sent[1].settings.framerate, 16);
    assert.equal(view.sent[1].settings.video_crf, 28);
    assert.equal(view.sent[1].settings.video_lossless_still, false);
    for (const invalid of ['smooth', {}, null, 'bad', '__proto__']) box.api.setMode(invalid);
    assert.equal(view.sent.length, 2);
    assert.deepEqual(box.changes, ['smooth']);
    assert.deepEqual(box.writes, blocked ? [] : [['wxdesk.display.mode', 'smooth']]);
    box.api.setMode('sharp');
    assert.equal(view.sent.at(-1).settings.video_crf, 19);
    assert.deepEqual(box.changes, ['smooth', 'sharp']);
  }
});

test('late injection, account switch, pause and a fresh iframe document reuse the preferred mode', () => {
  const first = desktop();
  first.child.enable_resize = true;
  const box = workbench({initial: first, saved: 'smooth'});
  assert.equal(first.sent.at(-1).settings.video_crf, 28);
  box.replace(null);
  assert.equal(first.child.count('message'), 0);
  box.api.setMode('sharp');
  first.ready();
  assert.equal(first.sent.length, 2);
  const second = desktop();
  box.replace(second);
  second.ready();
  assert.equal(second.sent.at(-1).settings.video_crf, 19);
  second.child.document = {};
  box.load();
  second.ready();
  assert.equal(second.sent.length, 4);
  assert.equal(second.child.count('message'), 1);
});

test('in-place reconnect restores only a changed scaling default, without a settings echo', () => {
  const view = desktop();
  workbench({initial: view, saved: 'smooth'});
  view.ready();
  view.notify({type: 'setUseCssScaling', value: false});
  assert.equal(view.sent.length, 2);
  view.ready();
  view.ready();
  assert.deepEqual(view.sent.slice(2), [{type: 'setUseCssScaling', value: true}]);
  view.notify({type: 'setUseCssScaling', value: true});
  view.ready();
  assert.equal(view.sent.length, 3);
});

test('viewer and hidden frames send nothing; a controller clears only a client manual size', () => {
  const view = desktop();
  const box = workbench({initial: view});
  view.child.manual_resolution = true;
  view.role('viewer');
  view.ready();
  assert.deepEqual(view.sent, []);
  box.visible(false);
  view.role('controller');
  box.api.setMode('smooth');
  assert.deepEqual(view.sent, []);
  box.visible(true);
  assert.deepEqual(view.sent[0], {type: 'resetResolutionToWindow'});
  assert.equal(view.sent.at(-1).settings.video_crf, 28);
  view.ready();
  assert.equal(view.sent.length, 3);
});

test('server-pinned resolution, locks and framerate limits take precedence', () => {
  for (const policy of [{manual_resolution: {value: true}}, {enable_resize: {value: false}}]) {
    const view = desktop();
    view.child.manual_resolution = true;
    workbench({initial: view});
    view.ready({...policy, framerate: {min: 8, max: 18}, use_css_scaling: {locked: true},
                video_lossless_still: {locked: true}, unknown: {value: 'private'}});
    assert.equal(view.sent.length, 1);
    assert.equal(view.sent[0].type, 'settings');
    assert.equal(view.sent[0].settings.framerate, 18);
    assert.equal(view.sent[0].settings.video_lossless_still, undefined);
    assert.equal(view.sent[0].settings.unknown, undefined);
  }
});

test('only the exact same-origin stream and its own settings messages are accepted', () => {
  assert.equal(workbench({location: new URL(stream)}).api, undefined);
  const box = workbench();
  for (const url of [page.href, stream + '#shared', stream + '?token=private',
                     stream + 'other', stream.replace('nas.invalid', 'other.invalid')]) {
    const other = desktop(url);
    box.replace(other);
    box.load();
    other.ready();
    assert.equal(other.child.count('message'), 0);
    assert.deepEqual(other.sent, []);
  }
  const view = desktop();
  view.iframe.hasAttribute = key => key === 'srcdoc';
  box.replace(view);
  assert.equal(view.child.count('message'), 0);
  view.iframe.hasAttribute = () => false;
  box.load();
  const notice = {type: 'serverSettings', payload: {}};
  view.notify(notice, {}, origin);
  view.notify(notice, view.child, 'https://other.invalid');
  view.notify({type: 'stats', data: {}});
  view.notify({type: 'serverSettings'});
  assert.deepEqual(view.sent, []);
  // The src attribute still looks valid after the iframe navigates elsewhere.
  view.child.location.href = page.href;
  view.ready();
  box.api.setMode('smooth');
  Object.defineProperty(view.child, 'location', {get() { throw new Error('cross-origin'); }});
  box.api.setMode('sharp');
  box.load();
  assert.deepEqual(view.sent, []);
});
