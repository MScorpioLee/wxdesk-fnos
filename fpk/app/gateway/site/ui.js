'use strict';

const base = '/app/wxdesk/';
const byId = id => document.getElementById(id);
const gate = byId('gate');
const workspace = byId('workspace');
const form = byId('auth');
const password = byId('password');
const confirmation = byId('confirmation');
const submit = byId('submit');
const switchLogin = byId('switch-login');
let lanPassword = false;
let passwordSelected = false;
const help = byId('help');
const pairButton = byId('pair');
const pairDialog = byId('pair-dialog');
const pairInput = byId('pair-input');
const pairInterfaces = byId('pair-interfaces');
const pairURL = byId('pair-url');
const trustButton = byId('pair-trusted');
const deviceList = byId('device-list');
const refreshDevices = byId('refresh-devices');
const revokeDialog = byId('revoke-dialog');
const sessionCount = byId('session-count');
const lockAll = byId('lock-all');
const lockDialog = byId('lock-all-dialog');
const codePattern = /^[A-Za-z0-9_-]{16}$/;
const retry = byId('retry');
const fullscreen = byId('fullscreen');
const plain = location.protocol === 'http:';
let mode = 'checking';
let posting = false;
let lockAction = 'lock';
let allowHttp = false;
let pollTimer;
let requestId = 0;
let stream;
let paused = false;
let backgroundTimer;
const pauseScreen = byId('pause-screen');
const displayMode = byId('display-mode');
displayMode.addEventListener('change', () => window.wxdeskDisplay?.setMode(displayMode.value));
window.addEventListener('wxdesk-display-mode', () => {
  displayMode.value = window.wxdeskDisplay.getMode();
});
const screenRest = byId('screen-rest');
const restMemory = byId('rest-memory');
let controllerTab;
let forwardClient = false;
let forwardMode = 'off';
let forwardPort = 0;
let pairRequest;
let trustedPair = false;
let deviceRequest;
let revokeTarget;
let pairDeadline = 0;
let watchUntil = 0;
let pairTimer;
const folderSetup = window.createWxStorage?.({api, refresh, lock: () => write('lock')});
const environmentPanel = window.createWxEnvironment?.({api, refresh});

async function api(name, data, controller = new AbortController()) {
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const options = {cache: 'no-store', credentials: 'same-origin', redirect: 'error', signal: controller.signal};
    if (data) {
      options.method = 'POST';
      options.headers = {'Content-Type': 'application/json', 'X-Wxdesk': '1'};
      options.body = JSON.stringify(data);
    }
    const response = await fetch(base + 'api/' + name, options);
    const result = await response.json().catch(() => null);
    if (!response.ok || !result || (data && result.ok !== true)) {
      const error = new Error(result?.error || '请重新登录飞牛，再打开工作台。');
      error.status = response.status;
      throw error;
    }
    return result;
  } catch (error) {
    if (error.status) throw error;
    throw new Error('暂时无法连接飞牛，请检查网络后重试。');
  } finally {
    clearTimeout(timer);
  }
}

function changeIcon(button, icon, label) {
  button.querySelector('use').setAttribute('href', '#' + icon);
  button.title = label;
  button.setAttribute('aria-label', label);
}

function resetForm() {
  form.reset();
  password.type = 'password';
  changeIcon(byId('reveal'), 'show', '显示密码');
  byId('error').textContent = '';
}

function removeStream(environment) {
  window.wxdeskDrop?.reset();
  clearTimeout(backgroundTimer);
  displayMode.hidden = pauseScreen.hidden = screenRest.hidden = true;
  restMemory.textContent = '';
  stream?.remove();
  stream = undefined;
  byId('waiting').hidden = !!environmentPanel?.show(environment, forwardClient);
  byId('waiting-text').textContent = '正在等待微信桌面启动…';
}

function suspendProfilePolling() {
  // 切换会更新会话凭据，旧凭据发出的状态请求不能覆盖新账号。
  clearTimeout(pollTimer);
  ++requestId;
}

const profilePanel = window.createWxProfiles?.({api, refresh, fileSize, suspendProfilePolling, reload() {
  suspendProfilePolling();
  showGate('checking', '正在切换微信', '正在打开所选账号…');
  location.reload();
}});

