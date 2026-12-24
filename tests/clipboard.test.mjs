// Local HTTP clients and per-account Unix sockets only, no desktop or real clipboard.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {
  chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync
} from 'node:fs';
import {createServer,request} from 'node:http';
import {dirname,join} from 'node:path';
import test from 'node:test';
import {createGateway} from '../fpk/app/gateway/server.mjs';

const prefix='/app/wxdesk/api/';
const method='clipboard/file';
const fingerprint='09abcdef'.repeat(8);
const sample=Buffer.from([0,255,13,10,65,67]);
const payload=JSON.stringify({fingerprint});
const octet={'Content-Type':'application/octet-stream'};
const cookie=r=>r.headers['set-cookie'][0].split(';')[0];
const json=r=>JSON.parse(r.data.toString());

async function fixture(t){
  const root=realpathSync.native(mkdtempSync('/tmp/wxc-'));
  const servers=[];
  const history=[];
  const handler={reply:(_req,res)=>res.writeHead(200,{...octet,'Content-Length':sample.length}).end(sample)};
  t.after(async()=>{
    for(const server of servers.reverse()){
      const closed=new Promise(resolve=>server.close(resolve));
      server.closeAllConnections();
      await closed;
    }
    rmSync(root,{recursive:true,force:true});
  });
  async function listen(server,path){
    servers.push(server);
    if(path)server.listen(path);
    else server.listen(0,'127.0.0.1');
    await once(server,'listening');
    if(path)chmodSync(path,0o600);
    return server.address().port;
  }
  const internalPassword=randomBytes(32).toString('hex');
  const profiles={items:new Map(),close(){}};
  for(const id of ['1','2','3']){
    const dir=join(root,id);
    mkdirSync(dir,{mode:0o700});
    const storage={available:true,start(_uid,lost){this.lost=lost}};
    profiles.items.set(id,{id,storage,internalPassword,upstreamSocket:join(dir,'desktop.sock')});
    await listen(createServer((req,res)=>{
      history.push({id,path:req.url,headers:req.headers,method:req.method});
      handler.reply(req,res);
    }),join(dir,'clipboard.sock'));
  }
  let tcpCalls=0;
  const upstreamPort=await listen(createServer((_req,res)=>{tcpCalls++;res.end('forbidden')}));
  const app=await createGateway({stateDir:root,internalPassword,profiles,upstreamPort,forwardMode:'proxy'});
  const port=await listen(app);
  const forward=await listen(app.forwardServer);
  function start(token,{route=method,body=payload,headers={},paired=false,verb='POST'}={}){
    const fields={Host:'desk.test',Origin:'https://desk.test','X-Forwarded-Proto':'https',
      'X-Wxdesk':'1','Content-Type':'application/json',
      ...(!paired&&{'X-Trim-Userid':'1001','X-Trim-Isadmin':'true'}),
      ...(token&&{Cookie:token}),...headers};
    for(const key in fields)if(fields[key]===undefined)delete fields[key];
    const req=request({host:'127.0.0.1',port:paired?forward:port,agent:false,
      method:verb,path:prefix+route,headers:fields});
    req.setTimeout(5000,()=>req.destroy(Error('Local fixture timed out')));
    const response=once(req,'response').then(([response])=>response);
    req.end(body);
    return response;
  }
  async function send(token,options){
    const response=await start(token,options);
    const chunks=[];
    for await(const chunk of response)chunks.push(chunk);
    return {status:response.statusCode,headers:response.headers,data:Buffer.concat(chunks)};
  }
  const action=(token,route,body={},paired=false)=>send(token,{route,body:JSON.stringify(body),paired});
  const owner=cookie(await action(null,'setup',{password:'abc123'}));
  async function pair(token){
    const {code}=json(await action(token,'pair'));
    return cookie(await action(null,'redeem',{code},true));
  }
  return {app,handler,profiles,history,owner,start,send,action,pair,tcpCalls:()=>tcpCalls};
}

