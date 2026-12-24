// Only pick() opens a dialog. The backend still rechecks the app grant and ACL.
const disconnected = '未能连接飞牛目录选择器。请从飞牛桌面重新打开工作台，或从已授权目录选择。';
const unsupported = '当前飞牛窗口不支持选择并授权目录。请在飞牛应用设置中授权后，从已授权目录选择。';
const failed = '飞牛未能完成目录授权。请检查飞牛应用设置中的读写权限，或从已授权目录选择。';
const invalid = '飞牛未返回有效的单个目录，请重新选择。';
let sdk;
let connection;
let picking = false;

async function connect() {
  // Bundled in this script. Keep standalone clients dormant unless they use pick().
  const { TrimApp } = await import('@trimjs/web-app');
  const retry = Boolean(sdk);
  sdk ??= new TrimApp({ appName: 'wxdesk', debug: false });
  let timeout;
  try {
    await Promise.race([
      retry ? sdk.reconnectHost() : sdk.ready(),
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error(disconnected)), 10000); })
    ]);
    if (sdk.isStandaloneWeb) throw new Error(disconnected);
    return sdk;
  } finally {
    clearTimeout(timeout);
  }
}

function bridge() {
  // Share the initial handshake with early clicks. A failed probe is retried
  // only on another user gesture, never by replaying an authorization request.
  connection ??= connect().catch(() => {
    connection = undefined;
    throw new Error(disconnected);
  });
  return connection;
}

function cancelled(value) {
  const message = typeof value === 'string' ? value : value?.msg ?? value?.message;
  return value?.code === -1 || value?.status === 'cancel' || value?.name === 'AbortError' ||
    typeof message === 'string' && /^(?:cancell?ed|cancel|(?:用户)?(?:已)?取消(?:选择|授权|操作)?)$/i.test(message.trim());
}

function singleFolder(folders) {
  if (Array.isArray(folders) && !folders.length) return null;
  const path = Array.isArray(folders) && folders.length === 1 && folders[0];
  if (typeof path !== 'string' || !path.startsWith('/') || path === '/' ||
      /[\u0000-\u001f\u007f]|\/\/|\/(?:\.|\.\.)(?:\/|$)/.test(path)) {
    throw new Error(invalid);
  }
  return path;
}

function failure(value) {
  const message = String(value?.msg ?? value?.message ?? '');
  if (/管理员/.test(message)) return new Error('请使用已绑定的飞牛管理员账号授权目录。');
  if (/requires appApi|not supported|不支持/i.test(message)) return new Error(unsupported);
  return new Error(failed);
}

async function request(action) {
  let response;
  try {
    response = await action();
  } catch (error) {
    if (cancelled(error)) return null;
    throw failure(error);
  }
  if (response === null || cancelled(response)) return null;
  if (response === undefined) throw new Error(unsupported);
  return response;
}

async function pick(title) {
  if (picking) throw new Error('目录选择器已经打开，请先完成当前操作。');
  picking = true;
  try {
    const app = await bridge();
    const options = {
      title: typeof title === 'string' && title.trim() ? title : '选择授权目录',
      okText: '确认授权', creatable: true, multiple: false
    };
    // In @trimjs/web-app 0.7.0 every instance exposes pickSharedFile, even
    // when the iframe host didn't advertise it. getHostCapabilities() only
    // describes the runtime and session support. Inspect this pinned SDK's
    // negotiated methods for feature detection; invoke only its public APIs.
    const methods = app.isWeb && app.osConnector?.methods;
    if (methods && typeof methods.pickSharedFile !== 'function') {
      if (typeof methods.pickFile !== 'function' || typeof methods.authorizeSharedFile !== 'function') {
        throw new Error(unsupported);
      }
      const folders = await request(() => app.pickFile({ ...options, directory: true }));
      if (folders === null) return null;
      const path = singleFolder(folders);
      if (path === null) return null;
      const grant = await request(() => app.authorizeSharedFile(path));
      if (grant === null) return null;
      if (grant?.code !== 0 || grant.data !== true) throw failure(grant);
      return path;
    }
    // The combined picker owns the directory flag. Never fall through to a
    // second dialog if the user cancels or the host rejects this request.
    const result = await request(() => app.pickSharedFile(options));
    if (result === null) return null;
    if (result?.code !== 0) throw failure(result);
    return singleFolder(result.data);
  } finally {
    picking = false;
  }
}

window.WxFolderPicker = Object.freeze({ pick });
// Attach while the host initializes, before a user reaches the storage page.
if (window.parent !== window || /FNAppVer\/\d/.test(navigator.userAgent)) {
  bridge().catch(() => {});
}
