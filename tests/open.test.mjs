// Disposable, loopback-only gateway and mock desktop/helper Unix sockets.
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {EventEmitter,once} from 'node:events';
import {chmodSync,mkdtempSync,realpathSync,renameSync,rmSync,symlinkSync} from 'node:fs';
import {createServer,request} from 'node:http';
import {join} from 'node:path';
import test from 'node:test';
import {createGateway} from '../fpk/app/gateway/server.mjs';
import {createOpener,watchMouse} from '../fpk/app/gateway/open.mjs';
import {createFileRelay} from '../fpk/app/gateway/clipboard.mjs';

const token=()=>randomBytes(16).toString('hex');
const uri='file:///config/xwechat_files/account/msg/file/2026-08/%E6%B5%8B%E8%AF%95%20%2B%20a.pdf';
const bytes=Buffer.from('a simple test file');
const fileHeaders={'Content-Type':'application/octet-stream','Content-Length':bytes.length};
const base='/app/wxdesk/',poll='open/poll',file='open/file';
const server='127.0.0.1';
const cookie=res=>res.headers['set-cookie'][0].split(';')[0];
const json=res=>JSON.parse(res.data.toString());

function frame(body,op=0x81){
  const data=Buffer.from(body);
  const n=data.length,mask=Buffer.from([45,31,223,4]);
  const h=Buffer.alloc(n<126?2:n<65536?4:10);
  h[0]=op;h[1]=128+(h.length===2?n:h.length===4?126:127);
  if(h.length===4)h.writeUInt16BE(n,2);
  if(h.length===10)h.writeBigUInt64BE(BigInt(n),2);
  for(let i=0;i<n;i++)data[i]^=mask[i%4];
  return Buffer.concat([h,mask,data]);
}
const click=()=>Buffer.concat([frame('m,12,44,1,0'),frame('m,12,44,0,0')]);

test('mouse observer reads only primary button edges without altering WS frames',()=>{
  const seen=[],read=watchMouse(pressed=>seen.push(pressed));
  const wire=Buffer.concat([
    frame('key,1,2'),frame('m,0,0,2,0'),frame('m,0,0,0,0'),frame('m,0,0,1,0',0x82),
    frame(Buffer.alloc(1024)),frame(Buffer.alloc(66000),0x82),frame('',0x89),
    frame('m,30,40,1,0,1'),frame('m,30,40,1,0,2'),frame('m,50,40,0,0,1'),
    frame('m,70,42,0,0,3'),frame('m,0,0,1,0,1'),frame('m2,-1,2,1,0,4'),frame('m2,0,0,0,0,5')
  ]);
  const original=Buffer.from(wire);
  for(let i=0;i<wire.length;i+=5)read(wire.subarray(i,i+5));
  assert.deepEqual(seen,[true,false,true,false]);
  assert.deepEqual(wire,original);
  read(click());
  assert.deepEqual(seen,[true,false,true,false,true,false]);
});

async function response(options,body){
  const req=request({host:server,agent:false,signal:AbortSignal.timeout(4500),...options});
  const pending=once(req,'response');
  req.end(body);
  const [res]=await pending,parts=[];
  for await(const chunk of res)parts.push(chunk);
  return {status:res.statusCode,headers:res.headers,data:Buffer.concat(parts)};
}