function showSessions(count, status) {
  const valid = Number.isSafeInteger(count) && count > 0;
  const toolbar = byId(mode === 'storage' ? 'storage-tools' : 'workspace-tools');
  if (valid && lockAll.parentElement !== toolbar) {
    toolbar.before(sessionCount);
    toolbar.append(lockAll);
  }
  lockAll.hidden = !valid || forwardClient;
  if (lockAll.hidden && lockDialog.open) lockDialog.close();
  sessionCount.hidden = !valid;
  byId('session-number').textContent = valid ? String(count) : '';
  sessionCount.title = valid ? '已解锁 ' + count + ' 个会话，按会话统计，同一设备可有多个会话。' : '';
  sessionCount.setAttribute('aria-label', valid ? '已解锁 ' + count + ' 个会话' : '');
  if (status) profilePanel?.show(status, valid ? sessionCount : toolbar);
  else profilePanel?.clear();
}

function showGate(nextMode, title, description) {
  paused = false;
  if (mode === 'storage') folderSetup?.clear();
  closePair();
  showSessions();
  watchUntil = 0;
  pairButton.hidden = true;
  closeDrawer();
  removeStream();
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  if (nextMode !== mode) resetForm();
  mode = nextMode;
  workspace.hidden = true;
  gate.hidden = false;
  const usePassword = (!forwardClient && (mode === 'setup' || mode === 'unlock')) ||
    (lanPassword && mode === 'lan-unlock');
  const useCode = forwardClient && mode === 'redeem';
  switchLogin.hidden = !lanPassword || !(useCode || mode === 'lan-unlock');
  switchLogin.textContent = useCode ? '改用工作台密码' : '改用一次性配对码';
  form.hidden = !usePassword && !useCode;
  byId('password-fields').disabled = byId('password-fields').hidden = !usePassword;
  pairInput.disabled = byId('code-field').hidden = !useCode;
  byId('heading').textContent = title;
  byId('description').textContent = description;
  byId('plain').hidden = !plain || !allowHttp || form.hidden;
  retry.hidden = mode !== 'retry' && mode !== 'retry-lock';
  retry.textContent = mode !== 'retry-lock' ? '重新连接' : lockAction === 'lock-all' ? '重试全部锁定' : '重试锁定本端';
}

function showAuth(setup) {
  const next = forwardClient ? (lanPassword && passwordSelected ? 'lan-unlock' : 'redeem') : setup ? 'setup' : 'unlock';
  switchLogin.hidden = !lanPassword;
  if (mode === next) return;
  if (next === 'redeem') {
    showGate(next, '连接微信工作台', lanPassword
      ? '输入「连接设备」生成的配对码。通过可信内网或 OpenVPN 访问微信 1 时，也可以改用工作台密码。'
      : '请先在飞牛桌面解锁工作台并设置存储位置，点击「连接设备」，然后在这里输入配对码。');
    submit.textContent = '连接工作台';
    return;
  }
  if (next === 'lan-unlock') {
    showGate(next, '通过内网连接微信 1', '请输入工作台密码，仅在可信局域网或已连接 OpenVPN 时使用。连接其他微信请使用配对码。');
  } else if (setup) {
    showGate(next, '设置工作台密码', '将工作台绑定到当前飞牛管理员账号。请使用与飞牛登录密码不同的独立密码。');
  } else {
    showGate(next, '解锁微信工作台', '本端将在 30 分钟后自动锁定。锁定后，微信仍在 NAS 上运行。');
  }
  byId('rule').hidden = byId('repeat').hidden = !setup;
  confirmation.required = setup;
  confirmation.disabled = !setup;
  submit.textContent = setup ? '设置密码并绑定' : '解锁';
}

function showStorage(status) {
  if (!folderSetup) throw new Error('存储设置未能加载，请重新打开工作台。');
  if (mode !== 'storage') {
    showGate('storage', '', '');
    gate.hidden = true;
  }
  folderSetup.show({...status, forwardClient});
}

