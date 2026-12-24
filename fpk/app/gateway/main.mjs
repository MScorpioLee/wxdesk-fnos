import {readFile,lstat,unlink,chmod,realpath} from 'node:fs/promises';
import {createServer} from 'node:http';
import {createConnection} from 'node:net';
import {once} from 'node:events';
import {join,relative,isAbsolute} from 'node:path';
import {createGateway} from './server.mjs';
import {forwarding} from './forwarding.mjs';
import {runtime} from './environment.mjs';
import {createStorage} from './storage.mjs';

process.umask(0o077);
async function listen(server, path, mode) {
  if (Buffer.byteLength(path)>103) throw Error('Socket path too long');
  try {
    const st=await lstat(path);
    if (!st.isSocket() || st.uid!==process.getuid()) throw Error('Unsafe socket');
    // An older Docker gateway may still be running after a failed upgrade.
    // Do not remove a listener even if the old version used a different lock.
    const probe=createConnection(path);
    probe.setTimeout(800,()=>probe.destroy(new Error('Socket probe timeout')));
    try {
      await once(probe,'connect');
      throw Error('Socket still in use');
    } catch(e) {
      if(e.code!=='ECONNREFUSED')throw e;
    } finally {
      probe.destroy();
    }
    const still=await lstat(path);
    if(still.ino!==st.ino||still.dev!==st.dev)throw Error('Socket changed');
    await unlink(path);
  } catch (e) { if(e.code!=='ENOENT')throw e; }
  server.listen(path);
  await once(server,'listening');
  await chmod(path,mode);
}
function overlaps(a,b){
  const rel=relative(a,b);
  return rel!=='..' && !rel.startsWith('../');
}
async function boot(){
  const {WXDESK_DIR, WXDESK_TARGET, WXDESK_SHARE}=process.env;
  if(process.getuid()===0||process.getgid()===0)throw Error('Refusing root');
  const roots=[WXDESK_DIR,WXDESK_TARGET,WXDESK_SHARE];
  if(roots.some(x=>!x||!isAbsolute(x)))throw Error('Missing path');
  const [dir,target,share]=await Promise.all(roots.map(p=>realpath(p)));
  if([dir,target,share].includes('/')||[dir,target].some(root=>overlaps(root,share)||overlaps(share,root)))
    throw Error('Unsafe share path');
  const read=async name=>(await readFile(join(dir,'internal',name),'utf8')).trim();
  const [uid,gid,internalPassword]=await Promise.all(['uid','gid','password'].map(read));
  if(!/^[a-f0-9]{64}$/.test(internalPassword)||uid!==String(process.getuid())||gid!==String(process.getgid()))
    throw Error('Invalid package identity');
  const portText=await read('forward_port');
  if(!/^[1-9][0-9]{3,4}$/.test(portText))throw Error('Invalid forwarding port');
  const forwardPort=Number(portText);
  const stateDir=join(dir,'gateway');
  const transport=join(dir,'transport');
  for(const path of [stateDir,transport]){
    const st=await lstat(path);
    if(!st.isDirectory()||st.uid!==process.getuid()||(st.mode&0o077)!==0)throw Error('Unsafe private directory');
  }
  const storage=createStorage({dir,target,share});
  const environment=runtime({stateDir,storage,fd:process.env.WXDESK_ENGINE_FD});
  const app=await createGateway({stateDir,internalPassword,storage,environment,forwardMode:'auto',forwardPort,
    forwardAddresses:()=>network.addresses(),upstreamSocket:join(transport,'desktop.sock')});
  const network=forwarding({port:forwardPort,proxy:app.forwardServer,makeLAN:app.makeLAN});
  let stopping=false;
  function shutdown(){
    if(stopping)return;
    stopping=true;
    app.emit('wxdesk:lock');
    network.stop();
    app.close(()=>control.close(()=>process.exit(0)));
    app.closeAllConnections();
    setTimeout(()=>process.exit(1),3500).unref();
  }
  // This second socket is private to the package user. No HTTP stop route on the public gateway.
  const control=createServer((req,res)=>{
    if(req.method!=='POST'||req.url!=='/stop'){res.writeHead(404);res.end();return;}
    res.writeHead(204,{connection:'close'});res.end(()=>setImmediate(shutdown));
  });
  for(const sig of ['SIGINT','SIGTERM'])process.once(sig,shutdown);
  await listen(control,join(stateDir,'control.sock'),0o600);
  try{
    await network.start();
    await listen(app,join(target,'app.sock'),0o660);
  }catch(error){
    network.stop();
    storage.stop();
    control.close();
    throw error;
  }
  console.info('微信工作台原生网关已启动');
}
boot().catch(err=>{console.error('网关启动失败',err.code==='EADDRINUSE'?'服务转发端口已占用':
  err.code||'请检查目录和向导设置');process.exit(1)});
