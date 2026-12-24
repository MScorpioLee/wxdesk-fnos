'use strict';

// Directory choices are private to the active, unlocked fnOS owner.
window.createWxStorage = function ({api, refresh, lock}) {
  const element = id => document.getElementById(id);
  const panel = element('storage');
  const form = element('storage-form');
  const note = element('storage-status');
  const error = element('storage-error');
  const save = element('storage-save');
  const fallback = element('storage-authorized');
  const retry = element('storage-retry');
  const single = element('storage-single');
  const separate = element('storage-separate');
  const fields = ['root', 'profile', 'exchange', 'backup'].map((key, index) => ({
    key,
    title: ['存储文件夹', '微信资料', '收发文件', '备份位置'][index],
    pick: element('pick-' + key),
    select: element('select-' + key),
    path: element('path-' + key),
    value: ''
  }));
  let phase = '';
  let pending;
  let split = false;
  let folders = [];
  const active = () => split ? fields.slice(1) : fields.slice(0, 1);

  function conflict() {
    const selected = active().filter(field => field.value);
    const paths = selected.map(({value}) => '/' + value.split('/').filter(Boolean).join('/'));
    for (let i = 0; i < selected.length; i++) {
      for (let j = i + 1; j < selected.length; j++) {
        const a = paths[i], b = paths[j];
        if (a === b || a === '/' || b === '/' || a.startsWith(b + '/') || b.startsWith(a + '/')) {
          return '「' + selected[i].title + '」和「' + selected[j].title + '」需要选择不同且互不包含的文件夹。';
        }
      }
    }
    return '';
  }

  function update() {
    for (const field of fields) {
      field.pick.disabled = field.select.disabled = !!pending;
    }
    single.disabled = separate.disabled = !!pending;
    fallback.disabled = !!pending && pending.kind !== 'pick';
    save.disabled = !!pending || phase !== 'setup' || active().some(field => !field.value) || !!conflict();
    save.textContent = pending?.kind === 'save' ? '正在保存…' : '保存并打开工作台';
  }

  function guidance() {
    if (!folders.length) return '请点「选择或新建」，或在飞牛应用设置的「可访问文件」中添加一个本地文件夹，设为读写后刷新。';
    if (split && folders.length < 3) return '分别设置需要三个读写目录。也可以切回「一个文件夹」直接使用现有授权。';
    if (!split && folders.length === 1 && fields[0].value === folders[0])
      return '已选中唯一可用的授权目录，请核对位置后保存。';
    return '';
  }

  function setMode(value) {
    split = value;
    single.setAttribute('aria-pressed', String(!split));
    separate.setAttribute('aria-pressed', String(split));
    element('storage-root').hidden = split;
    element('storage-split').hidden = !split;
    element('storage-intro').textContent = split
      ? '分别选择三个独立的父文件夹，不能互相包含或与其他微信共用。'
      : '为当前微信选择一个专用文件夹。保存后才会创建子目录，不会覆盖已有文件。';
    error.textContent = conflict();
    note.textContent = guidance();
    update();
  }

  function setValue(field, value) {
    field.value = value;
    field.select.value = value;
    // A freshly granted path might not yet be in the last list. Never show
    // a stale selection in place of the actual path the user is about to save.
    const listed = folders.includes(value);
    if (!listed) field.select.selectedIndex = 0;
    field.path.textContent = value;
    field.path.hidden = !value || (listed && value.length <= 28);
    error.textContent = conflict();
    update();
  }

  function clear() {
    pending?.controller.abort();
    pending = undefined;
    phase = '';
    panel.hidden = true;
    retry.disabled = false;
    folders = [];
    for (const field of fields) {
      field.value = '';
      field.path.hidden = field.select.hidden = true;
      field.path.textContent = '';
      field.select.replaceChildren();
    }
    setMode(false);
    note.textContent = error.textContent = element('storage-issue').textContent = '';
  }

  function show({forwardClient, storageRequired, storageError}) {
    const next = forwardClient ? 'forward' : storageRequired ? 'setup' : 'trouble';
    if (phase !== next) {
      clear();
      phase = next;
      panel.hidden = false;
      element('storage-setup').hidden = phase !== 'setup';
      element('storage-trouble').hidden = phase === 'setup';
      element('storage-hint').hidden = phase === 'forward';
      if (phase === 'setup') list(true);
      update();
    }
    if (phase !== 'setup') {
      element('storage-issue-title').textContent = phase === 'forward' ? '请在飞牛上检查存储位置' : '存储位置暂不可用';
      element('storage-issue').textContent = phase === 'forward'
        ? '请让已绑定的管理员在飞牛桌面完成存储设置，再重新连接。'
        : storageError;
    }
  }

  async function run(kind, task) {
    if (phase !== 'setup' || (pending && !(kind === 'list' && pending.kind === 'pick'))) return;
    pending?.controller.abort();
    const op = {kind, controller: new AbortController()};
    pending = op;
    error.textContent = '';
    note.textContent = kind === 'list' ? '正在读取已授权目录…' :
      kind === 'pick' ? '请在飞牛窗口选择或新建文件夹，并确认授权。' : '';
    update();
    try {
      await task(op);
    } catch (err) {
      if (pending !== op) return;
      if (kind === 'pick') {
        // A missing host picker never prevents use of an existing grant.
        return list(false, err?.message?.split('。')[0] || '飞牛未能打开选择器');
      }
      note.textContent = '';
      error.textContent = err?.message || '操作失败，请稍后重试。';
      if ([401,403,409].includes(err?.status)) await refresh();
    } finally {
      if (pending === op) {
        pending = undefined;
        if (kind === 'pick') note.textContent = '';
        if (!error.textContent) error.textContent = conflict();
        update();
      }
    }
  }

  function list(initial = false, pickerIssue = '') {
    return run('list', async op => {
      const data = await api('storage', undefined, op.controller);
      if (pending !== op) return;
      if (data.configured) return refresh();
      const choices = Array.isArray(data.folders) ? data.folders.filter(s => typeof s === 'string' && s.trim()) : [];
      folders = [...new Set(choices)];
      const revoked = active().some(field => field.value && !folders.includes(field.value));
      for (const field of fields) {
        field.select.replaceChildren(new Option('选择已授权目录', ''));
        for (const path of folders) field.select.add(new Option(path, path));
        field.select.hidden = !folders.length;
        // A removed path must never be silently replaced by a different one.
        const value = folders.includes(field.value) ? field.value :
          !field.value && field.key === 'root' && folders.length === 1 ? folders[0] : '';
        setValue(field, value);
      }
      note.textContent = guidance();
      if (revoked && !initial) error.textContent = '原来选择的目录已不在授权列表中，请重新选择。';
      if (pickerIssue) {
        const reason = /^[\u4e00-\u9fff，]{3,36}$/u.test(pickerIssue) ? pickerIssue : '飞牛未能打开选择器';
        note.textContent = reason + '。' + (folders.length
          ? '已切换到授权目录。' + guidance()
          : '请在工作台设置的「可访问文件」中点「添加」，选一个本地文件夹并设为读写，再回来刷新。');
      }
    });
  }

  for (const field of fields) {
    field.pick.addEventListener('click', () => run('pick', async op => {
      const path = await window.WxFolderPicker.pick(field.title);
      if (pending !== op || path == null) return;
      if (typeof path !== 'string' || !path.trim()) throw new Error();
      if (!folders.includes(path)) {
        folders.push(path);
        for (const other of fields) {
          if (!other.select.options.length) other.select.add(new Option('选择已授权目录', ''));
          other.select.add(new Option(path, path));
          other.select.hidden = false;
        }
      }
      setValue(field, path);
    }));
    field.select.addEventListener('change', () => {
      if (phase === 'setup' && !pending) {
        setValue(field, field.select.value);
        note.textContent = guidance();
      }
    });
  }

  single.addEventListener('click', () => setMode(false));
  separate.addEventListener('click', () => setMode(true));
  fallback.addEventListener('click', () => list());
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (save.disabled || phase !== 'setup') return;
    run('save', async op => {
      const data = Object.fromEntries(active().map(({key, value}) => [key, value]));
      await api('storage', data, op.controller);
      if (pending === op) await refresh();
    });
  });
  element('storage-lock').addEventListener('click', () => {
    if (phase) lock();
  });
  retry.addEventListener('click', async () => {
    if (phase === 'setup') return;
    retry.disabled = true;
    try { await refresh(); } finally { retry.disabled = false; }
  });
  return { show, clear };
};