function showWorkspace(ready, environment, profile) {
  if (mode === 'storage') folderSetup?.clear();
  if (mode !== 'open') resetForm();
  mode = 'open';
  gate.hidden = true;
  workspace.hidden = false;
  pairButton.hidden = forwardClient || forwardMode === 'off';
  if (!ready) {
    removeStream(environment);
    return;
  }
  if (stream) return;
  environmentPanel?.clear();
  if (paused || document.hidden) {
    byId('waiting').hidden = true;
    screenRest.hidden = !paused;
    const bytes = profile?.memoryBytes;
    restMemory.hidden = !Number.isSafeInteger(bytes) || bytes < 0;
    restMemory.textContent = restMemory.hidden ? '' :
      (profile.streaming ? '其他画面仍连接' : '后台运行') + ' · 容器内存 ' + fileSize(bytes);
    return;
  }
  screenRest.hidden = true;
  // Selkies treats equal or missing tab IDs as a reconnect. A duplicated
  // browser tab may start with a copy of the original tab's sessionStorage.
  // Give this page its own ID and retain it for any reconnects on this page.
  try {
    controllerTab ??= Array.from(crypto.getRandomValues(new Uint8Array(16)),
      b => b.toString(16).padStart(2, '0')).join('');
    sessionStorage.setItem('selkies_tab_id', controllerTab);
    if (sessionStorage.getItem('selkies_tab_id') !== controllerTab) throw new Error();
  } catch {
    byId('waiting').hidden = false;
    byId('waiting-text').textContent = '请允许浏览器使用会话存储，再重新连接画面。其他设备可继续使用。';
    return;
  }
  stream = document.createElement('iframe');
  stream.title = '飞牛上的微信';
  stream.allow = 'clipboard-read; clipboard-write; autoplay; fullscreen';
  stream.referrerPolicy = 'same-origin';
  stream.src = base + 'stream/';
  byId('screen').append(stream);
  if (window.wxdeskDisplay) {
    displayMode.value = window.wxdeskDisplay.getMode();
    displayMode.hidden = false;
  }
  pauseScreen.hidden = false;
  byId('waiting').hidden = true;
}

// 以服务端会话为准。较早发出的状态请求不能覆盖随后的锁定或解锁操作。
async function verifyPrivateRoute(status) {
  const port = status.forwardPort;
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || !/^\d+(?:\.\d+){3}$/.test(location.hostname)) return status;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6500);
  try {
    const url = 'http://' + location.hostname + ':' + port + base + 'api/lan-probe';
    const check = await fetch(url, {method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store',
      headers: {'Content-Type':'text/plain'}, mode:'cors', referrerPolicy:'same-origin', signal:controller.signal,
      body: JSON.stringify({challenge: status.lanCheck})});
    if (check.ok) return await api('status');
  } catch {} finally { clearTimeout(timer); }
  return status;
}

async function refresh() {
  if (posting || mode === 'retry-lock') return;
  clearTimeout(pollTimer);
  const id = ++requestId;
  let delay = 30000;
  try {
    let status = await api('status');
    if (id !== requestId) return;
    if (plain && !status.forwardClient && status.lanCheck) {
      status = await verifyPrivateRoute(status);
      if (id !== requestId) return;
      if (!status.allowHttp) {
        showGate('retry', '无法验证内网连接', '请确认局域网或 OpenVPN 能直连 NAS 的 ' + status.forwardPort + ' 端口，或使用 HTTPS 登录飞牛后再打开。');
        return;
      }
    }
    allowHttp = status.allowHttp === true;
    if (plain && !allowHttp) {
      showGate('retry', '需要安全连接', '请通过 HTTPS 重新登录飞牛，再打开微信工作台。');
      return;
    }
    if (typeof status.setup !== 'boolean' || typeof status.unlocked !== 'boolean') {
      throw new Error('未能确认工作台状态，请重新登录飞牛。');
    }
    const client = status.forwardClient === true;
    const forwarding = ['auto', 'lan', 'proxy'].includes(status.forwardMode) ? status.forwardMode : 'off';
    if (client !== forwardClient || forwarding !== forwardMode || forwardPort !== status.forwardPort) closePair();
    forwardClient = client;
    lanPassword = client && plain && allowHttp && status.lanPassword === true;
    if (!lanPassword) passwordSelected = false;
    forwardMode = forwarding;
    forwardPort = status.forwardPort;
    const needsStorage = status.storageRequired === true ||
      (typeof status.storageError === 'string' && status.storageError.trim() !== '');
    if (forwardClient && !status.unlocked && needsStorage) {
      showGate('retry', '请在飞牛上检查存储位置', '请让已绑定的管理员在飞牛桌面完成存储设置，再重新连接。');
    } else if ((!forwardClient && status.setup) || !status.unlocked) {
      showAuth(status.setup);
    } else {
      if (needsStorage) showStorage(status);
      else showWorkspace(status.ready === true, status.environment,
        status.profiles?.find(p => p.id === status.profileId));
      showSessions(status.sessionCount, status);
      if (mode === 'open') {
        if (!forwardClient) updatePairState(status.pairState);
        if (!status.ready || watchUntil > Date.now()) delay = 2500;
        else if (paused && !document.hidden) delay = 12000;
        else if (status.sessionCount > 1) delay = 5000;
      }
    }
  } catch (error) {
    if (id !== requestId) return;
    allowHttp = false;
    showGate('retry', error.status === 403 ? '无法访问工作台' : '连接已中断', error.message);
    return;
  }
  pollTimer = setTimeout(refresh, delay);
}

