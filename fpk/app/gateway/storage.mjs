// Only the authenticated fnOS owner can select storage. The native process
// owns the control files. Docker receives neither parent folders nor API tokens.
import {
  closeSync, constants as C, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, opendirSync, openSync,
  readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import {join, normalize, isAbsolute} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createExchange} from './exchange.mjs';
import {createFnos,fnosMessage} from './fnos.mjs';

const labels={profile:'微信工作台资料',exchange:'微信工作台收发',backup:'微信工作台备份'};
const keys=Object.keys(labels);
const invalid='请选择本机存储卷中的一个文件夹，或三个互不包含的独立文件夹。不能使用应用目录或符号链接。';
const unavailable='所选目录已变动、权限不足或存储卷不可用。请恢复目录和读写授权后重试。';
const big={bigint:true};
const stat=p=>lstatSync(p,{...big,throwIfNoEntry:false});
const identity=s=>String(s.dev)+':'+String(s.ino);
// Linux device numbers can change after a reboot. Persist the directory inode
// and a randomly generated marker, but issue the container a fresh dev:ino pair.
const marker='.wxdesk-location';
function marked(path,expected){
  const file=join(path,marker);
  const meta=stat(file);
  if(!meta?.isFile()||!own(meta)||meta.size!==36n||meta.nlink!==1n)return false;
  const fd=openSync(file,C.O_RDONLY|C.O_NOFOLLOW|C.O_NONBLOCK);
  try{
    const current=fstatSync(fd,big);
    return identity(meta)===identity(current)&&readFileSync(fd,'utf8')===expected;
  }finally{closeSync(fd)}
}
const overlaps=(a,b)=>a===b||a.startsWith(b+'/')||b.startsWith(a+'/');
const own=s=>s.uid===BigInt(process.getuid());
const privateDir=s=>s?.isDirectory()&&own(s)&&!(s.mode&0o077n);
class Problem extends Error {}
const ensure=(ok,message=unavailable)=>{if(!ok)throw new Problem(message)};
function message(e){
  return e instanceof Problem?e.message:unavailable;
}
function writeAtomic(path,contents){
  const tmp=path+'.'+randomUUID();
  try{
    writeFileSync(tmp,contents,{mode:0o600,flag:'wx',flush:true});
    renameSync(tmp,path);
  }finally{if(stat(tmp))unlinkSync(tmp)}
}
function bind(dir,kind,path){
  const link=join(dir,'mounts',kind);
  const s=stat(link);
  ensure(!s||s.isSymbolicLink());
  if(s && readlinkSync(link)===path)return;
  const tmp=link+'.'+randomUUID();
  symlinkSync(path,tmp);
  try{renameSync(tmp,link)}finally{if(stat(tmp))unlinkSync(tmp)}
}
function localPath(p){
  return /^\/vol[0-9]+\/[^.@/]/.test(p)&&!/^\/vol[0-9]+\/[0-9]+$/.test(p)
    && !p.split('/').some(s=>s.startsWith('@')||s.startsWith('.'));
}
function canonical(p){
  ensure(realpathSync.native(p)===p && stat(p)?.isDirectory(),invalid);
  return stat(p);
}

