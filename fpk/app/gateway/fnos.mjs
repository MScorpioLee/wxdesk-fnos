import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { isAbsolute } from 'node:path/posix';

const platformSocket = '/var/run/trim_open_gateway_apiscope.socket';
const maxResponse = 1024 * 1024;
const unavailable = '无法确认飞牛文件授权，请检查系统版本、应用权限和服务状态。';
const denied = '所选目录未获授权，或绑定用户没有读写权限。请重新检查共享授权。';

function pathList(value) {
  return Array.isArray(value) && value.every(path =>
    typeof path === 'string' && isAbsolute(path) && !path.includes('\0') &&
    !path.split('/').some(segment => segment === '.' || segment === '..'));
}

// Only the gateway supplies the socket and token source. Never forward a
// browser's authorization header, follow redirects or retry against TCP.
export function createFnos({ token, socketPath = platformSocket } = {}) {
  async function call(req, data) {
    try {
      const key = token === undefined ? process.env.TRIM_API_TOKEN :
        typeof token === 'function' ? token() : token;
      if (typeof key !== 'string' || !/^\S+$/.test(key) ||
          typeof socketPath !== 'string' || !isAbsolute(socketPath) || socketPath.includes('\0')) {
        throw Error();
      }
      const reqId = randomUUID();
      const body = JSON.stringify({ reqId, req, appName: 'wxdesk', data });
      const res = await new Promise((resolve, reject) => {
        const out = request({
          socketPath, path: '/api/v1/trimapp', method: 'POST', agent: false,
          signal: AbortSignal.timeout(2500),
          headers: {
            Host: 'localhost', Authorization: 'Bearer ' + key,
            'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
          },
        }, resolve);
        out.on('error', reject);
        out.end(body);
      });
      if (res.statusCode !== 200 || Number(res.headers['content-length']) > maxResponse) {
        res.destroy();
        throw Error();
      }
      const chunks = [];
      let total = 0;
      for await (const chunk of res) {
        total += chunk.length;
        if (total > maxResponse) throw Error();
        chunks.push(chunk);
      }
      const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
      const result = JSON.parse(text);
      if (result?.code !== 0 || (result.reqId !== undefined && result.reqId !== reqId)) throw Error();
      return result.data;
    } catch {
      // Upstream messages and transport errors may include paths or secrets.
      throw Error(unavailable);
    }
  }

  async function folders() {
    const data = await call('trim.file.getSharedAccessibleFolders', {});
    if (!pathList(data?.paths)) throw Error(unavailable);
    return [...new Set(data.paths)];
  }

  async function check(uid, paths) {
    if (!['number', 'string'].includes(typeof uid) || !/^\d{1,10}$/.test(String(uid)) ||
        Number(uid) >= 0xffffffff || !pathList(paths) || !paths.length) throw Error(denied);
    // Snapshot the request, then re-read current grants. A listed parent or
    // sibling is insufficient. Do not normalize away a changed path.
    const pending = new Set(paths);
    const granted = new Set(await folders());
    for (const path of pending) if (!granted.has(path)) throw Error(denied);
    const rows = await call('trim.file.checkUserACL', { uid: Number(uid), path: [...pending] });
    if (!Array.isArray(rows)) throw Error(unavailable);
    for (const row of rows) {
      if (row?.readable !== true || row.writable !== true || !pending.delete(row.path)) {
        throw Error(denied);
      }
    }
    if (pending.size) throw Error(denied);
  }

  return { folders, check };
}