function validate() {
  if (mode === 'redeem') {
    return codePattern.test(pairInput.value.trim()) ? '' : '请输入 16 位配对码，只能包含英文字母、数字、横线或下划线。';
  }
  const value = password.value;
  const size = Array.from(value).length;
  if (size < 6 || size > 128) return '密码长度应为 6 到 128 个字符。';
  if (mode === 'setup') {
    const kinds = [/[A-Za-z]/, /[0-9]/, /[^A-Za-z0-9]/];
    if (kinds.filter(re => re.test(value)).length < 2) {
      return '请至少使用两类字符，可混合英文字母和数字。';
    }
    if (value !== confirmation.value) return '两次输入的密码不一致，请重新确认。';
  }
  return '';
}

async function write(action) {
  const locking = action === 'lock' || action === 'lock-all';
  if (posting || (plain && !allowHttp && !locking)) return;
  if (action !== 'lock' && forwardClient !== (action === 'redeem' || action === 'lan-unlock')) return;
  if (action === 'lan-unlock' && !lanPassword) return;
  clearTimeout(pollTimer);
  ++requestId;
  posting = true;
  submit.disabled = true;
  byId('error').textContent = '';
  if (locking) {
    lockAction = action;
    showGate('checking', '正在锁定', action === 'lock-all' ? '正在关闭全部会话…' : '正在关闭本端连接…');
  }
  try {
    const payload = locking ? {} :
      action === 'redeem' ? {code: pairInput.value.trim()} : {password: password.value};
    const request = api(action, payload);
    resetForm();
    await request;
  } catch (error) {
    if (action === 'lock' && error.status === 401) {
      showAuth(false);
      pollTimer = setTimeout(refresh, 30000);
    } else if (action === 'lock-all' && (error.status === 401 || error.status === 403)) {
      showGate('retry', '未能锁定全部会话', '请重新登录飞牛，解锁工作台后再次点击「全部锁定」。');
    } else if (locking) {
      showGate('retry-lock', action === 'lock-all' ? '尚未确认全部锁定' : '尚未确认本端锁定', error.message);
    } else if (error.status === 403 && action !== 'redeem') {
      showGate('retry', '无法访问工作台', error.message);
    } else {
      byId('error').textContent = error.message;
      (action === 'redeem' ? pairInput : password).focus();
      pollTimer = setTimeout(refresh, 30000);
    }
    return;
  } finally {
    posting = false;
    submit.disabled = false;
  }
  await refresh();
}

switchLogin.addEventListener('click', () => {
  if (posting || !lanPassword || !forwardClient || !['redeem','lan-unlock'].includes(mode)) return;
  passwordSelected = mode === 'redeem';
  showAuth(false);
  (passwordSelected ? password : pairInput).focus();
});
form.addEventListener('submit', event => {
  event.preventDefault();
  if (form.hidden || gate.hidden || posting || !['setup', 'unlock', 'redeem', 'lan-unlock'].includes(mode)) return;
  const message = validate();
  if (message) {
    byId('error').textContent = message;
    return;
  }
  write(mode);
});
byId('reveal').addEventListener('click', () => {
  const show = password.type === 'password';
  password.type = show ? 'text' : 'password';
  changeIcon(byId('reveal'), show ? 'hide' : 'show', show ? '隐藏密码' : '显示密码');
  password.focus();
});
retry.addEventListener('click', () => mode === 'retry-lock' ? write(lockAction) : refresh());

const fileInput = byId('file-input');
const fileList = byId('file-list');
const moreFiles = byId('more-files');
const progress = byId('progress');
const modified = new Intl.DateTimeFormat('zh-CN', {
  year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hour12:false
});
const boxes = ['inbox', 'outbox'];
let currentBox = 'inbox';
let files = [];
let listRequest;
let upload;

function message(id, text, failed = false) {
  const output = byId(id);
  output.textContent = text;
  output.classList.toggle('failed', failed);
}

function managingDevices() {
  return mode === 'open' && !forwardClient && forwardMode !== 'off' && pairDialog.open;
}

function cancelRevoke() {
  revokeTarget = undefined;
  byId('revoke-device').textContent = '';
  if (revokeDialog.open) revokeDialog.close();
}