// Carry handles across operations. On Linux child creation is anchored at the
// opened directory even if another NAS user concurrently renames an ancestor.
function provision(parents,initial,previous,commit){
  const handles=[],created=[],markers=[];
  function pin(path){
    const id=identity(canonical(path));
    const fd=openSync(path,C.O_RDONLY|C.O_DIRECTORY|C.O_NOFOLLOW);
    handles.push(fd);
    const info=fstatSync(fd,big);
    const verify=()=>ensure(id===identity(canonical(path))&&identity(info)===id);
    verify();
    return {fd,id,verify,path,anchor:process.platform==='linux'?'/proc/self/fd/'+fd:path};
  }
  function empty(p){
    const reader=opendirSync(p.anchor);
    try{return reader.readSync()===null}finally{reader.closeSync()}
  }
  const occupied=name=>'「'+name+'」已存在，工作台不会覆盖原资料。请为当前微信选择新的专用文件夹。';
  const permissions='飞牛未允许工作台设置私有子目录权限。请确认存储卷在线，且已授予工作台读写权限。';
  function child(parent,name,reuse=false){
    parent.verify();
    const anchored=join(parent.anchor,name);
    if(!reuse){
      ensure(!stat(anchored),occupied(name));
      mkdirSync(anchored,{mode:0o700});
    }
    const info=stat(anchored);
    ensure(info?.isDirectory()&&own(info)&&info.dev===fstatSync(parent.fd,big).dev,occupied(name));
    if(!reuse)created.push({anchored,id:identity(info),parent});
    const p=pin(join(parent.path,name));
    ensure(p.id===identity(info));
    if(reuse){
      // 0.2.7 could leave exactly the first, app-owned, empty profile
      // directory when a trimacl volume inherited 0705 despite mkdir(0700).
      ensure(name===labels.profile&&previous&&p.id===identity(previous)&&
        info.ctimeNs===previous.ctimeNs&&[0o705n,0o700n].includes(info.mode&0o7777n)&&empty(p),occupied(name));
    }
    parent.verify();p.verify();
    if((info.mode&0o7777n)!==0o700n){
      try{fchmodSync(p.fd,0o700)}catch{throw new Problem(permissions)}
    }
    const after=fstatSync(p.fd,big);
    ensure(own(after)&&(after.mode&0o7777n)===0o700n,permissions);
    if(reuse)ensure(empty(p),occupied(name));
    parent.verify();p.verify();
    return p;
  }
  try{
    // Pin the single authorized parent once. In the three-folder layout,
    // distinct paths must still resolve to three distinct directories.
    const pinned=new Map();
    for(const [path,before] of initial){
      const root=pin(path);
      ensure(root.id===before);
      pinned.set(path,root);
    }
    ensure(new Set([...pinned.values()].map(p=>p.id)).size===pinned.size,invalid);
    const roots=Object.fromEntries(keys.map(k=>[k,pinned.get(parents[k])]));
    // Check every sibling before touching even a recoverable empty directory.
    for(const k of keys){
      const found=stat(join(roots[k].anchor,labels[k]));
      if(k==='profile'&&previous)ensure(found&&identity(found)===identity(previous),occupied(labels[k]));
      else ensure(!found,occupied(labels[k]));
    }
    const children=Object.fromEntries(keys.map(k=>[k,child(roots[k],labels[k],k==='profile'&&!!previous)]));
    const home=child(children.profile,'home');
    child(children.exchange,'收件');child(children.exchange,'待发送');
    const ids={parents:{},markers:{}};
    for(const k of keys){
      roots[k].verify();children[k].verify();
      ids.parents[k]=roots[k].id.split(':')[1];
      ids[k]=children[k].id.split(':')[1];
      const code=randomUUID();
      const fd=openSync(join(children[k].anchor,marker),C.O_WRONLY|C.O_CREAT|C.O_EXCL|C.O_NOFOLLOW,0o600);
      try{
        const info=fstatSync(fd,big);
        ensure(info.isFile()&&own(info)&&info.nlink===1n);
        markers.push({dir:children[k],id:identity(info),code});
        if((info.mode&0o7777n)!==0o600n)fchmodSync(fd,0o600);
        ensure((fstatSync(fd,big).mode&0o7777n)===0o600n,permissions);
        writeFileSync(fd,code);
        fsyncSync(fd);
      }finally{closeSync(fd)}
      ids.markers[k]=code;
    }
    ids.home=home.id.split(':')[1];
    return commit(ids);
  }catch(e){
    // Roll back only our own empty directories. Never remove user content.
    for(const {dir,id,code} of markers){
      try{
        dir.verify();
        const path=join(dir.anchor,marker), s=stat(path);
        if(s?.isFile()&&own(s)&&s.nlink===1n&&identity(s)===id&&
            (s.size===0n||marked(dir.anchor,code)))unlinkSync(path);
      }catch{}
    }
    for(const {parent,anchored,id} of created.reverse()){
      try{parent.verify();const s=stat(anchored);if(s&&identity(s)===id)rmdirSync(anchored)}catch{}
    }
    throw e;
  }finally{
    for(const fd of handles.reverse())closeSync(fd);
  }
}

