// Loaded after ui.js. Clipboard, input and file contents never cross origins.
(() => {
  'use strict';
  const screen = byId('screen');
  const native = window.webkit?.messageHandlers?.wxdeskDrag;
  const el = (tag, id, label) => {
    const node = document.createElement(tag);
    if (id) node.id = id;
    if (label) node.textContent = label;
    return node;
  };
  const button = el('button', 'capture-chat');
  button.title = native ? '截取微信画面  ⌃⌘A' : '截取微信画面';
  button.setAttribute('aria-label', '截取微信画面');
  button.innerHTML = '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4H4v5m11-5h5v5M4 15v5h5m6 0h5v-5M7 8h10v8H7z"/></svg>';
  byId('files').after(button);
  const toast = el('div', 'drop-toast');
  toast.setAttribute('role','status');
  const veil = el('div', 'drop-veil', '松开文件，上传到 NAS 并粘贴到微信');
  workspace.append(toast,veil);
  veil.hidden = toast.hidden = true;
  let t, hideDrop, epoch=0;
  const note = (text, error=false) => {
    clearTimeout(t);
    toast.textContent = text;
    toast.hidden = false;
    toast.classList.toggle('error',error);
    t=setTimeout(()=>{toast.hidden=true},error?6000:3000);
  };
  const remote = () => {
    if (mode!=='open' || document.hidden || !stream?.isConnected) return;
    try {
      const child = stream.contentWindow;
      if (child.location.href===location.origin+base+'stream/') return child;
    } catch {}
  };

  // Selkies 2.3.1 consumes clipboard writes and input events in wire order.
  // Use the existing authenticated controller, with no second socket or shell.
  // A Ctrl+V is the last operation. Never generate Enter or a send action.
  function paste(mime, b64, child=remote()) {
    const input=child?.webrtcInput;
    if (!child || child!==remote() || !child.clipboard_enabled || !input ||
        typeof input.send!=='function' || !b64 || b64.length>16*1024*1024) return false;
    if (!['image/png','text/uri-list'].includes(mime)) return false;
    if (help.open) closeDrawer();
    child.focus();
    child.document.getElementById('overlayInput')?.focus({preventScroll:true});
    // 16383 raw bytes per part, as in the pinned web core. No truncation.
    const part=21844;
    if (b64.length<=part) input.send('cb,'+mime+','+b64);
    else {
      const id=crypto.getRandomValues(new Uint32Array(1))[0]>>>1;
      const size=b64.length*3/4-(b64.endsWith('==')?2:b64.endsWith('=')?1:0);
      input.send('cbs,'+id+','+mime+','+size);
      for(let i=0;i<b64.length;i+=part) input.send('cbd,'+id+','+b64.slice(i,i+part));
      input.send('cbe,'+id);
    }
    for (const msg of ['kd,65507','kd,118','ku,118','ku,65507']) input.send(msg);
    return true;
  }
  function pasteFiles(files) {
    const uris=[];
    for (const {name,box} of files) {
      if (!['inbox','outbox'].includes(box) || typeof name!=='string' ||
          !name.trim() || name.startsWith('.') || /[\\/:\p{Cc}]/u.test(name)) return false;
      const dir=box==='inbox'?'收件':'待发送';
      uris.push('file:///exchange/'+encodeURIComponent(dir)+'/'+encodeURIComponent(name));
    }
    return !!uris.length && paste('text/uri-list',btoa(uris.join('\r\n')+'\r\n'));
  }
  function offerPng(b64) {
    if (typeof b64!=='string' || !b64.startsWith('iVBORw0KGgo') || b64.length%4 ||
        document.querySelector('dialog[open]') || !paste('image/png',b64)) {
      note('请先打开微信聊天，使用不超过 12 MiB 的截图。',true);return false;
    }
    return true;
  }
  function addRow(row, file, link) {
    const action=el('button',null,'粘贴');
    action.className='paste-attachment';
    action.title='粘贴到当前微信聊天';
    action.addEventListener('click',()=>{
      if (!upload && !pasteFiles([file])) message('transfer-message','请先恢复微信画面，或在微信中选择文件。',true);
    });
    link.before(action);
    if (!native) return;
    const handle=el('span',null,'拖出');
    handle.className='drag-out';
    handle.title='拖到 Finder 下载';
    link.before(handle);
  }

  let paint=0;
  function syncHandles() {
    if (!native || paint) return;
    paint=requestAnimationFrame(()=>{
      paint=0;
      const rows=[];
      if (mode==='open' && help.open && !document.hidden) {
        const list=fileList.getBoundingClientRect();
        const box=help.getBoundingClientRect();
        for (const span of fileList.querySelectorAll('.drag-out')) {
          const r=span.getBoundingClientRect();
          if (r.top<Math.max(list.top,box.top,0) || r.bottom>Math.min(list.bottom,box.bottom,innerHeight)) continue;
          if (document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)!==span) continue;
          rows.push({href:span.nextElementSibling.href,x:r.x,y:r.y,w:r.width,h:r.height});
        }
      }
      native.postMessage(rows);
    });
  }
  if (native) {
    new MutationObserver(syncHandles).observe(help,{childList:true,subtree:true,attributes:true});
    const bounds=new ResizeObserver(syncHandles);
    bounds.observe(help);bounds.observe(fileList);
    for(const target of [fileList,help,window]) target.addEventListener('scroll',syncHandles,{passive:true});
    window.addEventListener('resize',syncHandles);
    document.addEventListener('visibilitychange',syncHandles);
    help.addEventListener('close',syncHandles);
    byId('inbox-guide').append(' 也可把「拖出」拖到 Finder。');
  }

  // First copy to the selected account's outbox. A drop into the open file
  // drawer is storage-only. The screen gets one paste for the whole batch.
  async function accept(items, intoChat) {
    if (mode!=='open' || upload || document.querySelector('dialog[open]:not(#help)')) return;
    if (!items.length || items.length>32 || items.some(f=>!f || f.size>1024**3)) {
      const problem='每次请拖入 1–32 个普通文件，每个不超过 1 GiB。';
      if (help.open) message('transfer-message',problem,true); else note(problem,true);
      return;
    }
    const target=remote();
    const ticket=++epoch;
    if (!help.open) help.showModal();
    const results=[];
    for(const file of items) {
      if (epoch!==ticket || mode!=='open' || !help.open) return;
      const request=sendFile(file);
      if (!request) return;
      const saved=await new Promise(resolve=>request.addEventListener('loadend',()=>{
        const f=request.response?.file;
        resolve(request.status===201 && f?.name===file.name && f.box==='outbox' ? f : null);
      },{once:true}));
      if (!saved || epoch!==ticket || mode!=='open' || !help.open) return;
      results.push(saved);
    }
    if (!intoChat) return;
    if (!target || target!==remote() || !pasteFiles(results)) {
      message('transfer-message','已上传到「待发送」。请恢复画面后点「粘贴」，或在微信中选择文件。');
      return;
    }
    note('已上传 '+results.length+' 个文件。若未贴入，可在「收发文件」中打开「待发送」。');
  }
  const bound=new WeakSet();
  function hook(doc) {
    if (!doc || bound.has(doc)) return;
    bound.add(doc);
    if(doc!==document) doc.addEventListener('pointerdown',()=>tools(false),true);
    function drag(e) {
      if (!Array.from(e.dataTransfer?.types||[]).includes('Files')) return;
      e.preventDefault();e.stopImmediatePropagation();
      clearTimeout(hideDrop);
      if (mode!=='open' || upload || document.querySelector('dialog[open]:not(#help)')) {
        e.dataTransfer.dropEffect='none';veil.hidden=true;return;
      }
      e.dataTransfer.dropEffect='copy';
      if (e.type==='drop') {
        veil.hidden=true;
        const data=e.dataTransfer;
        if (Array.from(data.items||[]).some(item=>item.webkitGetAsEntry?.()?.isDirectory)) {
          if (help.open) message('transfer-message','请拖入文件，文件夹可先压缩。',true);
          else note('请拖入文件，文件夹可先压缩。',true);
          return;
        }
        void accept(Array.from(data.files),!help.open);
      } else {
        veil.hidden=help.open;
        hideDrop=setTimeout(()=>{veil.hidden=true},e.type==='dragleave'?90:700);
      }
    }
    for(const name of ['dragenter','dragover','dragleave','drop']) doc.addEventListener(name,drag,true);
    doc.addEventListener('keydown',e=>{
      if (e.ctrlKey && e.metaKey && e.code==='KeyA' && mode==='open'){
        e.preventDefault();e.stopImmediatePropagation();capture();
      }
    },true);
  }
  const tab=byId('tool-tab'), restore=byId('restore-window');
  function tools(open) {
    workspace.classList.toggle('tools-open',open);
    tab.setAttribute('aria-expanded',String(open));
    tab.title=open?'收起工作台工具栏':'显示工作台工具栏';
    tab.setAttribute('aria-label',tab.title);
  }
  tab.addEventListener('click',()=>tools(!workspace.classList.contains('tools-open')));
  restore.addEventListener('click',()=>{
    const child=remote(), input=child?.webrtcInput;
    if (!input || typeof input.send!=='function') return;
    tools(false);
    child.focus();
    // Selkies WM cycles minimized and open app windows with Alt+Tab.
    for(const key of ['kd,65513','kd,65289','ku,65289','ku,65513']) input.send(key);
  });
  const attach=()=>{
    hook(remote()?.document);
    button.hidden=tab.hidden=restore.hidden=!stream;
    workspace.classList.toggle('chat-only',!!stream);
    if(!stream) tools(false);
  };
  hook(document);
  screen.addEventListener('load',attach,true);
  new MutationObserver(attach).observe(screen,{childList:true});
  attach();

  // Crop a frozen remote frame only. No macOS screen-recording access, no
  // temp screenshots and no clipboard read on page load or window focus.
  const shot=el('dialog','shot');
  const freeze=el('canvas');
  const selection=el('div','shot-selection');
  const hint=el('div','shot-hint','拖动框选后粘贴到微信   ·   Esc 取消');
  shot.setAttribute('aria-label','框选微信画面');
  shot.append(freeze,selection,hint);
  workspace.append(shot);
  let start,source;
  function clearShot(){
    start=source=undefined;
    if(shot.open) shot.close();
    freeze.width=freeze.height=0;
    selection.hidden=true;
  }
  function capture(){
    const child=remote();
    if(!child || document.querySelector('dialog[open]')) return;
    const doc=child.document;
    const video=Array.from(doc.querySelectorAll('video')).find(v=>v.readyState>=2 && v.videoWidth && v.getBoundingClientRect().width);
    const image=video||doc.getElementById('videoCanvas');
    const w=video?.videoWidth||image?.width, h=video?.videoHeight||image?.height;
    try {
      if(!w || !h || w*h>33554432) throw Error();
      freeze.width=w;freeze.height=h;
      freeze.getContext('2d').drawImage(image,0,0,w,h);
      source=child;
      selection.hidden=true;
      shot.showModal();
    }catch{clearShot();note('未能截取微信画面。请用 Mac 系统截图后按 ⌃⌘V 粘贴。',true)}
  }
  button.addEventListener('click',capture);
  const position=e=>{
    const r=freeze.getBoundingClientRect();
    const x=Math.max(0,Math.min(e.clientX-r.x,r.width)),y=Math.max(0,Math.min(e.clientY-r.y,r.height));
    return {x,y,sx:freeze.width/r.width,sy:freeze.height/r.height};
  };
  freeze.addEventListener('pointerdown',e=>{
    if(e.button!==0 || start) return;
    start=position(e);freeze.setPointerCapture(e.pointerId);
  });
  freeze.addEventListener('pointermove',e=>{
    if(!start) return;
    const p=position(e);
    selection.hidden=false;
    const r=freeze.getBoundingClientRect();
    Object.assign(selection.style,{left:(r.x+Math.min(p.x,start.x))+'px',top:(r.y+Math.min(p.y,start.y))+'px',
      width:Math.abs(start.x-p.x)+'px',height:Math.abs(start.y-p.y)+'px'});
  });
  freeze.addEventListener('pointerup',e=>{
    if(!start) return;
    const p=position(e);
    const x=Math.round(Math.min(p.x,start.x)*p.sx),y=Math.round(Math.min(p.y,start.y)*p.sy);
    const w=Math.round(Math.abs(p.x-start.x)*p.sx),h=Math.round(Math.abs(p.y-start.y)*p.sy);
    try {
      if(w<3 || h<3 || source!==remote()) return;
      const out=el('canvas');out.width=w;out.height=h;
      out.getContext('2d').drawImage(freeze,x,y,w,h,0,0,w,h);
      const png=out.toDataURL('image/png').split(',')[1];
      clearShot();offerPng(png);
    } catch {note('截图失败，请重试。',true)}
    finally {clearShot()}
  });
  shot.addEventListener('cancel',clearShot);
  freeze.addEventListener('pointercancel',clearShot);
  document.addEventListener('visibilitychange',()=>{if(document.hidden)clearShot()});
  const reset=()=>{++epoch;clearShot();toast.hidden=veil.hidden=true;syncHandles()};
  window.wxdeskDrop=Object.freeze({offerPng,addRow,reset});
})();
