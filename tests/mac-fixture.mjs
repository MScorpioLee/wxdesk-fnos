// Standalone, disposable HTTP fixture for the TEST build of the macOS client.
// Usage: node tests/mac-fixture.mjs /path/to/a/new/private/config.json
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import {
  closeSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { createServer, request } from 'node:http';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { createGateway } from '../fpk/app/gateway/server.mjs';

process.umask(0o077);
if (!process.argv[2]) {
  console.error('Provide a new temporary JSON file path.');
  process.exit(2);
}
const output = resolve(process.argv[2]);
const temp = mkdtempSync('/tmp/wxd-mac-');
const nasSocket = join(temp, 'nas.sock');
const upstreamSocket = join(temp, 'mock.sock');
const shareRoot = join(temp, 'share');
const stateDir = join(temp, 'state');
const loopback = '127.0.0.1';
const base = '/app/wxdesk/';
const servers = [];
let outputId;

process.on('exit', () => {
  try {
    const current = lstatSync(output, { throwIfNoEntry: false });
    if (outputId && current && current.dev === outputId.dev && current.ino === outputId.ino) {
      unlinkSync(output);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
function stop(code) {
  for (const server of servers) {
    server.emit('wxdesk:lock');
    server.close();
    server.closeAllConnections();
  }
  process.exit(code);
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => stop(0));
setTimeout(() => stop(0), 180000);

async function listen(server, socketPath) {
  servers.push(server);
  if (socketPath) server.listen(socketPath);
  else server.listen(0, loopback);
  await once(server, 'listening');
  return server.address();
}

// The simulated fnOS identity is confined to a private Unix socket.
async function ownerRequest(action, data, cookie) {
  const req = request({
    socketPath: nasSocket, path: base + 'api/' + action, agent: false,
    method: data ? 'POST' : 'GET', signal: AbortSignal.timeout(10000),
    headers: {
      Host: 'fixture.test', Origin: 'https://fixture.test', 'X-Forwarded-Proto': 'https',
      'X-Trim-Userid': '1001', 'X-Trim-Isadmin': 'true', 'X-Wxdesk': '1',
      'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}),
    },
  });
  const pending = once(req, 'response');
  req.end(data && JSON.stringify(data));
  const [res] = await pending;
  let text = '';
  res.setEncoding('utf8');
  for await (const part of res) text += part;
  if (res.statusCode !== 200) throw Error('Fixture initialization failed');
  return { data: JSON.parse(text), cookie: res.headers['set-cookie']?.[0].split(';')[0] };
}

function localAdapter() {
  // WebKit rejects a __Secure- cookie on HTTP even when Secure is removed.
  // Translate just the paired cookie, keeping all other localhost cookies out.
  const paired = '__Secure-wxdesk_paired';
  const alias = 'wxdesk_test_' + randomBytes(10).toString('hex');
  let opened,claim;
  let targetPort;
  const server = createServer((req, res) => {
    const host = loopback + ':' + server.address().port;
    const origin = 'http://' + host;
    const path = req.url.split('?')[0];
    // The proxy has no password capability. Even an attempted password POST
    // here is a failed client test. No request body is ever logged.
    if (path === base + 'api/lan-unlock') return stop(1);
    if (!targetPort || req.socket.remoteAddress !== loopback || req.socket.localAddress !== loopback ||
        req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin) ||
        (req.method !== 'GET' && req.method !== 'POST') ||
        !(path === '/' || path === base.slice(0, -1) || path.startsWith(base))) {
      res.writeHead(403).end();
      return;
    }
    const headers = { host, 'x-forwarded-proto': 'https' };
    if (req.headers.origin || req.method === 'POST') headers.origin = 'https://' + host;
    for (const key of ['accept', 'content-type', 'content-length', 'x-wxdesk', 'sec-fetch-site']) {
      if (req.headers[key] !== undefined) headers[key] = req.headers[key];
    }
    const match = (req.headers.cookie || '').split(';').map(c => c.trim())
      .find(c => c.startsWith(alias + '='));
    if (match) headers.cookie = paired + match.slice(alias.length);
    // Synthetic click replies only. Real WS gesture attribution is exercised
    // against the gateway separately in open.test.mjs.
    if (match && req.method === 'POST' && path === base+'mock-open') {
      opened = req.url.endsWith('?mounted') ? 'b'.repeat(32) : 'a'.repeat(32);
      res.writeHead(204).end();
      return;
    }
    if (match && req.method === 'POST' && req.headers['x-wxdesk']==='1' && path.startsWith(base+'api/open/')) {
      let raw='';
      req.on('data', b=>{raw+=b});
      req.on('end',()=>{
        const body=JSON.parse(raw);
        const bytes=Buffer.from('wxdesk-chat-file');
        if(path.endsWith('/poll') && /^[a-f0-9]{32}$/.test(body.nonce)) {
          if(!opened)return res.writeHead(204).end();
          claim=opened;opened=null;
          return res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({
            id:claim,uri:'file:///config/xwechat_files/wxid_fixture/msg/file/2026-12/sample.txt',
            size:bytes.length,at:Date.now()
          }));
        }
        if(path.endsWith('/file') && claim==='a'.repeat(32) && body.id===claim)
          return res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':bytes.length}).end(bytes);
        res.writeHead(404).end();
      });
      return;
    }
    const proxy = request({
      host: loopback, port: targetPort, method: req.method, path: req.url, agent: false, headers,
    });
    const fail = () => {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) res.destroy();
      else res.writeHead(502).end();
    };
    proxy.on('error', fail);
    req.on('error', () => proxy.destroy());
    res.on('close', () => proxy.destroy());
    proxy.on('response', upstream => {
      upstream.on('error', fail);
      const h = { ...upstream.headers };
      for (const key of ['connection', 'keep-alive', 'transfer-encoding']) delete h[key];
      if (h['set-cookie']) {
        h['set-cookie'] = h['set-cookie'].filter(c => c.startsWith(paired + '='))
          .map(c => alias + c.slice(paired.length).replace(/;\s*Secure(?=;|$)/gi, ''));
      }
      // The real production status refuses HTTP. Reflect the test-only HTTP
      // transport to the local page without changing gateway authorization.
      if (path === base && upstream.statusCode === 200) {
        // Model a 0.2.9 gateway for the paired client. The password client
        // below gets the current, unmodified page including its own controller.
        let text = '';
        upstream.setEncoding('utf8');
        upstream.on('data', part => { text += part; });
        upstream.on('end', () => {
          const body = text.replace(/<script\b[^>]*src=["'][^"']*display\.js[^"']*["'][^>]*><\/script>/gi, '');
          h['content-length'] = Buffer.byteLength(body);
          res.writeHead(200, h).end(body);
        });
      } else if (path === base + 'api/status' && upstream.statusCode === 200) {
        let text = '';
        upstream.setEncoding('utf8');
        upstream.on('data', part => { text += part; });
        upstream.on('end', () => {
          try {
            const state = JSON.parse(text);
            if (state.forwardClient !== true || state.forwardMode !== 'auto') return fail();
            const body = JSON.stringify({ ...state, allowHttp: true });
            h['content-length'] = Buffer.byteLength(body);
            res.writeHead(200, h).end(body);
          } catch { fail(); }
        });
      } else {
        res.writeHead(upstream.statusCode, h);
        upstream.pipe(res);
      }
    });
    req.pipe(proxy);
  });
  return { server, connect(port) { targetPort = port; } };
}

// Only the test build accepts a loopback URL. Pass the real request stream
// into the gateway's LAN handler with synthetic NAS and OpenVPN peers. Never
// bind any interface other than loopback or connect to these synthetic IPs.
function lanAdapter() {
  let direct;
  const server = createServer((req, res) => {
    const port = server.address().port;
    const host = loopback + ':' + port;
    if (!direct || req.socket.remoteAddress !== loopback || req.socket.localAddress !== loopback ||
        req.headers.host !== host || (req.headers.origin && req.headers.origin !== 'http://' + host) ||
        !req.url.startsWith(base) || !['GET', 'POST', 'HEAD'].includes(req.method)) {
      res.writeHead(403).end();
      return;
    }
    const localAddress = '192.168.7.9';
    const input = Readable.from(req, {objectMode: false});
    input.url = req.url;
    input.method = req.method;
    input.socket = {localAddress, remoteAddress: '10.8.0.8'};
    input.headers = {...req.headers, host: localAddress + ':' + port};
    if (req.headers.origin) input.headers.origin = 'http://' + input.headers.host;
    input.on('error', () => res.destroy());
    direct.emit('request', input, res);
  });
  return {server, connect(handler) { direct = handler; }};
}

async function boot() {
  mkdirSync(stateDir);
  mkdirSync(join(shareRoot, '收件'), { recursive: true });
  mkdirSync(join(shareRoot, '待发送'));
  writeFileSync(join(shareRoot, '收件', '测试附件.txt'), 'wxdesk-test', { flag: 'wx' });
  const internalPassword = randomBytes(32).toString('hex');
  const fingerprint = createHash('sha256').update('/config/xwechat_files/wxid_fixture/msg/file/2026-12/聊天附件 01.txt').digest('hex');
  await listen(createServer((req, res) => {
    if(req.method!=='GET'||req.url!=='/file'||req.headers['x-wxdesk-fingerprint']!==fingerprint){
      res.writeHead(404).end();return;
    }
    const bytes=Buffer.from('wxdesk-chat-file');
    res.writeHead(200,{'Content-Length':bytes.length,'Content-Type':'application/octet-stream'}).end(bytes);
  }), join(temp,'clipboard.sock'));
  const expected = 'Basic ' + Buffer.from('wxdesk:' + internalPassword).toString('base64');
  await listen(createServer((req, res) => {
    if (req.headers.authorization !== expected || req.url.split('?')[0] !== base + 'stream/') {
      res.writeHead(403).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><meta charset="utf-8"><main id="mock-screen">本机模拟画面</main>
      <script>
        window.enable_resize = true;
        window.received = [];
        window.testPreview = (text, fields={}) => window.postMessage({
          type:'clipboardContentUpdate',text,secret:false,truncated:false,totalLength:text.length,...fields
        }, location.origin);
        window.addEventListener('message', event => {
          if (event.origin === location.origin && ['settings','setUseCssScaling'].includes(event.data?.type))
            window.received.push(event.data);
        });
      </script>`);
  }), upstreamSocket);

  const adapter = localAdapter();
  const { port } = await listen(adapter.server);
  const lan = lanAdapter();
  const { port: lanPort } = await listen(lan.server);
  const gateway = await createGateway({
    stateDir, shareRoot, internalPassword, upstreamSocket,
    forwardMode: 'auto', forwardPort: lanPort,
  });
  await listen(gateway, nasSocket);
  adapter.connect((await listen(gateway.forwardServer)).port);
  lan.connect(gateway.makeLAN());
  // Synthetic text deliberately has leading and trailing spaces. The fixture
  // config contains only test URLs and a one-time code, never this password.
  const { cookie } = await ownerRequest('setup', { password: ' 仅供测试 A1-' + lanPort + ' ' });
  if (!cookie) throw Error('Missing initial session');
  const { data: { code } } = await ownerRequest('pair', {}, cookie);
  if (!/^[A-Za-z0-9_-]{16}$/.test(code)) throw Error('Invalid fixture code');
  // Model one owner heartbeat so the 100-second idle timeout does not shorten
  // the original 120-second pairing window. It cannot extend an issued code.
  setTimeout(() => ownerRequest('status', undefined, cookie).catch(() => {}), 60000);
  const fd = openSync(output, 'wx', 0o600);
  try {
    outputId = fstatSync(fd);
    writeFileSync(fd, JSON.stringify({ url: 'http://' + loopback + ':' + port + base,
      lanUrl: 'http://' + loopback + ':' + lanPort + base, code }));
  } finally {
    closeSync(fd);
  }
}

boot().catch(() => {
  console.error('Local macOS fixture could not start. Use a new, writable temporary file path.');
  stop(1);
});
