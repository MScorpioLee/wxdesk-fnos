// fnOS authenticates the user before forwarding to the private Unix socket.
// No third-party packages. This service does not parse chat content or store downloads.
import http from 'node:http';
import {lanChecks, restoreNativePort} from './lan.mjs';
import {isImageSource} from './environment.mjs';
import { privateV4 } from './forwarding.mjs';
export {privateV4};
import { randomBytes, timingSafeEqual, scrypt } from 'node:crypto';
import { promisify } from 'node:util';
import { readFile, writeFile } from 'node:fs/promises';
import { lstatSync } from 'node:fs';
import { createDAV } from './dav.mjs';
import { createExchange } from './exchange.mjs';
import { createFileRelay, clipboardBody } from './clipboard.mjs';
import { createOpener, openBody } from './open.mjs';
import { createDevices, deviceOrigin, DeviceError } from './devices.mjs';
import { storageMessage } from './storage.mjs';
import { join } from 'node:path';

const base='/app/wxdesk/', stream=base+'stream/', api=base+'api/';
const derive=promisify(scrypt);
const scryptOptions={N:131072,r:8,p:1,maxmem:192*1024*1024};
const staticFiles=new Map([['','index.html'],['style.css','style.css'],['ui.js','ui.js'],['display.js','display.js'],['drag.js','drag.js'],['drag.css','drag.css'],['storage.js','storage.js'],['environment.js','environment.js'],['profiles.js','profiles.js'],['picker.js','picker.js']]);
const types={'index.html':'text/html; charset=utf-8','ui.js':'text/javascript; charset=utf-8','display.js':'text/javascript; charset=utf-8','drag.js':'text/javascript; charset=utf-8','drag.css':'text/css; charset=utf-8','storage.js':'text/javascript; charset=utf-8','environment.js':'text/javascript; charset=utf-8','profiles.js':'text/javascript; charset=utf-8','picker.js':'text/javascript; charset=utf-8','style.css':'text/css; charset=utf-8'};
const lanError='仅在确认来源为局域网时允许 HTTP。请通过 HTTPS 登录飞牛后重新打开。';
const originError='工作台地址与飞牛转发的协议、主机或端口不一致。请关闭工作台，从同一个飞牛 HTTPS 地址重新打开。';
const security={
  'Cache-Control':'private, no-store, max-age=0',
  'Referrer-Policy':'same-origin','X-Frame-Options':'SAMEORIGIN','X-Content-Type-Options':'nosniff',
  'Permissions-Policy':'microphone=(), camera=(), geolocation=(), payment=()'
};
const policy="default-src 'none'; frame-ancestors 'self'; frame-src 'self'; connect-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; form-action 'none'; base-uri 'none'";
const json=(res,status,data,headers={})=>{
  res.writeHead(status,{...security,'Content-Type':'application/json; charset=utf-8',...headers});
  res.end(JSON.stringify(data));
};
const fail=(res,status,error)=>json(res,status,{error});
const validUid=v=>typeof v==='string' && /^[0-9]{1,10}$/.test(v);
const safeEqual=(a,b)=>a.length===b.length && timingSafeEqual(a,b);
function hostName(h){
  if(!h || /[\s\\@/?#,]/.test(h))return '';
  try{return new URL('http://'+h).hostname}catch{return ''}
}
// The browser must actually use a private literal address and every source
// address reported by the system proxy must be RFC1918. Unknown is not LAN.
export function allowLanHttp(h){
  if(!privateV4(hostName(h.host)))return false;
  if(h['x-forwarded-host'] && !privateV4(hostName(h['x-forwarded-host'])))return false;
  if(h.forwarded || h['cf-connecting-ip'] || h['true-client-ip'])return false;
  const peers=[h['x-real-ip'],h['x-forwarded-for']].filter(Boolean).flatMap(v=>v.split(','));
  return peers.length>0 && peers.every(privateV4);
}
function protocol(h){
  const scheme=h['x-forwarded-proto'];
  if(scheme && !['http','https'].includes(scheme))return 'invalid';
  if(h.origin){
    if(!['https://'+h.host,'http://'+h.host].includes(h.origin))return 'invalid';
    if(scheme && !h.origin.startsWith(scheme+'://'))return 'invalid';
    return h.origin.split(':')[0];
  }
  if(scheme)return scheme;
  if(h.referer?.startsWith('http://'+h.host+'/'))return 'http';
  if(h.referer?.startsWith('https://'+h.host+'/'))return 'https';
  return '';
}
async function parseBody(req,decode=JSON.parse){
  let data='',n=0;
  req.setEncoding('utf8');
  for await (const chunk of req){
    n+=Buffer.byteLength(chunk);
    if(n>4096)throw Error('invalid body');
    data+=chunk;
  }
  const obj=decode(data);
  if(!obj || typeof obj!=='object' || Array.isArray(obj))throw Error('invalid body');
  return obj;
}
// The private desktop accepts controller credentials. Expose its web client
// and reconnect probes, never its session admin or file management routes.
function streamPath(raw,upgrade=false){
  if(!raw.startsWith(stream))return false;
  const path=raw.slice(stream.length).split('?')[0];
  if(/^api\/websockets\/?$/.test(path))return !raw.includes('?');
  if(upgrade)return false;
  if(/^api\/(?:status|health)\/?$/.test(path))return !raw.includes('?');
  if(!path)return true;
  return !/^api(?:\/|$)/i.test(path)&&path.split('/').every(p=>/^[A-Za-z0-9_@.-]+$/.test(p)&&p!=='.'&&p!=='..');
}
const safeHeaders=(from,names)=>Object.fromEntries(names.filter(k=>typeof from[k]==='string').map(k=>[k,from[k]]));
// The TCP listener is a separate trust boundary. A network client can never
// supply fnOS identity. Only the system Unix socket may use these headers.
const forward=Symbol('forwardClient');
export function forwardHeaders(h,peer,local,mode,port){
  for(const key of Object.keys(h))if(key.startsWith('x-trim-'))delete h[key];
  h[forward]=true;
  if(!hostName(h.host))return false;
  // The destination of the accepted TCP connection determines which
  // policy applies. Never infer proxy trust from a client-controlled header.
  if(mode==='auto')mode=local==='127.0.0.1'?'proxy':'lan';
  if(mode==='proxy'){
    // The same-host TLS terminator must overwrite the scheme, never append it.
    return peer==='127.0.0.1' && local==='127.0.0.1' &&
      h['x-forwarded-proto']==='https' && protocol(h)==='https';
  }
  if(mode!=='lan' || !privateV4(peer) || !privateV4(local) || h.host!==local+':'+port)return false;
  if(['forwarded','x-forwarded-for','x-real-ip','x-forwarded-host','x-forwarded-proto',
      'cf-connecting-ip','true-client-ip','via'].some(key=>key in h))return false;
  h['x-forwarded-proto']='http';
  h['x-real-ip']=peer;
  return protocol(h)==='http' && allowLanHttp(h);
}
export async function createGateway({stateDir,storage:defaultStorage,environment:defaultEnvironment,upstreamSocket,profiles,shareRoot,exchangeFolder='.',upstreamPort=3000,
    internalPassword,lifetimeMs=30*60*1000,forwardMode='off',forwardPort=18790,forwardIP,forwardAddresses=()=>[]}){
  if(!['off','proxy','lan','auto'].includes(forwardMode)||!Number.isInteger(forwardPort)||forwardPort<1024||forwardPort>65535)
    throw Error('Invalid forwarding settings');
  if(!internalPassword || internalPassword.length<32)throw Error('missing service key');
  const lan=lanChecks(()=>forwardMode==='auto'?forwardAddresses():[],forwardPort,base);
  const httpOK=h=>allowLanHttp(h)||(!h[forward]&&lan.verified(h));
  const fixedExchange=shareRoot?createExchange(shareRoot,exchangeFolder):null;
  const relay=createFileRelay();
  const opener=createOpener(relay);
  // Production connects to a single private socket. The loopback option supports the
  // standalone test harness only. Never use it as a fallback for a missing socket.
  const primary=profiles?.items.get('1')??{id:'1',name:'微信 1',storage:defaultStorage,environment:defaultEnvironment,upstreamSocket,internalPassword};
  const available=desk=>!desk.storage||desk.storage.available;
  const target=desk=>desk.upstreamSocket?{socketPath:desk.upstreamSocket}:{host:'127.0.0.1',port:upstreamPort};
  function hasTransport(desk){
    if(!available(desk))return false;
    if(!desk.upstreamSocket)return !profiles;
    try{
      const st=lstatSync(desk.upstreamSocket);
      return st.isSocket()&&st.uid===process.getuid();
    }catch{return false}
  }
  function publicProfiles(){
    return [...profiles.items.values()].map(desk=>{
      const {id,name,storage,environment}=desk;
      const phase=environment?.phase;
      const state=storage.status.storageRequired?'unconfigured':!available(desk)||phase==='error'?'error':
        hasTransport(desk)&&(desk.online!==false||environment?.memoryBytes!==undefined)?'online':
        phase==='starting'?'starting':phase&&phase!=='idle'?'installing':'idle';
      return {id,name,state,memoryBytes:environment?.memoryBytes,backgroundSample:environment?.backgroundSample,
        ...(state==='online'?{streaming:Boolean(desk.streams)}:{})};
    });
  }
  let account;
  const ownerFile=join(stateDir,'owner.json');
  try{
    account=JSON.parse(await readFile(ownerFile,'utf8'));
    if(!validUid(account?.uid)||!/^[0-9a-f]{32}$/.test(account.salt)||!/^[0-9a-f]{64}$/.test(account.hash))throw Error('invalid account');
  }catch(e){ if(e.code!=='ENOENT')throw e; }
  const devices=createDevices(stateDir,()=>account);
  const resolveDesk=id=>id==='1'?primary:profiles?.items.get(id);
  const deskAvailable=id=>{const item=resolveDesk(id);return !!item&&available(item)};
  const resources=new Map();
  for(const [path,file] of staticFiles)resources.set(base+path,await readFile(new URL('./site/'+file,import.meta.url)));
  const authorization=desk=>'Basic '+Buffer.from('wxdesk:'+desk.internalPassword).toString('base64');
  let busy=false,generation=0;
  // One scrypt operation at a time. A failed VPN login must never lock
  // the administrator out of the fnOS desktop.
  const ownerLimit={failures:0,retryAt:0},lanLimit={failures:0,retryAt:0};
  const sessions=new Map();
  const dav=createDAV(opener,s=>sessions.get(s.token)===s&&!s.controller.signal.aborted&&
    Date.now()<s.expiresAt&&Date.now()-s.touched<=100000&&available(s.desk));
  let invitation;
  function endInvitation(state){
    if(!invitation)return;
    invitation.owner.pairState=state;
    invitation=undefined;
  }
  function closeOne(session){
    if(!sessions.delete(session.token))return;
    if(invitation?.owner===session)endInvitation('expired');
    opener.release(session);
    session.controller.abort();
    for(const c of session.connections)c.destroy();
    session.connections.clear();
  }
  const closeAll=()=>{
    ++generation;
    lan.clear();
    devices.clear();
    for(const s of sessions.values())closeOne(s);
  };
  function startDesk(desk){
    desk.storage?.start(account?.uid,()=>{
      devices.clear(desk.id);
      for(const s of sessions.values())if(s.desk===desk)closeOne(s);
    });
  }
  for(const desk of profiles?.items.values()??[primary])startDesk(desk);
  function track(s,c){
    s.connections.add(c);
    c.once('close',()=>s.connections.delete(c));
    return c;
  }
  function expire(){
    lan.expire();
    const now=Date.now();
    for(const s of sessions.values())if(now>=s.expiresAt||now-s.touched>100000)closeOne(s);
    if(invitation&&now>=invitation.expiresAt)endInvitation('expired');
  }
  const clock=setInterval(expire,3000);
  clock.unref();
  function allowed(h){
    if(h[forward])return forwardMode!=='off';
    return validUid(h['x-trim-userid'])&&h['x-trim-isadmin']==='true'&&
      (!account||account.uid===h['x-trim-userid']);
  }
  const cookieName=(proto,paired)=>(proto==='https'?'__Secure-wxdesk':'wxdesk_lan')+(paired?'_paired':'');
  function currentSession(h){
    if(!account||!allowed(h)||!h.cookie)return;
    const proto=protocol(h);
    if(proto==='invalid')return;
    const paired=Boolean(h[forward]);
    const cookies=h.cookie.split(';').map(x=>x.trim());
    // Some fnOS same-origin GETs omit both Origin and the scheme.
    for(const scheme of proto?[proto]:['https','http']){
      const prefix=cookieName(scheme,paired)+'=';
      const input=cookies.filter(x=>x.startsWith(prefix));
      if(input.length!==1)continue;
      const s=sessions.get(input[0].slice(prefix.length));
      if(!s||s.host!==h.host||s.proto!==scheme||s.forwardClient!==paired)continue;
      if(scheme==='http'&&!httpOK(h))return;
      if(Date.now()>=s.expiresAt||Date.now()-s.touched>100000){closeOne(s);return}
      return s;
    }
  }
  function sendCookie(res,session,body){
    const {name,token,proto}=session;
    return json(res,200,body,{'Set-Cookie':name+'='+token+'; Path='+base+
      '; HttpOnly; SameSite=Strict'+(proto==='https'?'; Secure':'')});
  }
  function grant(res,h,proto,desk=primary,expiresAt=Date.now()+lifetimeMs,deviceId,body={ok:true}){
    const previous=currentSession(h);
    if(previous)closeOne(previous);
    if(deviceId){
      const active=[...sessions.values()].filter(s=>s.deviceId===deviceId);
      if(active.length>=8)closeOne(active[0]);
    }
    const token=randomBytes(32).toString('base64url');
    const forwardClient=Boolean(h[forward]);
    const name=cookieName(proto,forwardClient);
    const session={token,name,host:h.host,proto,forwardClient,controller:new AbortController(),
      desk,deviceId,connections:new Set(),pairState:'none',expiresAt,touched:Date.now()};
    sessions.set(token,session);
    return sendCookie(res,session,body);
  }
  function upstream(req,desk,ws=false){
    const headers={
      ...safeHeaders(req.headers,['accept','accept-language','content-type','content-length','range','if-range',
        'user-agent','content-range','upload-offset','upload-length','upload-metadata','tus-resumable',
        'x-file-name','x-file-size','x-file-path','x-upload-id','x-file-offset','x-file-type']),
      host:'127.0.0.1:'+upstreamPort,authorization:authorization(desk)
    };
    if(ws)Object.assign(headers,{upgrade:'websocket',connection:'Upgrade',origin:'http://127.0.0.1:'+upstreamPort},
      safeHeaders(req.headers,['sec-websocket-key','sec-websocket-version','sec-websocket-protocol','sec-websocket-extensions']));
    return http.request({...target(desk),agent:false,path:req.url,method:req.method,headers});
  }
  const ready=desk=>new Promise(resolve=>{
    if(!hasTransport(desk))return resolve(false);
    const probe=http.get({...target(desk),agent:false,path:stream,headers:{host:'127.0.0.1:'+upstreamPort,authorization:authorization(desk)},timeout:2000},up=>{
      up.resume();resolve(up.statusCode===200);
    });
    probe.on('timeout',()=>probe.destroy()).on('error',()=>resolve(false));
  });
  async function handle(req,res){
    const {headers:h,method,url}=req;
    if(!h[forward]&&url==='/healthz'&&method==='GET')return json(res,200,{ok:true,mode:upstreamSocket?'native':'standalone'});
    if(!allowed(h))return fail(res,403,'仅已绑定的飞牛管理员可以访问。首次使用需以管理员身份打开。');
    if(h['sec-fetch-site']==='cross-site')return fail(res,403,'请从飞牛桌面打开应用。');
    const candidate=!h[forward]&&lan.candidate(h);
    const shell=method==='GET'&&(url===api+'status'||resources.has(url.split('?')[0])||url===base.slice(0,-1));
    const local=httpOK(h);
    if(h['x-forwarded-proto']==='http'&&!local&&!(candidate&&shell))
      return fail(res,403,lanError);
    if(method==='GET'&&(url===base.slice(0,-1)||(h[forward]&&url==='/'))){
      res.writeHead(302,{Location:base,...security});return res.end();
    }
    if(method==='GET'&&resources.has(url.split('?')[0])){
      const path=url.split('?')[0];
      const shellPolicy=candidate?policy.replace("connect-src 'self'", "connect-src 'self' http://"+candidate+':'+forwardPort+api+'lan-probe'):policy;
      res.writeHead(200,{...security,'Content-Security-Policy':shellPolicy,'Content-Type':types[staticFiles.get(path.slice(base.length))]});
      return res.end(resources.get(path));
    }
    const proto=protocol(h);
    const lanPassword=Boolean(h[forward]&&proto==='http'&&local&&account&&
      privateV4(req.socket.remoteAddress)&&privateV4(req.socket.localAddress)&&
      h.host===req.socket.localAddress+':'+forwardPort&&available(primary));
    if(method==='GET'&&url===api+'status'&&candidate&&!local&&(proto==='http'||!proto)){
      const check=lan.issue(h);
      if(!check)return fail(res,429,'内网验证请求过多，请稍后重试。');
      return json(res,200,{setup:false,unlocked:false,allowHttp:false,forwardClient:false,
        lanCheck:check.challenge,forwardPort},{'Set-Cookie':check.cookie});
    }
    if(proto==='invalid')return fail(res,403,originError);
    if(proto==='http'&&!local)return fail(res,403,lanError);
    // forwardHeaders has already required a loopback TLS terminator and a
    // matching Origin whenever present. POST routes also require Origin.
    const deviceAuth=h[forward]&&proto==='https'&&deviceOrigin('https://'+h.host);
    if(url.startsWith(base+'dav/')){
      if(!deviceAuth||h['sec-fetch-site']||h.origin)return fail(res,403,'仅支持已授权设备的 HTTPS 附件盘。');
      return dav.handle(req,res);
    }
    const active=currentSession(h);
    const desk=active?.desk??primary;
    const {storage,environment}=desk;
    if(method==='GET'&&url===api+'devices'){
      if(!active||h[forward])return fail(res,403,'请从飞牛桌面管理受信任设备。');
      return json(res,200,{devices:devices.list(desk.id)});
    }
    if(method==='GET'&&url===api+'profiles'){
      if(!profiles||!active||h[forward])return fail(res,403,'请从飞牛桌面管理微信账号。');
      return json(res,200,{profiles:publicProfiles()});
    }
    if(method==='GET'&&url===api+'status'){
      if(storage?.status.storageError&&currentSession(h)&&!h[forward])await storage.refresh();
      const session=currentSession(h);
      if(session)session.touched=Date.now();
      const online=Boolean(session)&&await ready(desk);
      if(session)desk.online=online;
      expire();
      const unlocked=Boolean(session)&&currentSession(h)===session;
      return json(res,200,{...(unlocked&&storage&&!h[forward]?storage.status:{}),
        ...(unlocked&&profiles?{profileId:desk.id,profileName:desk.name,...(!h[forward]?{profiles:publicProfiles()}:{})}:{}),
        ...(unlocked&&available(desk)&&environment?{environment:environment.status(online)}:{}),
        ...(unlocked?{sessionCount:sessions.size,...(!h[forward]?{pairState:session.pairState}:{})}:{}),
        ...(lanPassword?{lanPassword:true}:{}),
        ...(deviceAuth?{deviceAuth:true}:{}),
        setup:!h[forward]&&!account,allowHttp:(!h[forward]||h['x-forwarded-proto']==='http')&&local,
        forwardClient:Boolean(h[forward]),forwardMode,forwardPort:forwardMode==='off'?0:forwardPort,
        unlocked,expiresAt:unlocked?session.expiresAt:0,ready:unlocked&&online});
    }
    if(url===api+'storage'){
      const current=currentSession(h);
      if(!storage||h[forward]||!current)return fail(res,403,'请在飞牛桌面使用已绑定的管理员账号解锁后设置目录。');
      const stillValid=()=>currentSession(h)===current&&!req.aborted&&!res.destroyed;
      try{
        if(method==='GET'){
          const listing=await storage.folders();
          if(!stillValid())return fail(res,401,'请重新解锁。');
          return json(res,200,listing);
        }
        if(method!=='POST'||!h.origin||!proto||h['x-wxdesk']!=='1'||!/^application\/json(?:\s*;|$)/i.test(h['content-type']||''))
          return fail(res,403,'请求来源无效。');
        let body;
        try{body=await parseBody(req)}catch{return fail(res,400,'目录参数无效。')}
        if(!stillValid())return fail(res,401,'请重新解锁。');
        await storage.configure(account.uid,body,stillValid);
        return json(res,200,{ok:true});
      }catch(e){return fail(res,409,storageMessage(e))}
    }
    if(url===api+'files'||url.startsWith(api+'files/')){
      const current=currentSession(h);
      if(!current)return fail(res,401,'请重新解锁。');
      const exchange=storage?storage.exchange:fixedExchange;
      if(!exchange)return fail(res,503,'请在飞牛工作台完成目录设置并确认授权。');
      if(method!=='GET' && (method!=='POST'||!h.origin||!proto||h['x-wxdesk']!=='1'||
          h['content-type']!=='application/octet-stream'))return fail(res,403,'文件请求来源无效。');
      return exchange(req,res,{isActive:()=>currentSession(h)===current,signal:current.controller.signal});
    }
    if(url.startsWith(api)){
      if(method!=='POST'||!h.origin||!proto||h['x-wxdesk']!=='1'||!/^application\/json(?:\s*;|$)/i.test(h['content-type']||''))
        return fail(res,403,'请求来源无效，请在飞牛窗口内重试。');
      const copiedFile=url===api+'clipboard/file',openPoll=url===api+'open/poll',openFile=url===api+'open/file';
      const attachment=copiedFile||openPoll||openFile;
      if(attachment&&!active)return fail(res,401,'请重新解锁。');
      if(attachment&&('content-encoding' in h||req.headersDistinct?.['content-type']?.length>1||
          !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(h['content-type'])))
        return fail(res,400,'请求格式错误。');
      const epoch=generation;
      let body;
      try{body=await parseBody(req,copiedFile?clipboardBody:attachment?openBody:JSON.parse)}catch{return fail(res,400,'请求格式错误。')}
      const trustedLogin=url===api+'device-challenge'||url===api+'device-login';
      if(epoch!==generation)return fail(res,trustedLogin?409:401,'工作台已锁定，请重试。');
      const session=currentSession(h);
      if(url===api+'open/mount'){
        if(!active||active!==session||!deviceAuth||!available(desk)||Object.keys(body).length||
            'content-encoding' in h)return fail(res,403,'仅允许在已连接的 HTTPS 客户端挂载。');
        const ticket=dav.issue(session);
        return ticket?json(res,200,ticket):fail(res,429,'请稍后重试。');
      }
      if(attachment){
        if(session!==active)return fail(res,401,'请重新解锁。');
        if(!available(desk)||(!storage&&!fixedExchange))return fail(res,503,'文件暂不可用。');
        const access={
          signal:session.controller.signal,isActive:()=>currentSession(h)===session&&available(desk),
          fail:status=>fail(res,status,'无法取回文件，请重新操作。')
        };
        if(copiedFile)return relay(res,desk,body,access);
        if(openFile?!body.id:!body.nonce)return fail(res,400,'请求格式错误。');
        if(openFile)return opener.file(res,session,body.id,access);
        return opener.poll(res,session,body.nonce,{
          ...access,reply:event=>event?json(res,200,event):res.writeHead(204,security).end()
        });
      }
      if(trustedLogin){
        if(!deviceAuth)return fail(res,403,'受信任设备仅支持 HTTPS 转发地址。');
        if(url===api+'device-challenge'){
          if(Object.keys(body).length!==1)return fail(res,400,'设备请求格式无效。');
          return json(res,200,{nonce:devices.challenge(h.origin,body.id)});
        }
        if(Object.keys(body).length!==4)return fail(res,400,'设备请求格式无效。');
        const selected=resolveDesk(devices.login(h.origin,body,deskAvailable));
        const {id}=body;
        const renewed=session?.deviceId===id&&session?.desk===selected;
        const result={ok:true,trusted:true,id,renewed};
        if(renewed){
          session.touched=Date.now();
          session.expiresAt=session.touched+lifetimeMs;
          return sendCookie(res,session,result);
        }
        return grant(res,h,proto,selected,undefined,id,result);
      }
      if(url===api+'devices/revoke'){
        if(!session||h[forward])return fail(res,403,'请从飞牛桌面管理受信任设备。');
        if(Object.keys(body).length!==1)return fail(res,400,'设备请求格式无效。');
        devices.revoke(session.desk.id,body.id);
        for(const s of sessions.values())if(s.deviceId===body.id)closeOne(s);
        return json(res,200,{ok:true});
      }
      if(url===api+'profiles'||url===api+'profiles/select'){
        if(!profiles||h[forward]||!session)return fail(res,403,'请从飞牛桌面管理微信账号。');
        if(Object.keys(body).length!==1)return fail(res,400,'账号参数无效。');
        let selected;
        if(url===api+'profiles'){
          try{selected=profiles.add(body.name);startDesk(selected)}
          catch{return fail(res,409,'添加失败，请确认名称不重复、长度在 1 到 20 个字符之间，并检查 NAS 存储空间。')}
        }else selected=profiles.items.get(body.id);
        if(!selected)return fail(res,404,'微信账号不存在，请刷新后重试。');
        // Rotate only this browser's credential. Close its old streams,
        // uploads and invitation without stopping the other desktop.
        return grant(res,h,proto,selected,session.expiresAt);
      }
      if(url===api+'environment'){
        if(h[forward]||!session)return fail(res,403,'请在飞牛桌面解锁后安装微信环境。');
        const source=Object.hasOwn(body,'source')?body.source:'auto';
        if(!isImageSource(source)||Object.keys(body).some(key=>key!=='source'))
          return fail(res,400,'请选择工作台提供的下载线路。');
        if(!available(desk))return fail(res,409,'请先完成存储设置。');
        if(!environment||!environment.install(source))return fail(res,409,'请刷新查看当前安装进度。');
        return json(res,202,{ok:true});
      }
      if(url===api+'pair'){
        if(h[forward]||forwardMode==='off'||!session||!available(desk))return fail(res,403,'仅限已解锁的飞牛工作台生成配对码。');
        if(Object.keys(body).some(k=>k!=='trusted'||typeof body[k]!=='boolean'))return fail(res,400,'配对参数无效。');
        const trusted=body.trusted===true;
        if(trusted&&(proto!=='https'||forwardMode==='lan'))return fail(res,403,'请在飞牛 HTTPS 桌面签发受信任设备配对码。');
        if(session.expiresAt-Date.now()<120000)return fail(res,409,'会话即将结束，请锁定后重新解锁，再生成配对码。');
        const code=randomBytes(12).toString('base64url');
        const expiresAt=Date.now()+120000;
        session.touched=Date.now();
        endInvitation('expired');
        session.pairState='pending';
        invitation={owner:session,code,expiresAt,attempts:0,trusted};
        // Only the bound owner receives addresses, never the public status endpoint.
        const ips=trusted?[]:forwardMode==='auto'?forwardAddresses():forwardMode==='lan'?[forwardIP]:[];
        const preferred=hostName(h.host);
        const addresses=[...new Set(ips.filter(privateV4))]
          .sort((a,b)=>Number(b===preferred)-Number(a===preferred))
          .map(ip=>'http://'+ip+':'+forwardPort+base);
        return json(res,200,{ok:true,code,expiresAt,address:addresses[0],addresses,...(trusted?{trusted:true}:{})});
      }
      if(url===api+'redeem'){
        expire();
        const code=body?.code;
        if(!h[forward]||!invitation||!available(invitation.owner.desk)||!account||
            typeof code!=='string'||!/^[-_a-zA-Z0-9]{16}$/.test(code)||!safeEqual(Buffer.from(code),Buffer.from(invitation.code))){
          if(h[forward]&&invitation&&++invitation.attempts>=8)endInvitation('expired');
          return fail(res,403,'配对码无效或已过期，请在飞牛工作台重新获取。');
        }
        // The issuer, never the redeeming client, sets the code's authority.
        // Extra keys on an ordinary code cannot upgrade its session.
        const selected=invitation.owner.desk;
        if(invitation.trusted){
          if(!deviceAuth)return fail(res,403,'请使用 HTTPS 转发地址绑定受信任设备。');
          if(Object.keys(body).length!==3)return fail(res,400,'请使用支持设备授权的客户端完成配对。');
          const id=devices.enroll(selected.id,h.origin,body);
          endInvitation('used');
          return grant(res,h,proto,selected,undefined,id,{ok:true,trusted:true,id});
        }
        endInvitation('used');
        return grant(res,h,proto,selected);
      }
      if(url===api+'lock'||url===api+'lock-all'){
        if(!session)return fail(res,401,'当前会话已锁定。');
        const name=session.name;
        if(url===api+'lock-all'){
          if(h[forward])return fail(res,403,'仅可在飞牛桌面锁定全部会话。');
          try{devices.pauseAll()}finally{closeAll()}
        }else closeOne(session);
        return json(res,200,{ok:true},{'Set-Cookie':name+'=; Path='+base+'; HttpOnly; SameSite=Strict; Max-Age=0'+(proto==='https'?'; Secure':'')});
      }
      const direct=url===api+'lan-unlock';
      if(direct&&!lanPassword)return fail(res,403,'仅限已完成设置的工作台通过可信内网或 OpenVPN 直连。');
      if(!direct&&h[forward])return fail(res,403,'请在飞牛桌面完成绑定和解锁。');
      if(!direct&&![api+'setup',api+'unlock'].includes(url))return fail(res,404,'接口不存在。');
      if(direct&&Object.keys(body).length!==1)return fail(res,400,'请输入工作台密码。');
      if((url===api+'setup')===Boolean(account))return fail(res,409,'绑定状态已变化，请刷新。');
      const limit=direct?lanLimit:ownerLimit;
      if(busy||limit.retryAt>Date.now())return fail(res,429,'请稍后再试。连续输错密码会暂时锁定解锁功能。');
      const pw=body.password;
      if(typeof pw!=='string'||[...pw].length<6||[...pw].length>128 ||
        [/[a-z]/i,/\d/,/[^a-z\d]/i].filter(r=>r.test(pw)).length<2)return fail(res,400,'请使用 6–128 个字符，至少包含字母、数字和其他字符中的两类。');
      busy=true;
      try{
        const salt=account?.salt||randomBytes(16).toString('hex');
        const hash=await derive(pw,Buffer.from(salt,'hex'),32,scryptOptions);
        if(account){
          if(!safeEqual(Buffer.from(account.hash,'hex'),hash)){
            if(++limit.failures>=5)limit.retryAt=Date.now()+Math.min(600000,30000*2**(limit.failures-5));
            return fail(res,401,'密码错误，请重试。');
          }
        }else{
          const owner={uid:h['x-trim-userid'],salt,hash:hash.toString('hex')};
          await writeFile(ownerFile,JSON.stringify(owner),{mode:0o600,flag:'wx',flush:true});
          account=owner;
        }
        limit.failures=limit.retryAt=0;
        if(epoch!==generation)return fail(res,401,'工作台已锁定，请重新解锁。');
        if(direct&&!available(primary))return fail(res,409,'请在飞牛上检查微信 1 的存储位置。');
        return grant(res,h,proto);
      }finally{busy=false}
    }
    if(!streamPath(url))return fail(res,404,'页面不存在。');
    const session=currentSession(h);
    if(!session)return fail(res,401,'请重新解锁。');
    if(!hasTransport(desk))return fail(res,503,'微信桌面正在启动，工作台文件功能仍可使用。');
    if(!['GET','HEAD'].includes(method))return fail(res,403,'仅允许读取桌面资源。');
    if(h['service-worker']==='script')return fail(res,403,'本应用不注册离线缓存。');
    const out=track(session,upstream(req,desk));
    out.on('response',up=>{
      const headers=safeHeaders(up.headers,['content-type','content-length','content-disposition','content-range','content-encoding','accept-ranges','etag','last-modified','upload-offset','tus-resumable','cross-origin-opener-policy','cross-origin-embedder-policy','cross-origin-resource-policy']);
      if(up.headers.location?.startsWith(stream))headers.location=up.headers.location;
      res.writeHead(up.statusCode,{...headers,...security,'Content-Security-Policy':"frame-ancestors 'self'; base-uri 'self'; object-src 'none'; form-action 'self'"});
      up.on('error',()=>res.destroy());up.pipe(res);
    });
    out.on('error',()=>{if(!res.headersSent)fail(res,502,'微信服务暂时不可用。');else res.destroy()});
    res.on('close',()=>out.destroy());
    req.pipe(out);
  }
  function listener(tcp){
    const accept=req=>{
      if(!tcp){
        const h=req.headers;
        const local=forwardMode==='auto'&&allowed(h)&&allowLanHttp(h);
        restoreNativePort(h,local?forwardAddresses():[]);
        return true;
      }
      return forwardHeaders(req.headers,req.socket.remoteAddress,req.socket.localAddress,forwardMode,forwardPort);
    };
    const server=http.createServer({requestTimeout:600000,headersTimeout:15000},(req,res)=>{
      if(tcp&&forwardMode==='auto'&&req.url===api+'lan-probe'&&req.method==='POST'){
        if(req.headers['content-type']!=='text/plain')return fail(res,403,lanError);
        parseBody(req).then(body=>{
          if(!lan.prove(req,body.challenge))return fail(res,403,lanError);
          return json(res,200,{ok:true},{'Access-Control-Allow-Origin':req.headers.origin,'Vary':'Origin'});
        }).catch(()=>fail(res,400,lanError));
        return;
      }
      if(!accept(req))return fail(res,403,privateV4(req.socket.localAddress)?'请使用飞牛的局域网地址直连。':'转发服务要求同机 HTTPS 反向代理。');
      handle(req,res).catch(error=>{
        if(res.headersSent)res.destroy();
        else if(error instanceof DeviceError)fail(res,error.status,error.message);
        else fail(res,500,'工作台暂时不可用，请检查应用私有目录权限和剩余空间。');
      });
    });
    server.on('upgrade',(req,client,head)=>{
      const h=req.headers;
      const session=accept(req)&&currentSession(h);
      if(!session||req.method!=='GET'||!streamPath(req.url,true)||!h.origin||!hasTransport(session.desk)||h['sec-fetch-site']==='cross-site'||h.upgrade?.toLowerCase()!=='websocket'){
        return client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      }
      track(session,client);
      client.on('error',()=>client.destroy());
      const out=upstream(req,session.desk,true);
      out.on('error',()=>client.destroy()).on('response',up=>{up.destroy();client.destroy()});
      client.on('close',()=>out.destroy());
      out.on('upgrade',(reply,peer,extra)=>{
        if(client.destroyed||currentSession(h)!==session){peer.destroy();client.destroy();return}
        track(session,peer);
        const desk=session.desk;
        desk.streams=(desk.streams||0)+1;
        desk.environment?.setStreaming?.(true);
        peer.once('close',()=>{
          if(--desk.streams===0)desk.environment?.setStreaming?.(false);
        });
        peer.on('error',()=>peer.destroy());
        peer.on('close',()=>client.destroy());client.on('close',()=>peer.destroy());
        const lines=['HTTP/1.1 101 Switching Protocols','Upgrade: websocket','Connection: Upgrade'];
        for(const k of ['sec-websocket-accept','sec-websocket-protocol','sec-websocket-extensions'])
          if(reply.headers[k])lines.push(k+': '+reply.headers[k]);
        client.write(lines.join('\r\n')+'\r\n\r\n');
        if(extra.length)client.write(extra);if(head.length)peer.write(head);
        opener.observe(session,client,head,Boolean(reply.headers['sec-websocket-extensions']));
        client.pipe(peer).pipe(client);
      });
      out.end();
    });
    return server;
  }
  const server=listener(false);
  server.forwardServer=forwardMode==='off'?null:listener(true);
  if(forwardMode==='auto')server.makeLAN=()=>listener(true);
  server.on('wxdesk:lock',closeAll);
  server.on('close',()=>{clearInterval(clock);closeAll();if(profiles)profiles.close();else{defaultEnvironment?.close();defaultStorage?.stop()}});
  return server;
}