function deviceRow({id, origin, createdAt, paused}) {
  const address = new URL(origin);
  if (address.protocol !== 'https:' || address.origin !== origin || typeof id !== 'string' ||
      !id || !Number.isSafeInteger(createdAt)) throw new Error();
  const label = 'Mac · ID 尾号 ' + id.slice(-6);
  const row = document.createElement('li');
  const details = document.createElement('div');
  const host = document.createElement('bdi');
  host.textContent = address.host;
  const identity = document.createElement('small');
  identity.textContent = label + (paused ? ' · 自动连接已暂停' : '');
  const added = document.createElement('small');
  added.textContent = '添加于 ' + modified.format(createdAt);
  details.append(host, identity, added);
  const revoke = document.createElement('button');
  revoke.type = 'button';
  revoke.textContent = '撤销';
  revoke.setAttribute('aria-label', '撤销 ' + label + ' 的授权');
  revoke.addEventListener('click', () => {
    if (!managingDevices() || deviceRequest || revokeDialog.open) return;
    revokeTarget = id;
    byId('revoke-device').textContent = address.host + ' · ' + label;
    revokeDialog.showModal();
  });
  row.append(details, revoke);
  return row;
}

async function loadDevices(revokeId) {
  if (!managingDevices() || revokeDialog.open) return;
  // A completed Mac pairing can supersede the initial list request.
  // Never interrupt a revocation to refresh that list.
  if (deviceRequest?.revoking) return;
  deviceRequest?.controller.abort();
  const controller = new AbortController();
  deviceRequest = {controller, revoking: Boolean(revokeId)};
  const current = () => deviceRequest?.controller === controller && managingDevices();
  refreshDevices.disabled = true;
  deviceList.replaceChildren();
  message('device-message', revokeId ? '正在撤销授权…' : '正在读取设备…');
  let revoked = false;
  try {
    if (revokeId) {
      await api('devices/revoke', {id: revokeId}, controller);
      if (!current()) return;
      revoked = true;
    }
    const result = await api('devices', undefined, controller);
    if (!current()) return;
    deviceList.replaceChildren(...result.devices.map(deviceRow));
    message('device-message', (revoked ? '已撤销授权。' : '') +
      (result.devices.length ? '' : '此微信尚未信任任何 Mac。'));
  } catch (error) {
    if (!current()) return;
    const issue = revokeId && !revoked ? '未能确认撤销结果。' :
      (revoked ? '已撤销授权。' : '') + '设备列表暂不可用。';
    message('device-message', issue + '请刷新列表重试。', true);
    if (error.status === 401 || error.status === 403) refresh();
  } finally {
    if (deviceRequest?.controller === controller) {
      deviceRequest = undefined;
      refreshDevices.disabled = false;
    }
  }
}

refreshDevices.addEventListener('click', () => loadDevices());
byId('cancel-revoke').addEventListener('click', cancelRevoke);
revokeDialog.addEventListener('cancel', event => {
  event.preventDefault();
  cancelRevoke();
});
byId('confirm-revoke').addEventListener('click', () => {
  if (!revokeDialog.open || !revokeTarget || !managingDevices()) return;
  const id = revokeTarget;
  cancelRevoke();
  loadDevices(id);
});

function clearPairCode() {
  clearInterval(pairTimer);
  pairDeadline = 0;
  byId('pair-block').hidden = true;
  byId('pair-code').textContent = '';
  byId('pair-time').textContent = '';
  byId('pair-guide').hidden = byId('pair-lan').hidden = byId('pair-proxy').hidden = true;
  byId('pair-address').textContent = byId('pair-upstream').textContent = '';
  pairURL.textContent = '';
  pairURL.hidden = pairInterfaces.hidden = true;
  pairInterfaces.replaceChildren();
}

