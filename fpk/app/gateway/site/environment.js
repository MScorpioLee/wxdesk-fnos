'use strict';

window.createWxEnvironment = function ({api, refresh}) {
  const get = id => document.getElementById('environment-' + id);
  const panel = document.getElementById('environment');
  const install = get('install');
  const sourceRow = get('source-row');
  const source = get('source');
  const sources = new Set(['auto', 'hub', 'ghcr', 'system']);
  const preference = 'wxdesk.environment.source';
  const progress = get('progress');
  const labels = {
    idle: '等待安装',
    checking: '正在检查 NAS 环境',
    downloading: '正在下载微信镜像',
    extracting: '正在解压镜像',
    starting: '正在启动微信',
    error: '安装未完成'
  };
  let phase = '';
  let paired = false;
  let request;
  let restored = false;

  // Store only the chosen route. If storage is unavailable, the select
  // retains its value across polling, installation progress and retries.
  source.addEventListener('change', () => {
    if (source.disabled || paired || panel.hidden || !sources.has(source.value)) return;
    try { localStorage.setItem(preference, source.value); } catch {}
  });

  const measured = value => Number.isFinite(value) && value >= 0;
  function size(bytes) {
    if (!measured(bytes)) return '—';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    while (bytes >= 1000 && i < units.length - 1) {
      bytes /= 1000;
      i++;
    }
    return Number(bytes.toFixed(i ? 2 : 0)) + ' ' + units[i];
  }

  function updateButton() {
    const canStart = phase === 'idle' || phase === 'error';
    sourceRow.hidden = install.hidden = paired || !canStart;
    source.disabled = install.disabled = install.hidden || !!request;
    if (!sourceRow.hidden && !restored) {
      restored = true;
      try {
        const saved = localStorage.getItem(preference);
        if (sources.has(saved)) source.value = saved;
      } catch {}
    }
    install.setAttribute('aria-busy', String(!!request));
    install.textContent = request ? '正在提交…' : phase === 'error' ? '重试安装' : '开始安装';
    get('note').textContent = paired && canStart
      ? '请让管理员在飞牛桌面' + (phase === 'error' ? '重试安装' : '开始安装') + '。本端会自动更新进度。'
      : '开始安装后可关闭此页面，NAS 会在后台继续安装。';
  }

  function clear() {
    if (!phase && !request) return;
    request?.abort();
    request = undefined;
    phase = '';
    panel.hidden = sourceRow.hidden = source.disabled = install.hidden = install.disabled = true;
    for (const id of ['phase', 'percent', 'downloaded', 'total', 'speed', 'layers', 'message', 'error', 'note']) {
      get(id).textContent = '';
    }
    progress.removeAttribute('value');
  }

  function show(state, forwardClient) {
    if (!state || typeof state !== 'object' || Array.isArray(state)) {
      clear();
      return false;
    }
    const requested = state.phase ?? 'idle';
    const next = Object.prototype.hasOwnProperty.call(labels, requested) ? requested : 'checking';
    if (phase !== next || paired !== forwardClient) get('error').textContent = '';
    if (phase !== next) get('phase').textContent = labels[next];
    phase = next;
    paired = forwardClient;
    panel.hidden = false;
    panel.dataset.phase = phase;
    get('intro').hidden = phase !== 'idle' && phase !== 'error';
    get('message').textContent = typeof state.message === 'string' ? state.message : '';
    get('stalled').hidden = !state.stalled || phase === 'idle';

    const {downloaded, total, speed, layersDone, layersTotal} = state;
    const downloading = phase === 'downloading';
    const known = downloading && measured(downloaded) && measured(total) && total > 0 && downloaded <= total;
    progress.hidden = phase === 'idle' || phase === 'error';
    get('percent').hidden = !known;
    if (known) {
      progress.value = downloaded * 100 / total;
      get('percent').textContent = Math.floor(progress.value) + '%';
      progress.setAttribute('aria-label', '镜像下载进度');
    } else {
      // Docker 未报告总大小时保持不定进度，解压和启动也不沿用下载百分比。
      progress.removeAttribute('value');
      get('percent').textContent = '';
      progress.setAttribute('aria-label', labels[phase]);
    }
    get('stats').hidden = !downloading && (phase === 'idle' || !measured(downloaded) || downloaded === 0);
    get('downloaded').textContent = size(downloaded);
    get('total').textContent = total > 0 ? size(total) : '—';
    get('speed').textContent = downloading && measured(speed) ? size(speed) + '/s' : '—';
    const showLayers = phase !== 'idle' && measured(layersDone) && (layersDone > 0 || layersTotal > 0);
    get('layers').hidden = !showLayers;
    get('layers').textContent = showLayers
      ? '已完成 ' + layersDone + (measured(layersTotal) && layersTotal > 0 ? ' / ' + layersTotal : '') + ' 个镜像层'
      : '';
    updateButton();
    return true;
  }

  install.addEventListener('click', async () => {
    if (paired || panel.hidden || install.disabled || request || !['idle', 'error'].includes(phase)) return;
    const selected = source.value;
    if (!sources.has(selected)) return;
    const controller = new AbortController();
    request = controller;
    get('error').textContent = '';
    updateButton();
    try {
      await api('environment', selected === 'auto' ? {} : {source: selected}, controller);
      if (request === controller) await refresh();
    } catch (error) {
      if (request !== controller) return;
      get('error').textContent = error.message || '未能开始安装，请稍后重试。';
      if ([401, 403, 409].includes(error.status)) await refresh();
    } finally {
      if (request === controller) {
        request = undefined;
        updateButton();
      }
    }
  });
  return {show, clear};
};
