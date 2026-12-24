import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { isAbsolute } from 'node:path/posix';

const platformSocket = '/var/run/trim_open_gateway_apiscope.socket';
const maxResponse = 1024 * 1024;
const unavailable = '无法确认飞牛文件授权，请检查系统版本、应用权限和服务状态。';
const denied = '所选文件夹未获读写授权。请在工作台设置的「可访问文件」中确认权限，再刷新目录。';
const credentials = '飞牛应用授权凭据无效。请在应用中心重新启动工作台后再试。';
const service = '工作台无法访问飞牛的授权服务。请检查工作台版本和应用权限后重新启动。';
const unsupported = '当前飞牛系统未提供所需的目录授权接口，请检查系统版本。';
class FnosError extends Error {}
// Only our fixed messages may cross the boundary into the storage setup UI.
export const fnosMessage = error => error instanceof FnosError ? error.message : undefined;
function serviceError(code) {
  if (code === 401 || code === 200004) return new FnosError(credentials);
  if (code === 403 || code === 200003) return new FnosError(service);
  if (code === 404 || code === 200005) return new FnosError(unsupported);
  return new FnosError(unavailable);
}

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
      if (typeof key !== 'string' || !/^\S+$/.test(key)) throw new FnosError(credentials);
      if (typeof socketPath !== 'string' || !isAbsolute(socketPath) || socketPath.includes('\0')) {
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
        throw serviceError(res.statusCode);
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
      if (result?.reqId !== undefined && result.reqId !== reqId) throw Error();
      if (result?.code !== 0) throw serviceError(result?.code);
      return result.data;
    } catch (error) {
      if (error instanceof FnosError) throw error;
      if (['EACCES', 'EPERM'].includes(error?.code)) throw new FnosError(service);
      // Upstream messages and transport errors may include paths or secrets.
      throw new FnosError(unavailable);
    }
  }

  async function folders() {
    const data = await call('trim.file.getSharedAccessibleFolders', {});
    if (!pathList(data?.paths)) throw new FnosError(unavailable);
    return [...new Set(data.paths)];
  }

  async function check(uid, paths) {
    if (!['number', 'string'].includes(typeof uid) || !/^\d{1,10}$/.test(String(uid)) ||
        Number(uid) >= 0xffffffff || !pathList(paths) || !paths.length) throw new FnosError(denied);
    // Snapshot the request, then re-read current grants. A listed parent or
    // sibling is insufficient. Do not normalize away a changed path.
    const pending = new Set(paths);
    const granted = new Set(await folders());
    for (const path of pending) if (!granted.has(path)) throw new FnosError(denied);
    const rows = await call('trim.file.checkUserACL', { uid: Number(uid), path: [...pending] });
    if (!Array.isArray(rows)) throw new FnosError(unavailable);
    for (const row of rows) {
      if (row?.readable !== true || row.writable !== true || !pending.delete(row.path)) {
        throw new FnosError(denied);
      }
    }
    if (pending.size) throw new FnosError(denied);
  }

  return { folders, check };
}
