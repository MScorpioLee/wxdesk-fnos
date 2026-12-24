'use strict';

window.createWxProfiles = function ({api, refresh, fileSize, suspendProfilePolling, reload}) {
  const get = id => document.getElementById(id);
  const bar = get('profile-context');
  const open = get('profiles');
  const current = get('profile-current');
  const dialog = get('profiles-dialog');
  const cancel = get('close-profiles');
  const list = get('profiles-list');
  const summary = get('profiles-memory');
  const input = get('profile-name');
  const create = get('profile-create');
  const note = get('profiles-status');
  const error = get('profiles-error');
  const states = new Map([
    ['unconfigured', '未设置存储'], ['idle', '待安装'], ['installing', '安装中'],
    ['online', '运行中'], ['error', '运行异常'], ['starting', '启动中'], ['offline', '未运行']
  ]);
  let active = '';
  let accounts = [];
  let pending;
  let timer;

  // 已有工作台轮询会更新列表。只有间隔较长时才提前刷新状态。
  function schedule() {
    clearTimeout(timer);
    if (!dialog.open) return;
    timer = setTimeout(() => {
      if (pending || document.hidden) schedule();
      else refresh();
    }, 12000);
  }

  function busy() {
    const saving = !!pending?.saving;
    input.disabled = cancel.disabled = saving;
    create.disabled = !!pending;
    for (const button of list.querySelectorAll('button')) button.disabled = !!pending;
    list.setAttribute('aria-busy', String(!!pending));
  }

  function render() {
    const rows = document.createDocumentFragment();
    let measured = 0, bytes = 0;
    for (const {id, name, state, memoryBytes, streaming, backgroundSample} of accounts) {
      const row = document.createElement('li');
      const nameText = document.createElement('bdi');
      nameText.textContent = name;
      const status = document.createElement('span');
      status.textContent = state === 'online' && typeof streaming === 'boolean'
        ? (streaming ? '画面已连接' : '后台运行') : states.get(state) || '状态未知';
      status.dataset.state = state;
      if (Number.isSafeInteger(memoryBytes) && memoryBytes >= 0) {
        const memory = document.createElement('small');
        memory.className = 'profile-memory';
        memory.textContent = fileSize(memoryBytes);
        memory.title = 'Docker 容器内存工作集 · ' + memoryBytes.toLocaleString('zh-CN') + ' 字节';
        status.append(memory);
        bytes += memoryBytes;
        measured++;
      }
      const identity = document.createElement('div');
      identity.append(nameText);
      if (Number.isSafeInteger(backgroundSample?.bytes) && backgroundSample.bytes >= 0 &&
          Number.isSafeInteger(backgroundSample.at)) {
        const last = document.createElement('small');
        last.className = 'profile-idle';
        const time = new Date(backgroundSample.at).toLocaleTimeString('zh-CN',
          {hour:'2-digit',minute:'2-digit',hour12:false});
        last.textContent = time + ' 后台 ' + fileSize(backgroundSample.bytes);
        identity.append(last);
      }
      row.append(identity, status);
      if (id === active) {
        row.setAttribute('aria-current', 'true');
        const tag = document.createElement('strong');
        tag.textContent = '当前';
        row.append(tag);
      } else {
        const select = document.createElement('button');
        select.type = 'button';
        select.textContent = '切换';
        select.dataset.profileId = id;
        select.setAttribute('aria-label', '切换到' + name);
        select.addEventListener('click', () => send('profiles/select', {id}));
        row.append(select);
      }
      rows.append(row);
    }
    summary.hidden = !measured;
    summary.textContent = measured ? '已测 ' + measured + ' 个容器，内存合计 ' + fileSize(bytes) : '';
    list.replaceChildren(rows);
    busy();
  }

  function updateList(profiles) {
    if (!Array.isArray(profiles)) return;
    const rows = profiles.filter(item => item && typeof item.id === 'string' && typeof item.name === 'string');
    if (JSON.stringify(rows) === JSON.stringify(accounts)) return;
    accounts = rows;
    if (dialog.open) render();
  }

  function close() {
    clearTimeout(timer);
    pending?.controller.abort();
    pending = undefined;
    if (dialog.open) dialog.close();
    input.value = note.textContent = error.textContent = '';
    summary.hidden = true;
    summary.textContent = '';
    list.replaceChildren();
    busy();
  }

  function clear() {
    close();
    active = '';
    accounts = [];
    bar.hidden = open.hidden = get('pair-scope').hidden = true;
    current.title = current.textContent = get('pair-profile').textContent = '';
    bar.parentElement.classList.remove('profile-admin', 'profile-paired');
  }

  function show(status, anchor) {
    const {profileId, profileName, profiles, forwardClient} = status;
    if (!profileId || !profileName) {
      if (active) clear();
      return;
    }
    // 另一个共用会话的标签页切换账号后，旧画面和旧文件列表都要销毁。
    if (active && active !== profileId) return reload();
    const admin = !forwardClient && Array.isArray(profiles);
    if (bar.parentElement !== anchor.parentElement) {
      bar.parentElement.classList.remove('profile-admin', 'profile-paired');
      anchor.before(bar);
    }
    bar.parentElement.classList.toggle('profile-admin', admin);
    bar.parentElement.classList.toggle('profile-paired', !admin);
    active = profileId;
    bar.hidden = false;
    current.title = current.textContent = profileName;
    open.hidden = get('pair-scope').hidden = !admin;
    get('pair-profile').textContent = admin ? profileName : '';
    if (admin) {
      updateList(profiles);
      schedule();
    }
    else {
      accounts = [];
      if (dialog.open) close();
    }
  }

  async function send(route, body) {
    if (!dialog.open || open.hidden || !active || pending) return;
    const op = {controller:new AbortController(), saving:!!body};
    pending = op;
    if (op.saving) suspendProfilePolling();
    busy();
    error.textContent = '';
    note.textContent = !body ? '正在更新状态…' : body.id ? '正在切换微信…' : '正在添加微信…';
    try {
      const result = await api(route, body, op.controller);
      if (pending !== op) return;
      if (op.saving) return reload();
      updateList(result.profiles);
    } catch (err) {
      if (pending !== op) return;
      error.textContent = err.message || '操作未完成，请重试。';
      if (err.status === 401 || err.status === 403 || op.saving) await refresh();
    } finally {
      if (pending === op) {
        pending = undefined;
        note.textContent = '';
        busy();
      }
    }
  }

  open.addEventListener('click', () => {
    if (open.hidden || !active || dialog.open) return;
    render();
    dialog.showModal();
    schedule();
    return send('profiles');
  });
  cancel.addEventListener('click', () => {
    if (!pending?.saving) close();
  });
  dialog.addEventListener('cancel', event => {
    event.preventDefault();
    if (!pending?.saving) close();
  });
  get('profile-form').addEventListener('submit', event => {
    event.preventDefault();
    if (!dialog.open || open.hidden || pending) return;
    const name = input.value.trim().normalize('NFC');
    if (!name || Array.from(name).length > 20 || /[\/\\\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}\u200b\u2060]/u.test(input.value)) {
      error.textContent = '请输入 1–20 个字符的别名，不能包含斜杠、反斜杠或控制字符。';
      input.focus();
      return;
    }
    if (accounts.some(account => account.name === name)) {
      error.textContent = '这个别名已被使用，请换一个别名。';
      input.focus();
      return;
    }
    return send('profiles', {name});
  });
  return {show, clear};
};
