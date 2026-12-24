'use strict';

// 目录只保留在当前已解锁的设置界面。
window.createWxStorage = function ({api, refresh, lock}) {
  const element = id => document.getElementById(id);
  const panel = element('storage');
  const form = element('storage-form');
  const note = element('storage-status');
  const error = element('storage-error');
  const save = element('storage-save');
  const fallback = element('storage-authorized');
  const retry = element('storage-retry');
  const fields = ['profile', 'exchange', 'backup'].map((key, index) => ({
    key,
    title: ['微信资料', '收发文件', '备份位置'][index],
    pick: element('pick-' + key),
    select: element('select-' + key),
    path: element('path-' + key),
    value: ''
  }));
  let phase = '';
  let pending;

  function conflict() {
    // 按目录边界比较，允许「文件」和「文件2」这类同级目录。
    const selected = fields.filter(field => field.value);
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
    fallback.disabled = !!pending && pending.kind !== 'pick';
    save.disabled = !!pending || phase !== 'setup' || fields.some(field => !field.value) || !!conflict();
    save.textContent = pending?.kind === 'save' ? '正在保存…' : '保存并打开工作台';
  }

  function setValue(field, value) {
    field.value = value;
    field.path.textContent = value;
    field.path.hidden = !value;
    field.select.value = value;
    if (field.select.selectedIndex < 0 && field.select.options.length) field.select.selectedIndex = 0;
    error.textContent = conflict();
    update();
  }

  function clear() {
    pending?.controller.abort();
    pending = undefined;
    phase = '';
    panel.hidden = true;
    retry.disabled = false;
    for (const field of fields) {
      field.value = '';
      field.path.hidden = field.select.hidden = true;
      field.path.textContent = '';
      field.select.replaceChildren();
    }
    note.textContent = error.textContent = element('storage-issue').textContent = '';
    fallback.setAttribute('aria-expanded', 'false');
    fallback.textContent = '从已授权目录选择';
    update();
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
      if (phase === 'setup') {
        if (storageError) error.textContent = storageError;
        if (!window.WxFolderPicker?.pick) note.textContent = '当前无法打开飞牛选择器，请从已授权目录选择。';
      }
      update();
    }
    // 状态轮询期间保留正在打开的选择器和三个已选目录。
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
      note.textContent = '';
      error.textContent = kind === 'pick' && !/[\u4e00-\u9fff]/.test(err?.message) ? '无法打开飞牛选择器，请从已授权目录选择。'
        : err?.message || '操作失败，请稍后重试。';
      if (err?.status === 401 || err?.status === 403 || err?.status === 409) await refresh();
    } finally {
      if (pending === op) {
        pending = undefined;
        if (kind === 'pick') note.textContent = '';
        if (!error.textContent) error.textContent = conflict();
        update();
      }
    }
  }

  for (const field of fields) {
    field.pick.addEventListener('click', () => run('pick', async op => {
      const path = await window.WxFolderPicker.pick(field.title);
      if (pending !== op || path == null) return;
      if (typeof path !== 'string' || !path.trim()) throw new Error();
      setValue(field, path);
    }));
    field.select.addEventListener('change', () => {
      if (phase === 'setup' && !pending) setValue(field, field.select.value);
    });
  }

  fallback.addEventListener('click', () => run('list', async op => {
    const data = await api('storage', undefined, op.controller);
    if (pending !== op) return;
    if (data.configured) return refresh();
    const choices = Array.isArray(data.folders) ? data.folders.filter(s => typeof s === 'string' && s.trim()) : [];
    const folders = [...new Set(choices)];
    for (const field of fields) {
      const placeholder = field.value && !folders.includes(field.value) ? '已通过飞牛选择，可在此更换' : '选择已授权目录';
      field.select.replaceChildren(new Option(placeholder, ''));
      for (const path of folders) field.select.add(new Option(path, path));
      if (folders.includes(field.value)) field.select.value = field.value;
      field.select.hidden = !folders.length;
    }
    fallback.setAttribute('aria-expanded', String(folders.length > 0));
    fallback.textContent = '刷新已授权目录';
    note.textContent = folders.length < 3
      ? '当前只有 ' + folders.length + ' 个已授权目录。请在飞牛中为工作台授权三个独立文件夹的读写权限，再刷新。'
      : '可用每行的下拉列表选择已授权目录。';
  }));

  form.addEventListener('submit', event => {
    event.preventDefault();
    if (save.disabled || phase !== 'setup') return;
    run('save', async op => {
      const data = Object.fromEntries(fields.map(({key, value}) => [key, value]));
      await api('storage', data, op.controller);
      if (pending === op) await refresh();
    });
  });
  element('storage-lock').addEventListener('click', () => {
    if (phase) lock();
  });
  retry.addEventListener('click', async () => {
    retry.disabled = true;
    try { await refresh(); } finally { retry.disabled = false; }
  });
  return { show, clear };
};
