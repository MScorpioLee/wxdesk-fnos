// Execute the real page script with an in-memory DOM and scripted responses.
// No browser, server, local storage or network is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
import {setImmediate as settled} from 'node:timers/promises';

const site = new URL('../fpk/app/gateway/site/', import.meta.url);
const html = await readFile(new URL('index.html', site), 'utf8');
const code = await readFile(new URL('ui.js', site), 'utf8');
const mac = {id: '0123456789abcdef0123456789be3c11', origin: 'https://desktop.example:7443',
  createdAt: Date.UTC(2026, 1, 10, 12), paused: true};

class Element extends EventTarget {
  children = [];
  textContent = '';
  open = false;
  classList = {toggle() {}, contains() { return false; }};
  constructor(tag = '') {
    super();
    this.hidden = /\shidden\b/.test(tag);
  }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  showModal() { this.open = true; }
  close() { this.open = false; }
  setAttribute(name, value) { this[name] = value; }
  querySelector() { return new Element(); }
  reset() {}
  before() {}
  click() { if (!this.disabled) this.dispatchEvent(new Event('click')); }
}

async function page({protocol = 'https:', forwardClient = false, unlocked = true, list} = {}) {
  const elements = new Map([...html.matchAll(/<[^<>]*?\sid="([^"]+)"[^<>]*>/g)]
    .map(([tag, id]) => [id, new Element(tag)]));
  const get = id => elements.get(id);
  const document = Object.assign(new EventTarget(), {
    getElementById: get, createElement: () => new Element(), hidden: false,
  });
  const calls = [];
  const status = {setup: false, unlocked, allowHttp: true, ready: false, sessionCount: 1,
    forwardClient, forwardMode: 'auto', forwardPort: 18790, pairState: 'pending'};
  let devices = [mac];
  async function fetch(path, options) {
    const name = path.slice('/app/wxdesk/api/'.length);
    const body = options.body && JSON.parse(options.body);
    calls.push({name, body, options});
    let data;
    if (name === 'status') data = status;
    if (name === 'devices') data = list ? await list() : {devices};
    if (name === 'devices/revoke') {
      devices = devices.filter(device => device.id !== body.id);
      data = {ok: true};
    }
    if (name === 'pair') data = {ok: true, code: (body.trusted ? 'T' : 'S').repeat(16),
      expiresAt: Date.now() + 120000, addresses: ['http://192.168.1.5:18790/app/wxdesk/']};
    return {ok: !!data, status: data ? 200 : 404, json: async () => data};
  }
  runInNewContext(code, {document, window: new EventTarget(), location: {protocol},
    URL, AbortController, fetch, setTimeout() {}, clearTimeout() {}, setInterval() {}, clearInterval() {}});
  await settled();
  const click = async id => { get(id).click(); await settled(); };
  const update = async props => {
    Object.assign(status, props);
    document.dispatchEvent(new Event('visibilitychange'));
    await settled();
  };
  return {get, click, update, requests: name => calls.filter(call => call.name === name)};
}

test('ordinary by default, explicit HTTPS trust replaces the code and hides the LAN route', async () => {
  const {get, click, update, requests} = await page();
  await click('pair');
  assert.deepEqual(requests('pair')[0].body, {});
  assert.equal(get('pair-code').textContent, 'S'.repeat(16));
  assert.equal(get('pair-lan').hidden, false);
  assert.equal(get('pair-trusted').hidden, false);
  await click('pair-trusted');
  assert.deepEqual(requests('pair')[1].body, {trusted: true});
  assert.equal(get('pair-code').textContent, 'T'.repeat(16));
  assert.equal(get('pair-kind').textContent, 'Mac 长期授权码');
  assert.equal(get('pair-lan').hidden, true);
  assert.equal(get('pair-url').textContent, '');
  assert.equal(get('pair-proxy').hidden, false);
  await update({pairState: 'used'});
  assert.equal(get('pair-code').textContent, '');
  assert.equal(requests('devices').length, 2);
  await update({pairState: 'pending'});
  await click('new-code');
  assert.deepEqual(requests('pair').at(-1).body, {});
  await click('pair-trusted');
  await click('close-pair');
  await click('pair');
  assert.deepEqual(requests('pair').at(-1).body, {});
  assert.equal(get('pair-kind').textContent, '一次性配对码');
});