test('clipboard relay requires one bound session, same-origin JSON and exactly one lowercase fingerprint',async t=>{
  const {send,owner,history,profiles}=await fixture(t);
  assert.equal((await send(null)).status,401);
  for(const headers of [
    {Origin:undefined},{Origin:'https://foreign.test'},{'X-Wxdesk':undefined},{'X-Wxdesk':'0'},
    {'Content-Type':'text/plain'},{'X-Trim-Isadmin':'false'},{'Sec-Fetch-Site':'cross-site'},
    {'X-Trim-Userid':'2000'}
  ])assert.equal((await send(owner,{headers})).status,403);
  for(const headers of [{'Content-Type':'application/json;name=private'},{'Content-Encoding':'gzip'}])
    assert.equal((await send(owner,{headers})).status,400);
  assert.equal((await send(owner,{verb:'GET',body:undefined})).status,403);
  for(const body of [
    '', 'null','[]','{}','{"name":"secret"}',JSON.stringify({fingerprint,path:'/private'}),
    JSON.stringify({fingerprint:[fingerprint]}),JSON.stringify({fingerprint:fingerprint.toUpperCase()}),
    JSON.stringify({fingerprint:fingerprint.slice(1)}),JSON.stringify({fingerprint:fingerprint+'0'}),
    '{"fingerprint":"/private","fingerprint":"'+fingerprint+'"}',payload+' '.repeat(4096)
  ])assert.equal((await send(owner,{body})).status,400);
  for(const route of [method+'?name=private',method+'/',method+'/../../other'])
    assert.equal((await send(owner,{route})).status,404);
  const storage=profiles.items.get('1').storage;
  storage.available=false;
  assert.equal((await send(owner)).status,503);
  assert.equal(history.length,0);
  storage.available=true;
  const result=await send(owner,{body:'\n{ "fingerprint" : "'+fingerprint+'" }\t',
    headers:{'Content-Type':'application/json; charset=utf-8',Authorization:'private',Range:'bytes=2-',
      'X-Wxdesk-Fingerprint':'injected','X-File-Name':'name'}});
  assert.equal(result.status,200);
  assert.deepEqual(result.data,sample);
  assert.equal(result.headers['content-length'],String(sample.length));
  assert.equal(result.headers['content-type'],'application/octet-stream');
  assert.match(result.headers['cache-control'],/no-store/);
  assert.equal(result.headers['x-accel-buffering'],'no');
  assert.deepEqual(history,[{id:'1',path:'/file',method:'GET',
    headers:{host:'localhost','x-wxdesk-fingerprint':fingerprint,connection:'close'}}]);
});

test('paired clipboard requests stay on their original account when the owner switches',async t=>{
  const {send,owner,history,action,pair,profiles}=await fixture(t);
  const first=await pair(owner);
  const second=cookie(await action(owner,'profiles/select',{id:'2'}));
  const paired=await pair(second);
  assert.equal((await send(owner)).status,401);
  assert.equal((await send(first)).status,401);
  assert.equal((await send(first,{paired:true})).status,200);
  assert.equal((await send(paired,{paired:true})).status,200);
  assert.equal((await send(second)).status,200);
  assert.deepEqual(history.map(row=>row.id),['1','2','2']);
  profiles.items.get('2').storage.lost();
  assert.equal((await send(paired,{paired:true})).status,401);
  assert.equal((await send(first,{paired:true})).status,200);
});

test('a missing, replaced, writable or non-socket transport never falls back to TCP or another profile',async t=>{
  const {owner,profiles,send,tcpCalls,history}=await fixture(t);
  const desk=profiles.items.get('1');
  const original=desk.upstreamSocket;
  const dir=dirname(original),path=join(dir,'clipboard.sock');
  const foreign=dirname(profiles.items.get('2').upstreamSocket);
  async function blocked(){
    const result=await send(owner);
    assert.equal(result.status,503);
    assert.ok(!result.data.toString().includes(dir));
  }
  desk.upstreamSocket=undefined;
  await blocked();
  desk.upstreamSocket=original;
  chmodSync(dir,0o755);await blocked();chmodSync(dir,0o700);
  chmodSync(path,0o666);await blocked();
  renameSync(path,path+'.old');
  await blocked();
  writeFileSync(path,'not a socket');await blocked();unlinkSync(path);
  symlinkSync(join(foreign,'clipboard.sock'),path);await blocked();
  renameSync(dir,dir+'-saved');symlinkSync(foreign,dir);
  try{await blocked()}finally{unlinkSync(dir);renameSync(dir+'-saved',dir)}
  assert.equal(tcpCalls(),0);
  assert.equal(history.length,0);
});

test('invalid upstream responses cannot leak paths, redirect, change cookies or exceed 512 MiB',async t=>{
  const {owner,handler,send,history}=await fixture(t);
  const secret='private-data';
  for(const [status,fields] of [
    [302,{Location:'http://127.0.0.1/private'}],[403,{}],[206,{}],[500,{}],
    [200,{'Content-Type':'text/html'}],[200,{'Content-Type':'application/octet-stream;name=secret'}],
    [200,{'Content-Encoding':'gzip'}],[200,{'Content-Length':512*1024*1024+1}],
    [200,{'Transfer-Encoding':'chunked'}]
  ]){
    handler.reply=(_req,res)=>{
      const h={...octet,'Set-Cookie':secret,'X-Private':secret,...fields};
      if(!h['Transfer-Encoding']&&!h['Content-Length'])h['Content-Length']=secret.length;
      res.writeHead(status,h).end(secret);
    };
    const r=await send(owner);
    assert.equal(r.status,502);
    assert.deepEqual(Object.keys(json(r)),['error']);
    assert.equal(r.headers.location,undefined);
    assert.ok(!JSON.stringify([r.headers,r.data.toString()]).includes(secret));
  }
  assert.equal(history.length,9);
  handler.reply=(_req,res)=>res.writeHead(200,{...octet,'Content-Length':0,
    'Set-Cookie':secret,'Content-Disposition':'attachment; filename=private-data'}).end();
  const empty=await send(owner);
  assert.equal(empty.status,200);
  assert.equal(empty.data.length,0);
  assert.ok(!JSON.stringify(empty.headers).includes(secret));
});

