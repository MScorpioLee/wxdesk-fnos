// Only the owner-facing fnOS page should invoke this from a user gesture.
// The backend still has to recheck both the app grant and the user's ACL.
const unavailable = '目录选择器不可用。请前往飞牛应用设置中的「授权目录」添加文件夹，再返回工作台刷新。';
let instance;
let picking = false;

async function bridge() {
  if (instance) return instance;
  // Keep the SDK's WebView callbacks and host discovery dormant until needed.
  // esbuild bundles this module in the same script, without a second request.
  const { TrimApp } = await import('@trimjs/web-app');
  const sdk = new TrimApp({ appName: 'wxdesk', debug: false });
  let timeout;
  try {
    await Promise.race([
      sdk.ready(),
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error(unavailable)), 10000); })
    ]);
    if (sdk.isStandaloneWeb || typeof sdk.pickSharedFile !== 'function') throw new Error(unavailable);
    instance = sdk;
    return sdk;
  } finally {
    clearTimeout(timeout);
  }
}

function cancelled(value) {
  const message = typeof value === 'string' ? value : value?.msg ?? value?.message;
  return value?.code === -1 || value?.status === 'cancel' || value?.name === 'AbortError' ||
    typeof message === 'string' && /^(?:cancell?ed|cancel|(?:用户)?(?:已)?取消(?:选择|授权|操作)?)$/i.test(message.trim());
}

async function pick(title) {
  if (picking) throw new Error('目录选择器已经打开，请先完成当前操作。');
  picking = true;
  try {
    let response;
    try {
      const sdk = await bridge();
      // The host owns the directory setting for pickSharedFile. Do not pass
      // "directory", use the single-folder mode supported by the host.
      response = await sdk.pickSharedFile({
        title: typeof title === 'string' && title.trim() ? title : '选择授权目录',
        okText: '确认授权',
        creatable: true,
        multiple: false
      });
    } catch (error) {
      if (cancelled(error)) return null;
      instance = undefined;
      throw new Error(unavailable);
    }
    if (response === null || cancelled(response)) return null;
    if (response?.code !== 0) {
      if (response?.code === 1 && /管理员/.test(response.msg)) {
        throw new Error('请使用已绑定的飞牛管理员账号授权目录。');
      }
      throw new Error(unavailable);
    }
    const folders = response.data;
    if (Array.isArray(folders) && !folders.length) return null;
    if (!Array.isArray(folders) || folders.length !== 1 || typeof folders[0] !== 'string' ||
        !folders[0].startsWith('/') || /[\u0000-\u001f]/.test(folders[0])) {
      throw new Error('飞牛未返回有效的单个目录，请重新选择。');
    }
    return folders[0];
  } finally {
    picking = false;
  }
}

window.WxFolderPicker = Object.freeze({ pick });