function showPairRoutes(result) {
  const auto = forwardMode === 'auto';
  byId('pair-guide').hidden = false;
  byId('pair-kind').textContent = trustedPair ? 'Mac 长期授权码' : '一次性配对码';
  byId('pair-instructions').textContent = trustedPair
    ? '仅在你信任的 Mac 客户端通过 HTTPS 输入授权码。'
    : '在新设备上打开下方地址，输入配对码。';
  byId('pair-once').textContent = auto && !trustedPair ? '任一方式使用后立即失效。' : '使用后立即失效。';
  if (auto || forwardMode === 'proxy') {
    byId('pair-proxy').hidden = false;
    byId('pair-upstream').textContent = 'http://127.0.0.1:' + forwardPort + base;
  }
  if (trustedPair || (!auto && forwardMode !== 'lan')) return;
  byId('pair-lan').hidden = false;
  const list = Array.isArray(result.addresses) ? result.addresses : [result.address];
  const addresses = [...new Set(list.filter(value => typeof value === 'string' && value.trim()))];
  const hint = byId('pair-address');
  if (!addresses.length && (auto || Array.isArray(result.addresses))) {
    hint.textContent = '未找到可用的局域网地址。请检查 NAS 网卡和网络连接，再重新生成配对码。';
    return;
  }
  // 旧版局域网模式可能只提供端口，由用户替换地址中的 IP。
  pairURL.textContent = addresses[0] || 'http://飞牛局域网IP:' + forwardPort + base;
  pairURL.hidden = false;
  if (addresses.length > 1) {
    for (const url of addresses) {
      const host = url.split('/')[2] || url;
      pairInterfaces.add(new Option(host, url));
    }
    pairInterfaces.value = addresses[0];
    pairInterfaces.hidden = false;
  }
  const guide = addresses.length > 1 ? '请选择新设备能访问的网卡地址。'
    : addresses.length ? '请连接同一局域网。' : '请将地址中的 IP 替换为飞牛的局域网 IP。';
  hint.textContent = guide + 'HTTP 未加密，仅在可信网络中使用。';
}

function closePair() {
  cancelRevoke();
  deviceRequest?.controller.abort();
  deviceRequest = undefined;
  deviceList.replaceChildren();
  message('device-message', '');
  byId('trusted-devices').hidden = true;
  trustedPair = false;
  pairRequest?.abort();
  pairRequest = undefined;
  clearPairCode();
  message('pair-message', '');
  if (pairDialog.open) pairDialog.close();
}

function updatePairState(state) {
  if (pairRequest || !['used', 'expired', 'none'].includes(state)) return;
  watchUntil = 0;
  if (!pairDialog.open || !pairDeadline) return;
  clearPairCode();
  const used = state === 'used';
  message('pair-message', used ? (trustedPair ? '已信任这台 Mac。' : '新设备已连接，本端可继续使用。')
    : state === 'expired' ? '配对码已过期。' : '配对码已失效。');
  if (trustedPair && used) loadDevices();
  trustButton.hidden = plain || forwardMode === 'lan';
  byId('new-code').textContent = '生成一次性配对码';
  byId('new-code').hidden = false;
}

function updatePairTime() {
  if (!pairDeadline) return;
  const seconds = Math.ceil((pairDeadline - Date.now()) / 1000);
  if (seconds <= 0) {
    updatePairState('expired');
    return;
  }
  byId('pair-time').textContent = '剩余 ' + Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
}

async function startPair(trusted = false) {
  if (mode !== 'open' || forwardClient || forwardMode === 'off' || pairRequest) return;
  if (trusted && (!managingDevices() || plain || forwardMode === 'lan')) return;
  trustedPair = trusted;
  clearPairCode();
  byId('new-code').textContent = '生成一次性配对码';
  byId('new-code').hidden = true;
  message('pair-message', trusted ? '正在生成 Mac 长期授权码…' : '正在生成配对码…');
  trustButton.hidden = plain || forwardMode === 'lan';
  trustButton.disabled = true;
  byId('trust-https').hidden = !plain;
  byId('trusted-devices').hidden = false;
  if (!pairDialog.open) {
    pairDialog.showModal();
    pairDialog.scrollTop = 0;
    loadDevices();
  }
  const controller = new AbortController();
  pairRequest = controller;
  try {
    const result = await api('pair', trusted ? {trusted: true} : {}, controller);
    if (pairRequest !== controller || !pairDialog.open) return;
    if (typeof result.code !== 'string' || !codePattern.test(result.code) || !Number.isFinite(result.expiresAt)) {
      throw new Error('未能取得配对码，请重新生成。');
    }
    message('pair-message', '');
    showPairRoutes(result);
    if (trusted) {
      trustButton.hidden = true;
      byId('new-code').textContent = '改用一次性配对码';
      byId('new-code').hidden = false;
      pairDialog.scrollTop = 0;
    }
    pairDeadline = Math.min(Date.now() + 120000, result.expiresAt);
    watchUntil = pairDeadline;
    byId('pair-code').textContent = result.code;
    byId('pair-block').hidden = false;
    pairTimer = setInterval(updatePairTime, 1000);
    updatePairTime();
    // 配对成功后及时清空已使用的码，同时保持本端的微信画面。
    refresh();
  } catch (error) {
    if (pairRequest !== controller) return;
    clearPairCode();
    message('pair-message', error.message, true);
    byId('new-code').hidden = false;
    if (error.status === 401 || error.status === 403) refresh();
  } finally {
    if (pairRequest === controller) {
      pairRequest = undefined;
      trustButton.disabled = false;
    }
  }
}

