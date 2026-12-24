import assert from 'node:assert/strict';
import {test} from 'node:test';
import {once} from 'node:events';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {createHash,randomBytes} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import http from 'node:http';
import https from 'node:https';
import {createGateway} from '../fpk/app/gateway/server.mjs';

// A disposable HTTPS reverse proxy. Only this test process trusts the
// temporary certificate. No user trust store, DNS or public port involved.
test('three live controller connections through fnOS and HTTPS, revoking one and then all',{timeout:16000},async t=>{
  const dir=await mkdtemp(join(tmpdir(),'wxdesk-tls-'));
  const servers=[],sockets=new Set();
  const addr='127.0.0.1',base='/app/wxdesk/';
  t.after(async()=>{
    for(const sock of sockets)sock.destroy();
    for(const server of servers.reverse())server.close();
    await rm(dir,{recursive:true,force:true});
  });
  async function listen(server){
    servers.push(server);
    server.on('connection',socket=>{
      sockets.add(socket);socket.on('close',()=>sockets.delete(socket));socket.on('error',()=>socket.destroy());
    });
    server.listen(0,addr);await once(server,'listening');return server.address().port;
  }
  await promisify(execFile)('openssl',['req','-x509','-nodes','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256',
    '-keyout','key.pem','-out','cert.pem','-days','1','-subj','/CN=wxdesk.test','-addext','subjectAltName=DNS:wxdesk.test'],{cwd:dir});
  const cert=await readFile(join(dir,'cert.pem')),key=await readFile(join(dir,'key.pem'));
  const desktop=http.createServer((req,res)=>res.end('test screen'));
  desktop.on('upgrade',(req,socket)=>{
    const key=req.headers['sec-websocket-key'];
    const accept=createHash('sha1').update(key+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    // A small fixture responder. Each tunnel must carry traffic in both directions.
    let pending=Buffer.alloc(0);
    socket.on('data',chunk=>{
      pending=Buffer.concat([pending,chunk]);
      while(pending.length>=7){
        assert.equal(pending[0],0x89);
        assert.equal(pending[1],0x81);
        socket.write(Buffer.from([0x8a,1,pending[6]^pending[2]]));
        pending=pending.subarray(7);
      }
    });
    socket.on('end',()=>socket.end());
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+accept+'\r\n\r\n');
  });
  const gateway=await createGateway({stateDir:dir,upstreamPort:await listen(desktop),internalPassword:randomBytes(32).toString('hex'),
    forwardMode:'auto',forwardPort:18790});
  const nas=await listen(gateway),local=await listen(gateway.forwardServer);
  function bridge(req){
    const proxy=http.request({hostname:addr,port:local,agent:false,method:req.method,path:req.url,
      headers:{...req.headers,'x-forwarded-proto':'https','x-forwarded-for':'203.0.113.2'}});
    proxy.on('error',()=>req.destroy());
    return proxy;
  }
  const proxy=https.createServer({cert,key},(req,res)=>{
    const out=bridge(req);
    out.on('response',up=>{res.writeHead(up.statusCode,up.headers);up.pipe(res)});
    req.pipe(out);
  });
  proxy.on('upgrade',(req,socket,head)=>{
    const out=bridge(req);
    out.on('upgrade',(reply,up,extra)=>{
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+reply.headers['sec-websocket-accept']+'\r\n\r\n');
      if(head.length)up.write(head);if(extra.length)socket.write(extra);
      socket.on('close',()=>up.destroy());up.on('close',()=>socket.destroy());
      up.on('error',()=>socket.destroy());socket.on('error',()=>up.destroy());
      up.pipe(socket).pipe(up);
    });
    out.on('response',res=>{res.resume();socket.destroy()});out.end();
  });
  const port=await listen(proxy);
  const host='wxdesk.test:'+port;
  const tls={hostname:addr,port,servername:'wxdesk.test',ca:cert,agent:false,rejectUnauthorized:true};
  async function call(owner,api,body,cookie){
    const origin=owner?'nas.test':host;
    const headers={Host:origin,Origin:'https://'+origin,'X-Wxdesk':'1','Content-Type':'application/json',
      ...(owner?{'X-Trim-Userid':'1001','X-Trim-Isadmin':'true','X-Forwarded-Proto':'https'}:{}),
      ...(cookie?{Cookie:cookie}:{})};
    const opts={...(owner?{hostname:addr,port:nas,agent:false}:tls),headers,method:body?'POST':'GET',path:base+'api/'+api};
    const req=(owner?http:https).request(opts),reply=once(req,'response');
    req.end(body?JSON.stringify(body):undefined);
    const [res]=await reply;
    if(!owner)assert.ok(res.socket.authorized);
    const chunks=[];for await(const buf of res)chunks.push(buf);
    const set=res.headers['set-cookie']?.[0]||'';
    return {status:res.statusCode,body:JSON.parse(Buffer.concat(chunks).toString()),set,cookie:set.split(';')[0]};
  }
  const admin=await call(true,'setup',{password:'P7'+randomBytes(24).toString('hex')});
  const fresh=await call(true,'pair',{},admin.cookie);
  const client=await call(false,'redeem',{code:fresh.body.code});
  assert.equal(client.status,200);
  assert.ok(client.set.endsWith('; Secure'));
  const status=await call(false,'status',null,client.cookie);
  assert.equal(status.body.ready,true);assert.equal(status.body.allowHttp,false);
  async function open(owner,cookie){
    const origin=owner?'nas.test':host;
    const opts=owner?{hostname:addr,port:nas,agent:false}:tls;
    const request=(owner?http:https).request({...opts,path:base+'stream/api/websockets',headers:{
      Host:origin,Origin:'https://'+origin,Cookie:cookie,Connection:'Upgrade',Upgrade:'websocket',
      ...(owner?{'X-Trim-Userid':'1001','X-Trim-Isadmin':'true','X-Forwarded-Proto':'https'}:{}),
      'Sec-WebSocket-Key':randomBytes(16).toString('base64'),'Sec-WebSocket-Version':'13'}});
    const upgraded=once(request,'upgrade',{signal:AbortSignal.timeout(3000)});request.end();
    const [response,socket]=await upgraded;
    assert.equal(response.statusCode,101);
    if(!owner)assert.equal(socket.authorized,true);
    socket.resume();
    return socket;
  }
  async function ping(socket,id){
    const mask=randomBytes(4);
    const data=once(socket,'data',{signal:AbortSignal.timeout(3000)});
    socket.write(Buffer.from([0x89,0x81,...mask,id^mask[0]]));
    const [pong]=await data;
    assert.deepEqual(pong,Buffer.from([0x8a,1,id]));
  }
  const a=await open(true,admin.cookie);
  const b=await open(false,client.cookie);
  const next=await call(true,'pair',{},admin.cookie);
  const third=await call(false,'redeem',{code:next.body.code});
  const c=await open(false,third.cookie);
  await Promise.all([ping(a,1),ping(b,2),ping(c,3)]);
  const closed=once(b,'close',{signal:AbortSignal.timeout(3000)});
  assert.equal((await call(false,'lock',{},client.cookie)).status,200);
  await closed;
  assert.equal((await call(false,'status',null,client.cookie)).body.unlocked,false);
  await Promise.all([ping(a,4),ping(c,5)]);
  const all=Promise.all([a,c].map(s=>once(s,'close',{signal:AbortSignal.timeout(3000)})));
  assert.equal((await call(true,'lock-all',{},admin.cookie)).status,200);
  await all;
  assert.equal((await call(false,'status',null,third.cookie)).body.unlocked,false);
});