async function fixture(t){
  const dir=realpathSync.native(mkdtempSync('/tmp/wxo-'));
  const upstreamSocket=join(dir,'desktop.sock'),helper=join(dir,'open.sock');
  const servers=[],clients=new Set(),requests=[];
  let clock=Date.now();
  t.mock.method(Date,'now',()=>clock);
  t.after(async()=>{
    for(const s of clients)s.destroy();
    for(const s of servers.reverse()){
      const closed=new Promise(resolve=>s.close(resolve));
      s.closeAllConnections();
      await closed;
    }
    rmSync(dir,{recursive:true,force:true});
  });
  async function listen(app,path){
    servers.push(app);
    app.on('connection',s=>{clients.add(s);s.on('close',()=>clients.delete(s))});
    if(path)app.listen(path);
    else app.listen(0,server);
    await once(app,'listening');
    if(path)chmodSync(path,0o600);
    return app.address().port;
  }
  const sim={
    advance:ms=>{clock+=ms},
    value:()=>({id:token(),uri,size:bytes.length,at:clock}),
    event:null,
    file:res=>res.writeHead(200,fileHeaders).end(bytes)
  };
  await listen(createServer((req,res)=>{
    requests.push({path:req.url,method:req.method,headers:req.headers});
    if(req.url==='/event'){
      if(sim.onEvent)return sim.onEvent(res);
      if(!sim.event)return res.writeHead(204).end();
      const data=JSON.stringify(sim.event);
      return res.writeHead(200,{'Content-Type':'application/json','Content-Length':Buffer.byteLength(data)}).end(data);
    }
    return sim.file(res);
  }),helper);
  const desktop=createServer((_req,res)=>res.end('mock'));
  let upstream;
  desktop.on('upgrade',(req,socket)=>{
    upstream=socket;
    const accept=createHash('sha1').update(req.headers['sec-websocket-key']+
      '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'+
      'Sec-WebSocket-Accept: '+accept+'\r\n\r\n');
    socket.on('error',()=>{});
    socket.resume();
  });
  await listen(desktop,upstreamSocket);
  const storage={available:true,start(_uid,lost){this.lost=lost},stop(){}};
  const gateway=await createGateway({stateDir:dir,storage,upstreamSocket,
    internalPassword:randomBytes(32).toString('hex'),forwardMode:'proxy'});
  const admin=await listen(gateway),forward=await listen(gateway.forwardServer);
  function agent(paired){
    const port=paired?forward:admin;
    const common={Host:'desk.test',Origin:'https://desk.test','X-Forwarded-Proto':'https',
      ...(!paired&&{'X-Trim-Userid':'1001','X-Trim-Isadmin':'true'})};
    return {
      send(route,body,headers={},verb='POST'){
        const h={...common,...(this.cookie&&{Cookie:this.cookie}),'Content-Type':'application/json',
          'X-Wxdesk':'1',...headers};
        for(const key in h)if(h[key]===undefined)delete h[key];
        return response({port,method:verb,path:base+'api/'+route,headers:h},
          verb==='GET'?undefined:typeof body==='string'?body:JSON.stringify(body));
      },
      async stream(){
        const req=request({host:server,port,path:base+'stream/api/websockets',agent:false,
          headers:{...common,Cookie:this.cookie,Upgrade:'websocket',Connection:'Upgrade',
            'Sec-WebSocket-Version':'13','Sec-WebSocket-Key':randomBytes(16).toString('base64')}});
        const upgraded=once(req,'upgrade',{signal:AbortSignal.timeout(3000)});
        req.end();
        const [,socket]=await upgraded;
        const peer=upstream;
        socket.on('error',()=>{});
        socket.resume();
        return async()=>{
          const received=once(peer,'data',{signal:AbortSignal.timeout(3000)});
          socket.write(click());
          const [data]=await received;
          assert.deepEqual(data,click());
        };
      }
    };
  }
  const owner=agent(false),mac=agent(true);
  owner.cookie=cookie(await owner.send('setup',{password:'a1b2c3'}));
  const {code}=json(await owner.send('pair',{}));
  mac.cookie=cookie(await mac.send('redeem',{code}));
  return {helper,sim,owner,mac,requests,storage,upstreamSocket,listen};
}