pairButton.addEventListener('click', () => startPair());
trustButton.addEventListener('click', () => startPair(true));
pairInterfaces.addEventListener('change', () => {
  if (pairDeadline && pairDialog.open && pairInterfaces.value) pairURL.textContent = pairInterfaces.value;
});
byId('new-code').addEventListener('click', () => startPair());
byId('close-pair').addEventListener('click', closePair);
pairDialog.addEventListener('cancel', event => {
  event.preventDefault();
  closePair();
});

function fileSize(bytes) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024;
    unit++;
  }
  return Number(bytes.toFixed(1)) + ' ' + units[unit];
}

function renderFiles(append = false) {
  const selected = files.filter(file => file.box === currentBox);
  const start = append ? fileList.childElementCount : 0;
  const end = start + 40;
  const rows = document.createDocumentFragment();
  for (const file of selected.slice(start, end)) {
    const row = document.createElement('li');
    const details = document.createElement('div');
    const name = document.createElement('bdi');
    const meta = document.createElement('small');
    const link = document.createElement('a');
    name.textContent = file.name;
    meta.textContent = fileSize(file.size) + ' · ' + modified.format(file.mtimeMs);
    const query = new URLSearchParams({box: currentBox, name: file.name});
    link.href = base + 'api/files/download?' + query;
    link.download = file.name;
    link.textContent = '下载';
    link.setAttribute('aria-label', '下载 ' + file.name);
    details.append(name, meta);
    row.append(details, link);
    window.wxdeskDrop?.addRow(row,file,link);
    rows.append(row);
  }
  if (append) {
    fileList.append(rows);
    fileList.children[start]?.querySelector('a')?.focus();
  } else {
    fileList.replaceChildren(rows);
    fileList.scrollTop = 0;
  }
  moreFiles.hidden = selected.length <= end;
  if (!listRequest && !byId('list-message').classList.contains('failed')) {
    message('list-message', fileList.childElementCount ? '' : '这个文件夹里还没有文件');
  }
}

function selectBox(box) {
  currentBox = box;
  for (const key of boxes) {
    byId(key).setAttribute('aria-pressed', String(box === key));
    byId(key + '-guide').hidden = box !== key;
  }
  renderFiles();
}

function clearFiles() {
  files = [];
  moreFiles.hidden = true;
  fileList.replaceChildren();
  for (const key of boxes) byId(key + '-count').textContent = '';
}

async function loadFiles() {
  if (!help.open || mode !== 'open') return;
  listRequest?.abort();
  const controller = new AbortController();
  listRequest = controller;
  clearFiles();
  message('list-message', '正在读取 NAS 文件…');
  try {
    const data = await api('files', undefined, controller);
    if (controller !== listRequest) return;
    if (!Array.isArray(data.files)) throw new Error('暂时无法读取文件，请刷新列表。');
    files = data.files.sort((a,b) => b.mtimeMs - a.mtimeMs);
    for (const box of boxes) {
      byId(box + '-count').textContent = files.filter(f => f.box === box).length;
    }
    listRequest = undefined;
    renderFiles();
  } catch (error) {
    if (controller !== listRequest) return;
    listRequest = undefined;
    message('list-message', error.message, true);
    if (error.status === 401 || error.status === 403) refresh();
  }
}

function resetUpload() {
  const request = upload;
  upload = undefined;
  if (request && request.readyState !== XMLHttpRequest.DONE) request.abort();
  fileInput.value = '';
  byId('transfer').hidden = true;
  byId('pick-row').hidden = false;
  byId('transfer-name').textContent = '';
  byId('percent').textContent = '';
  progress.value = 0;
}

function closeDrawer() {
  if (help.open) help.close();
  listRequest?.abort();
  listRequest = undefined;
  clearFiles();
  resetUpload();
  message('list-message', '');
  message('transfer-message', '');
}

