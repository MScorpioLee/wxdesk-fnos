// Used by both the web page and the Mac client's main-frame user script.
(() => {
  'use strict';
  if (window.wxdeskDisplay || !/^https?:$/.test(location.protocol) ||
      location.pathname !== '/app/wxdesk/') return;

  const origin = location.origin;
  const streamURL = origin + '/app/wxdesk/stream/';
  const preference = 'wxdesk.display.mode';
  const quality = {
    // [sharp, smooth]. JPEG covers browsers without a video decoder.
    rate_control_mode: ['crf', 'crf'],
    framerate: [24, 16],
    video_crf: [19, 28],
    video_streaming_mode: [false, false],
    use_paint_over_quality: [true, true],
    video_paintover_crf: [14, 20],
    video_lossless_still: [true, false],
    jpeg_quality: [75, 50],
    paint_over_jpeg_quality: [95, 85],
  };
  let mode = 'sharp';
  try {
    if (window.localStorage.getItem(preference) === 'smooth') mode = 'smooth';
  } catch {} // Private web views can disable storage.

  const frame = () => document.querySelector('#screen > iframe');
  let active;
  function streamDocument(el) {
    try {
      if (!el || el.src !== streamURL || el.hasAttribute('srcdoc')) return;
      const child = el.contentWindow;
      if (child.location.href === streamURL) return child.document;
    } catch {} // Detached, navigating or cross-origin.
  }

  // Retain only the allowed display picks, never a stream message or its payload.
  function allowedSettings(policy, index) {
    const settings = {};
    for (const [key, values] of Object.entries(quality)) {
      const rule = policy[key];
      if (rule?.locked) continue;
      const value = values[index];
      settings[key] = typeof value === 'number' && Number.isFinite(rule?.min) && Number.isFinite(rule.max)
        ? Math.min(rule.max, Math.max(rule.min, value)) : value;
    }
    return settings;
  }

  function configure(state, policy) {
    state.fixedSize = policy.enable_resize?.value === false || policy.manual_resolution?.value === true;
    state.fixedScale = policy.use_css_scaling?.locked === true;
    state.options = {sharp: allowedSettings(policy, 0), smooth: allowedSettings(policy, 1)};
  }

  function apply() {
    const state = active;
    if (!state?.options || state.viewer || document.hidden || streamDocument(frame()) !== state.doc) return;
    const {child} = state;
    const changed = state.applied !== mode;
    const css = mode === 'smooth';

    // Selkies owns resize, DPR, and handoff between controllers. A reset clears
    // the canvas, so use it only to undo an existing client-side manual size.
    // Never push pixel dimensions or a DPI, even on fullscreen or window resize.
    state.applied = mode;
    if (changed && !state.fixedSize && child.manual_resolution === true && child.enable_resize !== false) {
      child.postMessage({type: 'resetResolutionToWindow'}, origin);
    }
    if (!state.fixedScale && state.css !== css) {
      state.css = css;
      child.postMessage({type: 'setUseCssScaling', value: css}, origin);
    }
    if (changed) child.postMessage({type: 'settings', settings: state.options[mode]}, origin);
  }

  function attach() {
    const el = frame();
    const doc = streamDocument(el);
    if (active?.doc === doc) return;
    if (active) {
      try { active.child.removeEventListener('message', active.receive); } catch {}
      active = undefined;
    }
    if (!doc) return;
    const child = el.contentWindow;
    // In 2.3.1 the core posts these dashboard notices to its own window.
    // Both a settings echo and an in-place reconnect can repeat the notice.
    // The core resends its stored picks on reconnect. Only a new document
    // (including a change of account) or a new mode needs another update.
    function receive(event) {
      if (active?.doc !== doc || event.origin !== origin || event.source !== child) return;
      const data = event.data;
      if (data?.type === 'clientRoleUpdate') {
        active.viewer = data.role !== 'controller';
      } else if (data?.type === 'setUseCssScaling' && typeof data.value === 'boolean') {
        // A reconnect can derive a new scaling default just before serverSettings.
        // Record that change, without echoing the core's message back to itself.
        active.css = data.value;
        return;
      } else if (data?.type === 'serverSettings' && data.payload && typeof data.payload === 'object') {
        configure(active, data.payload);
      } else return;
      apply();
    }
    // enable_resize is assigned by the first server_settings packet. A late
    // injection into a running page may already have missed the notice.
    active = {doc, child, receive};
    if (typeof child.enable_resize === 'boolean') configure(active, {});
    child.addEventListener('message', receive);
    apply();
  }

  function setMode(next) {
    if ((next !== 'sharp' && next !== 'smooth') || mode === next) return mode;
    mode = next;
    try { window.localStorage.setItem(preference, mode); } catch {}
    apply();
    window.dispatchEvent(new CustomEvent('wxdesk-display-mode', {detail: mode}));
    return mode;
  }

  function start() {
    const screen = document.getElementById('screen');
    if (!screen) return;
    screen.addEventListener('load', attach, true);
    new MutationObserver(attach).observe(screen, {childList: true});
    document.addEventListener('visibilitychange', apply);
    attach();
  }
  window.wxdeskDisplay = Object.freeze({getMode: () => mode, setMode});
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, {once: true});
  else start();
})();