export function createStorage({dir,target,share,fnos=createFnos(),isLocal=localPath,conflicts=()=>false,reserved=()=>{}}){
  const file=join(dir,'gateway','storage.json');
  const ticket=join(dir,'internal','mounts.ready');
  const legacyName=join(dir,'internal','profile_folder');
  let owner,unavailableMessage='',configured=false,active=null,enabled=false,busy=false,checking=null,timer;
  let onBlocked=()=>{};
  function safe(p){
    return typeof p==='string' && isAbsolute(p)&&p!=='/' && !p.endsWith('/') &&
      normalize(p)===p&&Buffer.byteLength(p)<=1024&&!/[\\\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(p)&&
      isLocal(p)&&![dir,target,share].filter(Boolean).some(x=>overlaps(x,p));
  }
  function selection(parents,single){
    ensure(parents&&typeof parents==='object'&&!Array.isArray(parents)&&
      Object.keys(parents).length===keys.length&&keys.every(k=>Object.hasOwn(parents,k)),invalid);
    if(single)ensure(keys.every(k=>parents[k]===parents.profile),invalid);
    const paths=single?[parents.profile]:keys.map(k=>parents[k]);
    ensure(paths.every(safe)&&paths.every((p,i)=>!paths.slice(i+1).some(q=>overlaps(p,q))),invalid);
    ensure(!paths.some(conflicts),'所选位置已由其他微信使用，请为本账号选择独立的文件夹。');
    return paths;
  }
  async function check(uid,paths){
    try {await fnos.check(uid,paths)}
    catch(e){throw new Problem(fnosMessage(e)||'未获飞牛读写授权或授权已失效。请在应用设置中确认所选文件夹的读写授权。')}
  }
  function saved(){
    const s=stat(file);
    if(!s)return null;
    ensure(s.isFile()&&own(s)&&!(s.mode&0o077n)&&s.nlink===1n&&s.size<32768n);
    const data=JSON.parse(readFileSync(file,'utf8'));
    ensure(data.version===1 && data.uid===owner&&data.ids&&
      (data.layout===undefined||data.layout==='single'));
    return data;
  }
  function verify(data){
    const paths={};
    for(const k of keys){
      ensure(String(canonical(data.parents[k]).ino)===data.ids.parents[k]);
      const path=join(data.parents[k],labels[k]);
      const s=canonical(path);
      ensure(privateDir(s)&&String(s.ino)===data.ids[k]&&marked(path,data.ids.markers[k]));
      paths[k]=path;
    }
    paths.profile=join(paths.profile,'home');
    const home=canonical(paths.profile);
    ensure(own(home)&&String(home.ino)===data.ids.home);
    for(const sub of ['收件','待发送'])canonical(join(paths.exchange,sub));
    return paths;
  }
  // Existing 0.1.0/0.2.0 installs keep their current profile. Moving a live
  // database is never an implicit part of an upgrade.
  function oldLayout(){
    const get=(key,fallback)=>{
      const path=join(dir,'internal',key);
      if(!stat(path))return fallback;
      ensure(stat(path).isFile());
      return readFileSync(path,'utf8').trim();
    };
    const name=get('profile_folder','home'),box=get('exchange_folder','.');
    ensure(/^[一-鿿a-zA-Z0-9_-]{1,48}$/u.test(name)&&
      (box==='.'||/^[一-鿿a-zA-Z0-9_-]{1,48}$/u.test(box)),invalid);
    const profile=join(dir,'profile',name),exchange=join(share,box);
    ensure(own(canonical(profile))&&privateDir(canonical(join(dir,'profile'))));
    canonical(exchange);
    return {profile,exchange};
  }
  function clear(){
    if(stat(ticket))unlinkSync(ticket);
  }
  function block(reason){
    const wasActive=Boolean(active);
    active=null;
    unavailableMessage=reason;
    try{clear()}finally{if(wasActive)onBlocked()}
  }
  function activate(paths){
    const {profile,exchange}=paths;
    const pair=identity(canonical(profile))+' '+identity(canonical(exchange));
    if(!active||active.pair!==pair){
      clear();
      const handler=createExchange(exchange);
      bind(dir,'profile',profile);
      bind(dir,'exchange',exchange);
      active={pair,handler};
    }
    // The container independently checks both mounted inodes before /init.
    writeAtomic(ticket,Math.floor(Date.now()/1000)+' '+pair+'\n');
    unavailableMessage='';
  }
  async function validate(){
    try{
      const data=saved();
      if(data){
        const paths=selection(data.parents,data.layout==='single');
        await check(owner,paths);
        if(enabled)activate(verify(data));
      }else if(configured&&enabled){
        ensure(stat(legacyName)||stat(join(dir,'profile/home')));
        activate(oldLayout());
      }
    }catch(e){block(message(e))}
  }
  async function refresh(){
    if(!enabled||!configured||busy)return;
    checking??=validate().finally(()=>{checking=null});
    await checking;
  }
  function start(uid,blocked){
    ensure(privateDir(canonical(join(dir,'mounts'))));
    enabled=true;owner=uid;onBlocked=blocked;
    clear();
    configured=!!(stat(file)||stat(legacyName)||stat(join(dir,'profile/home'))||stat(join(dir,'profile/.active')));
    if(configured){
      unavailableMessage='正在核对目录和飞牛授权，请稍后重试。';
      void refresh().catch(()=>{});
    }
    timer=setInterval(()=>{void refresh().catch(()=>{})},15000);
    timer.unref();
  }
  async function configure(uid,data,stillValid){
    ensure(enabled&&!configured&&!busy,'目录已设定或正在保存，请刷新工作台。');
    ensure(data&&typeof data==='object'&&!Array.isArray(data),invalid);
    const single=Object.hasOwn(data,'root');
    if(single)ensure(Object.keys(data).length===1,invalid);
    // Snapshot the request before awaiting ACLs. Keep the existing parents
    // shape for mount verification and cross-account reservations on reboot.
    const parents=single?Object.fromEntries(keys.map(k=>[k,data.root])):{...data};
    const paths=selection(parents,single);
    busy=true;
    try{
      const initial=new Map(paths.map(p=>[p,identity(canonical(p))]));
      const previous=stat(join(parents.profile,labels.profile));
      await check(uid,paths);
      ensure(stillValid()&&enabled,'工作台已锁定，请重新解锁。');
      ensure(!stat(file),'目录已经保存，请刷新。');
      selection(parents,single); // Recheck reservations after the async ACL check.
      const destination=provision(parents,initial,previous,ids=>{
        const record={version:1,uid,parents,ids,...(single?{layout:'single'}:{})};
        const locations=verify(record);
        writeAtomic(file,JSON.stringify(record));
        reserved(paths);
        return locations;
      });
      owner=uid;
      configured=true;
      activate(destination);
    }catch(e){
      if(configured)block(message(e));
      throw new Problem(message(e));
    }finally{busy=false}
  }
  return {
    start,refresh,configure,
    stop(){enabled=false;clearInterval(timer);active=null;clear()},
    get available(){return Boolean(active)},
    get exchange(){return active?.handler},
    get status(){return {storageRequired:!configured,storageError:unavailableMessage}},
    async folders(){
      if(configured)return {configured:true,folders:[]};
      try{return {configured:false,folders:(await fnos.folders()).filter(p=>safe(p)&&!conflicts(p))}}
      catch(e){throw new Problem(fnosMessage(e)||'读取授权目录失败，请检查工作台运行状态并刷新。')}
    },
  };
}
export function storageMessage(e){return message(e)}