function sendFile(file) {
  if (!file || upload || !help.open || mode !== 'open') return;
  selectBox('outbox');
  if (file.size > 1024 ** 3) {
    message('transfer-message', '文件超过 1 GiB，请选择较小的文件。', true);
    return;
  }
  message('transfer-message', '');
  const request = new XMLHttpRequest();
  upload = request;
  byId('transfer-name').textContent = file.name;
  byId('percent').textContent = '0%';
  byId('transfer').hidden = false;
  byId('pick-row').hidden = true;
  request.upload.onprogress = event => {
    if (upload !== request || !event.lengthComputable || !event.total) return;
    const percentage = Math.floor(event.loaded * 100 / event.total);
    progress.value = percentage;
    byId('percent').textContent = percentage < 100 ? percentage + '%' : '保存中…';
  };
  request.onload = () => {
    if (request !== upload) return;
    resetUpload();
    if (request.status < 200 || request.status >= 300 || !request.response || request.response.error) {
      message('transfer-message', request.response?.error || '上传未完成，请刷新列表后重试。', true);
      if (request.status === 401 || request.status === 403) refresh();
      return;
    }
    message('transfer-message', '已上传到「待发送」，请在微信中选择文件并确认发送。');
    selectBox('outbox');
    loadFiles();
  };
  request.onerror = request.ontimeout = () => {
    if (request !== upload) return;
    resetUpload();
    message('transfer-message', '上传中断，请刷新列表后重试。', true);
    refresh();
  };
  request.open('POST', base + 'api/files/upload?name=' + encodeURIComponent(file.name));
  request.responseType = 'json';
  request.setRequestHeader('X-Wxdesk', '1');
  request.setRequestHeader('Content-Type', 'application/octet-stream');
  request.send(file);
  return request;
}

byId('files').addEventListener('click', () => {
  if (mode !== 'open') return;
  help.showModal();
  selectBox('inbox');
  loadFiles();
});
byId('close-help').addEventListener('click', closeDrawer);
help.addEventListener('cancel', event => {
  event.preventDefault();
  closeDrawer();
});
for (const box of boxes) byId(box).addEventListener('click', () => selectBox(box));
byId('reload-files').addEventListener('click', loadFiles);
moreFiles.addEventListener('click', () => renderFiles(true));
byId('choose-file').addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => {
  const file = fileInput.files[0];
  fileInput.value = '';
  sendFile(file);
});
byId('cancel-upload').addEventListener('click', () => {
  resetUpload();
  message('transfer-message', '已取消上传。');
});
byId('lock').addEventListener('click', () => {
  if (mode === 'open') write('lock');
});
lockAll.addEventListener('click', () => {
  if (!lockAll.hidden && !forwardClient && !posting && !lockDialog.open) lockDialog.showModal();
});
byId('cancel-lock-all').addEventListener('click', () => lockDialog.close());
byId('confirm-lock-all').addEventListener('click', () => {
  if (!lockDialog.open || lockAll.hidden || forwardClient) return;
  lockDialog.close();
  write('lock-all');
});
pauseScreen.addEventListener('click', () => {
  if (!stream || mode !== 'open') return;
  paused = true;
  removeStream();
  byId('waiting').hidden = restMemory.hidden = true;
  screenRest.hidden = false;
  byId('resume-screen').focus();
  refresh();
});
byId('resume-screen').addEventListener('click', () => {
  if (!paused || mode !== 'open') return;
  paused = false;
  removeStream();
  refresh();
});
byId('reconnect').addEventListener('click', () => {
  paused = false;
  closePair();
  closeDrawer();
  removeStream();
  refresh();
});
fullscreen.hidden = !document.fullscreenEnabled;
fullscreen.addEventListener('click', async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await workspace.requestFullscreen();
  } catch {
    fullscreen.hidden = true;
  }
});
document.addEventListener('fullscreenchange', () => {
  if (document.fullscreenElement) changeIcon(fullscreen, 'collapse', '退出全屏');
  else changeIcon(fullscreen, 'expand', '全屏');
});
document.addEventListener('visibilitychange', () => {
  clearTimeout(backgroundTimer);
  if (document.hidden && stream) {
    // Release only this view. The remote app, file transfers, session
    // heartbeat and all other connected devices remain independent.
    backgroundTimer = setTimeout(() => {
      if (document.hidden && stream) removeStream();
    }, 30000);
  }
  if (!document.hidden && (mode === 'open' || mode === 'storage')) {
    updatePairTime();
    refresh();
  }
});
window.addEventListener('pagehide', () => {
  clearTimeout(pollTimer);
  ++requestId;
  folderSetup?.clear();
  showSessions();
  closePair();
  closeDrawer();
  resetForm();
  removeStream();
});
window.addEventListener('offline', () => {
  if (mode !== 'open' && mode !== 'storage') return;
  clearTimeout(pollTimer);
  ++requestId;
  showGate('retry', '连接已中断', '请检查网络后重新连接。');
});
window.addEventListener('pageshow', event => {
  if (event.persisted) refresh();
});
refresh();