function hold(handler){
  const slots=[];
  handler.reply=(_req,res)=>{
    const closed=new Promise(resolve=>res.once('close',resolve));
    slots.push({res,closed});
    res.writeHead(200,{...octet,'Content-Length':512*1024*1024});
    res.write(sample);
  };
  return slots;
}

async function firstChunk(response){
  assert.equal(response.statusCode,200);
  assert.equal(response.headers['content-length'],String(512*1024*1024));
  // Handle the expected premature EOF from a lock or test cancellation.
  response.on('error',()=>{});
  if(!response.readableLength)await once(response,'readable');
  assert.deepEqual(response.read(),sample);
  assert.equal(response.complete,false);
  return response;
}

test('a streaming response stops immediately on client disconnect, lock or permission loss',{timeout:10000},async t=>{
  const {owner,handler,start,action,pair,profiles}=await fixture(t);
  const paired=await pair(owner);
  const slots=hold(handler);
  const cancelled=await firstChunk(await start(owner));
  cancelled.destroy();
  await slots[0].closed;
  const locked=await firstChunk(await start(paired,{paired:true}));
  const clientClosed=new Promise(resolve=>locked.once('close',resolve));
  assert.equal((await action(paired,'lock',{},true)).status,200);
  await Promise.all([clientClosed,slots[1].closed]);
  assert.ok(locked.aborted&&!locked.complete);
  const lost=await firstChunk(await start(owner));
  const ownerClosed=new Promise(resolve=>lost.once('close',resolve));
  profiles.items.get('1').storage.lost();
  await Promise.all([ownerClosed,slots[2].closed]);
  assert.ok(lost.aborted&&!lost.complete);
});

test('per-account and global transfer limits reject excess work and release slots',{timeout:10000},async t=>{
  const {owner,handler,start,send,pair,action}=await fixture(t);
  const a=await pair(owner);
  const second=cookie(await action(owner,'profiles/select',{id:'2'}));
  const b=await pair(second);
  const third=cookie(await action(second,'profiles/select',{id:'3'}));
  const slots=hold(handler);
  const streams=[];
  for(const id of [a,b]){
    for(let i=0;i<2;i++)streams.push(await firstChunk(await start(id,{paired:true})));
    assert.equal((await send(id,{paired:true})).status,429);
  }
  assert.equal((await send(third)).status,429);
  assert.equal(slots.length,4);
  streams[0].destroy();
  await slots[0].closed;
  streams.push(await firstChunk(await start(third)));
  assert.equal((await action(third,'lock-all')).status,200);
  await Promise.all(slots.map(s=>s.closed));
  assert.equal(slots.length,5);
  for(const stream of streams)stream.destroy();
});

test('a short body cannot become a complete file; header timeout and pre-response lock tear down the socket',
  {timeout:10000},async t=>{
  const {owner,start,send,action,handler}=await fixture(t);
  const slots=hold(handler);
  const partial=await firstChunk(await start(owner));
  const stopped=new Promise(resolve=>partial.once('close',resolve));
  slots[0].res.destroy();
  await stopped;
  assert.ok(partial.aborted&&!partial.complete);
  const opened=Promise.withResolvers();
  handler.reply=(_req,res)=>opened.resolve(new Promise(resolve=>res.once('close',resolve)));
  // Keep the real HTTP lifecycle. Shorten just the relay's response header deadline.
  const realTimer=globalThis.setTimeout;
  const timer=t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>realTimer(fn,ms===10000?120:ms,...args));
  const timeout=await send(owner);
  timer.mock.restore();
  assert.equal(timeout.status,504);
  await opened.promise;
  const pending=Promise.withResolvers();
  handler.reply=(_req,res)=>pending.resolve({closed:new Promise(resolve=>res.once('close',resolve))});
  const response=send(owner);
  const {closed}=await pending.promise;
  assert.equal((await action(owner,'lock')).status,200);
  assert.equal((await response).status,401);
  await closed;
});