test('owner can inspect and revoke a paused Mac over verified LAN, but needs HTTPS to enroll', async () => {
  const {get, click, requests} = await page({protocol: 'http:'});
  await click('pair');
  assert.equal(get('trust-https').hidden, false);
  assert.equal(get('pair-trusted').hidden, true);
  await click('pair-trusted');
  assert.equal(requests('pair').length, 1);
  const [details, revoke] = get('device-list').children[0].children;
  const description = details.children.map(child => child.textContent).join(' ');
  assert.match(description, /desktop\.example:7443/);
  assert.match(description, /尾号 be3c11 · 自动连接已暂停/);
  assert.match(description, /添加于 2026/);
  assert.ok(!description.includes(mac.id));
  revoke.click();
  assert.ok(get('revoke-dialog').open);
  assert.match(get('revoke-device').textContent, /be3c11/);
  await click('cancel-revoke');
  await click('confirm-revoke');
  assert.equal(requests('devices/revoke').length, 0);
  revoke.click();
  await click('confirm-revoke');
  const [request] = requests('devices/revoke');
  assert.equal(request.options.method, 'POST');
  assert.equal(request.options.headers['X-Wxdesk'], '1');
  assert.deepEqual(request.body, {id: mac.id});
  assert.equal(requests('devices').length, 2);
  assert.equal(get('device-list').children.length, 0);
  assert.match(get('device-message').textContent, /已撤销/);
});

test('no management actions from a forwarded or locked workspace, including scripted clicks', async () => {
  for (const settings of [{forwardClient: true}, {unlocked: false}]) {
    const {get, click, requests} = await page(settings);
    assert.equal(get('pair').hidden, true);
    for (const id of ['pair', 'pair-trusted', 'new-code', 'refresh-devices', 'confirm-revoke']) await click(id);
    assert.equal(get('pair-dialog').open, false);
    assert.equal(get('trusted-devices').hidden, true);
    for (const name of ['devices', 'pair', 'devices/revoke']) assert.equal(requests(name).length, 0);
  }
});

test('lock dismisses both dialogs and clears the code, device list and pending confirmation', async () => {
  const {get, click, update, requests} = await page();
  await click('pair');
  get('device-list').children[0].children[1].click();
  await update({unlocked: false});
  assert.equal(get('revoke-dialog').open, false);
  assert.equal(get('pair-dialog').open, false);
  assert.equal(get('device-list').children.length, 0);
  assert.equal(get('revoke-device').textContent, '');
  assert.equal(get('pair-code').textContent, '');
  await click('confirm-revoke');
  assert.equal(requests('devices/revoke').length, 0);
});

test('a late list response cannot reveal devices after the dialog closes', async () => {
  let finish;
  const {get, click, requests} = await page({list: () => new Promise(resolve => { finish = resolve; })});
  await click('pair');
  await click('close-pair');
  assert.ok(requests('devices')[0].options.signal.aborted);
  finish({devices: [mac]});
  await settled();
  assert.equal(get('device-list').children.length, 0);
  assert.equal(get('device-message').textContent, '');
});

test('an invalid list never displays secrets and does not block ordinary pairing or retry', async () => {
  let bad = true;
  const {get, click} = await page({list: () => ({
    devices: bad ? [{...mac, origin: 'https://user:secret@desktop.example'}] : [mac],
  })});
  await click('pair');
  assert.equal(get('pair-code').textContent, 'S'.repeat(16));
  assert.equal(get('device-list').children.length, 0);
  assert.match(get('device-message').textContent, /列表暂不可用/);
  assert.doesNotMatch(get('device-message').textContent, /secret/);
  bad = false;
  await click('refresh-devices');
  assert.equal(get('device-list').children.length, 1);
  assert.equal(get('device-message').textContent, '');
});
