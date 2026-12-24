import assert from 'node:assert/strict';
import {test} from 'node:test';
import {once} from 'node:events';
import {createServer,request} from 'node:http';
import {randomBytes} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readFile,writeFile,realpath,mkdir,mkdtemp,rm,stat} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createFnos} from '../fpk/app/gateway/fnos.mjs';
import {createGateway} from '../fpk/app/gateway/server.mjs';
import {createStorage} from '../fpk/app/gateway/storage.mjs';

const prefix='/app/wxdesk/';
const script=name=>fileURLToPath(new URL('../fpk/'+name,import.meta.url));
const execute=promisify(execFile);
const skip=!process.getuid?.()||!process.getgid?.();
for(const single of [true,false])test((single?'one granted folder':'three folders')+
  ' → authenticated selection → Unix API calls → files → revocation',{skip,timeout:20000},async t=>{
  const tmp=await realpath(await mkdtemp('/tmp/wx-new-'));
  const dir=join(tmp,'var'), target=join(tmp,'target'),share=join(tmp,'share');
  const files=single?{root:join(tmp,'微信存储')}:
    {profile:join(tmp,'我的资料'),exchange:join(tmp,'文件 中转'),backup:join(tmp,'备份')};
  const servers=[];
  t.after(async()=>{
    for(const s of servers.reverse()) if(s.listening)await new Promise(done=>s.close(done));
    await rm(tmp,{recursive:true,force:true});
  });
  for(const p of [dir,target,share,...Object.values(files)])await mkdir(p,{mode:0o700});
  await execute('/bin/bash',[script('cmd/install_callback')],{env:{PATH:'/usr/bin:/bin',
    TRIM_PKGVAR:dir,TRIM_APPDEST:target,TRIM_DATA_SHARE_PATHS:share}});
  const token=randomBytes(30).toString('hex');
  const sock=join(tmp,'fn.sock'), front=join(tmp,'front.sock');
  const granted=new Set(Object.values(files));
  const methods=[];
  const auth=createServer(async(req,res)=>{
    assert.equal(req.headers.authorization,'Bearer '+token);
    let raw='';for await(const part of req)raw+=part;
    const {req:method,data,reqId}=JSON.parse(raw);
    methods.push(method);
    if(single&&method==='trim.file.checkUserACL')assert.deepEqual(data.path,[files.root]);
    const result=method==='trim.file.getSharedAccessibleFolders'?{paths:[...granted]}:
      data.path.map(path=>({path,readable:true,writable:data.uid===1001}));
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({reqId,code:0,data:result}));
  });
  auth.listen(sock);servers.push(auth);await once(auth,'listening');
  const storage=createStorage({dir,target,share,fnos:createFnos({token,socketPath:sock}),isLocal:p=>p.startsWith(tmp+'/')});
  const gateway=await createGateway({stateDir:join(dir,'gateway'),storage,forwardMode:'auto',forwardPort:18290,
    internalPassword:await readFile(join(dir,'internal/password'),'utf8'),upstreamSocket:join(dir,'transport/desktop.sock')});
  gateway.listen(front);servers.push(gateway);await once(gateway,'listening');
  const remote=gateway.forwardServer;remote.listen(0,'127.0.0.1');servers.push(remote);await once(remote,'listening');
  let cookie='';
  async function send(path,{body,binary,overrides={},tcp=false}={}){
    const headers={Host:'nas.test','X-Forwarded-Proto':'https','X-Trim-Userid':'1001','X-Trim-Isadmin':'true',
      Origin:'https://nas.test','X-Wxdesk':'1',Cookie:cookie,...overrides};
    if(body)headers['Content-Type']=binary?'application/octet-stream':'application/json';
    const req=request({...(tcp?{host:'127.0.0.1',port:remote.address().port}:{socketPath:front}),
      path:prefix+path,method:body?'POST':'GET',headers,agent:false});
    const reply=once(req,'response');
    req.end(body?(binary?body:JSON.stringify(body)):undefined);
    const [res]=await reply;
    const parts=[];for await(const part of res)parts.push(part);
    const text=Buffer.concat(parts).toString();
    assert.ok(!text.includes(token));
    return {status:res.statusCode,text,json:()=>JSON.parse(text),cookie:res.headers['set-cookie']?.[0].split(';')[0]};
  }
  assert.equal((await send('api/storage')).status,403);
  for(const path of ['','storage.js','picker.js','ui.js','style.css'])assert.equal((await send(path)).status,200);
  const registered=await send('api/setup',{body:{password:'L5-'+randomBytes(24).toString('hex')}});
  assert.equal(registered.status,200);cookie=registered.cookie;
  assert.equal((await send('api/status')).json().storageRequired,true);
  assert.equal((await send('api/files')).status,503);
  assert.equal((await send('api/pair',{body:{}})).status,403);
  assert.equal((await send('api/storage',{tcp:true})).status,403);
  assert.equal((await send('api/storage',{body:files,tcp:true})).status,403);
  assert.equal((await send('api/storage',{body:files,overrides:{'X-Trim-Userid':'1002'}})).status,403);
  assert.equal((await send('api/storage',{body:files,overrides:{'X-Wxdesk':'0'}})).status,403);
  assert.equal((await send('api/storage',{body:files,overrides:{Origin:'https://other.test'}})).status,403);
  assert.deepEqual((await send('api/storage')).json(),{configured:false,folders:Object.values(files)});
  assert.equal((await send('api/storage',{body:files})).status,200);
  assert.ok(methods.includes('trim.file.checkUserACL'));
  assert.equal((await send('api/storage',{body:files})).status,409);
  assert.equal((await send('api/status')).json().storageRequired,false);
  const {code}=(await send('api/pair',{body:{}})).json();
  const joined=await send('api/redeem',{tcp:true,body:{code}});
  assert.equal(joined.status,200);
  const paired={tcp:true,overrides:{Cookie:joined.cookie}};
  assert.equal((await send('api/storage',paired)).status,403);
  assert.equal((await send('api/status',paired)).json().sessionCount,2);
  const name='由工作台上传.txt';
  assert.equal((await send('api/files/upload?name='+encodeURIComponent(name),{body:'ok',binary:true})).status,201);
  assert.equal(await readFile(join(files.root??files.exchange,'微信工作台收发','待发送',name),'utf8'),'ok');
  assert.equal((await send('api/files')).json().files.length,1);
  assert.equal((await send('api/files',paired)).json().files.length,1);
  const upload=(filename,text,viewer={})=>send('api/files/upload?name='+encodeURIComponent(filename),
    {...viewer,body:text,binary:true});
  const both=await Promise.all([upload('飞牛.txt','one'),upload('电脑.txt','two',paired)]);
  assert.deepEqual(both.map(x=>x.status),[201,201]);
  const listings=await Promise.all([send('api/files'),send('api/files',paired)]);
  assert.equal(listings[0].json().files.length,3);
  assert.deepEqual(listings[0].json(),listings[1].json());
  const ready=join(dir,'internal/mounts.ready');
  assert.ok((await stat(ready)).isFile());
  granted.delete(files.root??files.profile);
  await storage.refresh();
  assert.equal((await send('api/status')).json().unlocked,false);
  assert.equal((await send('api/files')).status,401);
  assert.equal((await send('api/files',paired)).status,401);
  assert.equal((await send('api/status',paired)).json().unlocked,false);
  await assert.rejects(stat(ready),{code:'ENOENT'});
});

test('container helper blocks stale or mismatched storage tickets before /init',async t=>{
  const temp=await mkdtemp('/tmp/wx-permit-');
  t.after(()=>rm(temp,{recursive:true,force:true}));
  const path=join(temp,'permit');
  const now=Math.floor(Date.now()/1000);
  const matches=async value=>{
    await writeFile(path,value+'\n');
    // Emulate GNU stat formatting on Darwin. This only sources the two
    // pure validation functions. No container/entrypoint is invoked.
    return execute('/bin/bash',['-c',`
      source "$1"
      stat(){ if [[ $4 == "$3" ]];then return 1;fi; if [[ $4 == */p ]]; then echo 12:4; else echo 12:9; fi; }
      lease_valid "$2" && mounts_match "$3/p" "$3/e"
    `,'test',script('cmd/mounts.sh'),path,temp]);
  };
  await mkdir(join(temp,'p'));await mkdir(join(temp,'e'));
  await matches(now+' 12:4 12:9');
  for(const line of [(now-100)+' 12:4 12:9',(now+300)+' 12:4 12:9',now+' 12:5 12:9',now+' 12:4 12:10','bad'])
    await assert.rejects(matches(line));
});