test('the gateway pairs one authenticated click with one event and isolates file access by session',async t=>{
  const {mac,owner,sim,requests,storage}=await fixture(t);
  const press=await mac.stream();
  const nonce=token();
  sim.event=sim.value();
  for(const headers of [{Cookie:undefined},{Origin:undefined},{Origin:'https://other.test'},
    {'X-Wxdesk':'0'},{'Content-Type':'text/plain'}])
    assert.ok((await mac.send(poll,{nonce},headers)).status>=400);
  for(const request of [{id:token()},{nonce,path:'private'},{nonce:'0'}, {nonce:'A'.repeat(32)},
    '{"nonce":"'+token()+'","nonce":"'+nonce+'"}',' '.repeat(4097)]){
    assert.equal((await mac.send(poll,request)).status,400);
  }
  assert.equal((await mac.send(file,{nonce})).status,400);
  assert.equal((await mac.send(poll,{}, {},'GET')).status,403);
  assert.equal((await mac.send(poll,{nonce})).status,204);
  sim.advance(400);
  assert.equal((await mac.send(poll,{nonce})).status,204);
  assert.equal(requests.length,0);
  await press();
  const clickNonce=token();
  sim.event=sim.value();
  assert.equal((await mac.send(poll,{nonce:clickNonce})).status,204);
  sim.advance(310);
  assert.equal((await owner.send(poll,{nonce:clickNonce})).status,204);
  const result=await mac.send(poll,{nonce:clickNonce});
  assert.equal(result.status,200);
  assert.deepEqual(json(result),sim.event);
  assert.match(result.headers['cache-control'],/no-store/);
  assert.equal((await mac.send(poll,{nonce:clickNonce})).status,204);
  assert.equal(requests.length,1);
  const id=sim.event.id;
  assert.equal((await owner.send(file,{id})).status,404);
  assert.equal((await mac.send(file,{id:token()})).status,404);
  assert.equal((await mac.send(file,{id,path:uri})).status,400);
  const downloaded=await mac.send(file,{id});
  assert.equal(downloaded.status,200);
  assert.deepEqual(downloaded.data,bytes);
  assert.match(downloaded.headers['cache-control'],/no-store/);
  assert.deepEqual(requests,['/event','/file/'+id].map(path=>({
    method:'GET',path,headers:{host:'localhost',connection:'close'}
  })));
  sim.file=res=>res.writeHead(200,{...fileHeaders,'Content-Length':3}).end('bad');
  assert.equal((await mac.send(file,{id})).status,409);
  storage.lost();
  assert.equal((await mac.send(file,{id})).status,401);
});

test('two active controllers clicking together cannot claim each other’s event',async t=>{
  const {mac,owner,sim,requests}=await fixture(t);
  const left=await mac.stream(),right=await owner.stream();
  const n=token(),m=token();
  await left();
  await mac.send(poll,{nonce:n});
  sim.event=sim.value();
  sim.advance(150);
  await right();
  await owner.send(poll,{nonce:m});
  sim.advance(350);
  assert.equal((await mac.send(poll,{nonce:n})).status,204);
  assert.equal((await owner.send(poll,{nonce:m})).status,204);
  assert.equal(requests.length,0);
  sim.advance(5400);
  await right();
  const nonce=token();
  await owner.send(poll,{nonce});
  sim.event=sim.value();
  sim.advance(350);
  assert.equal((await owner.send(poll,{nonce})).status,200);
  assert.equal((await mac.send(file,{id:sim.event.id})).status,404);
});

test('old, replayed, future, malformed or unsafe events confer no authority; requests are rate limited',async t=>{
  const {sim,mac,requests}=await fixture(t);
  const press=await mac.stream();
  const nonce=token();
  await press();
  await mac.send(poll,{nonce});
  const first=sim.value();
  sim.advance(300);
  assert.equal((await mac.send(poll,{nonce})).status,204);
  assert.equal((await mac.send(poll,{nonce})).status,204);
  assert.equal(requests.length,1);
  for(const bad of [{at:first.at-301},{at:first.at+60000},{path:uri},{size:0},{size:512*1024*1024+1},
    {id:'broken'},{uri:'file:///etc/hosts'},{uri:uri.replace('account','..')},{uri:uri+'?secret'},
    {uri:uri.replace('account','%2f')},{uri:uri.replace('account','%252F')},{uri:uri.replace('2026-08','2026-13')}]){
    sim.advance(120);sim.event={...first,...bad};
    const result=await mac.send(poll,{nonce});
    assert.ok([204,502].includes(result.status));
    assert.ok(!result.data.toString().includes(uri));
    assert.equal((await mac.send(file,{id:first.id})).status,404);
  }
  sim.advance(130);sim.event=first;
  assert.equal((await mac.send(poll,{nonce})).status,200);
  const next=token();
  await press();await mac.send(poll,{nonce:next});
  sim.event={...first,at:Date.now()};
  sim.advance(350);
  assert.equal((await mac.send(poll,{nonce:next})).status,204);
  sim.advance(5000);sim.event=sim.value();
  assert.equal((await mac.send(poll,{nonce:next})).status,204);
  const old=await mac.send(file,{id:first.id});
  assert.equal(old.status,200);
  sim.advance(119000);
  assert.equal((await mac.send(file,{id:first.id})).status,401);
});

test('in-flight helper responses cannot survive a competing click, lock, or socket replacement',async t=>{
  const {sim,mac,owner,helper,requests}=await fixture(t);
  const press=await mac.stream(),other=await owner.stream();
  async function delay(){
    const nonce=token();
    await press();await mac.send(poll,{nonce});
    sim.event=sim.value();
    sim.advance(360);
    const reached=Promise.withResolvers();
    sim.onEvent=res=>reached.resolve(res);
    const result=mac.send(poll,{nonce});
    const held=await reached.promise;
    delete sim.onEvent;
    return {held,result};
  }
  const pending=await delay();
  await other();
  const data=JSON.stringify(sim.event);
  pending.held.writeHead(200,{'Content-Type':'application/json','Content-Length':data.length}).end(data);
  assert.equal((await pending.result).status,204);
  assert.equal((await mac.send(file,{id:sim.event.id})).status,404);
  sim.advance(5600);
  const nonce=token();
  await press();await mac.send(poll,{nonce});sim.event=sim.value();sim.advance(360);
  assert.equal((await mac.send(poll,{nonce})).status,200);
  renameSync(helper,helper+'.saved');
  symlinkSync(helper+'.saved',helper);
  assert.equal((await mac.send(file,{id:sim.event.id})).status,503);
  assert.equal(requests.length,2);
  renameSync(helper+'.saved',helper);
  const locked=await delay();
  const closed=new Promise(resolve=>locked.held.once('close',resolve));
  assert.equal((await mac.send('lock',{})).status,200);
  assert.equal((await locked.result).status,401);
  await closed;
});

test('opaque transport registration, single-session access, partial reads and exact 120s expiry',async t=>{
  const {sim,listen,upstreamSocket,requests}=await fixture(t);
  const desk={upstreamSocket,storage:{available:true}};
  const session={desk,controller:new AbortController()};
  const sibling={desk,controller:new AbortController()};
  const opener=createOpener(createFileRelay());
  const socket=new EventEmitter(),competing=new EventEmitter();
  const access={signal:session.controller.signal,isActive:()=>!session.controller.signal.aborted};
  const pollOnce=async nonce=>{
    let result;
    await opener.poll(new EventEmitter(),session,nonce,{...access,fail:code=>assert.fail(String(code)),reply:value=>{result=value}});
    return result;
  };
  opener.observe(session,socket,null,true);
  opener.observe(sibling,competing,null,false);
  const denied=token();
  await pollOnce(denied);
  sim.advance(310);
  assert.equal(await pollOnce(denied),undefined);
  assert.equal(requests.length,0);
  competing.emit('close');
  sim.advance(5600);
  sim.event=sim.value();
  const id=sim.event.id,nonce=token();
  await pollOnce(nonce);
  sim.advance(350);
  assert.deepEqual(await pollOnce(nonce),sim.event);
  assert.deepEqual(opener.lookup(session,id),sim.event);
  assert.deepEqual(opener.list(session),[sim.event]);
  assert.deepEqual(opener.list(sibling),[]);
  assert.equal(opener.lookup(sibling,id),undefined);
  let range;
  const port=await listen(createServer((_req,res)=>opener.file(res,session,id,{
    ...access,fail:code=>res.writeHead(code).end()
  },range)));
  for(const [start,end] of [[0,0],[3,7],[bytes.length-1,bytes.length-1]]){
    range={start,end};
    const got=await response({port});
    assert.equal(got.status,206);
    assert.equal(got.headers['content-range'],'bytes '+start+'-'+end+'/'+bytes.length);
    assert.equal(Number(got.headers['content-length']),end-start+1);
    assert.deepEqual(got.data,bytes.subarray(start,end+1));
  }
  range={start:1,end:bytes.length};
  assert.equal((await response({port})).status,416);
  assert.equal(requests.length,4);
  range=undefined;
  sim.advance(120000-351);
  assert.deepEqual(opener.lookup(session,id),sim.event);
  sim.advance(1);
  assert.equal(opener.lookup(session,id),undefined);
  assert.deepEqual(opener.list(session),[]);
  assert.equal((await response({port})).status,404);
});
