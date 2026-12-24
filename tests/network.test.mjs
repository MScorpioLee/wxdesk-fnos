import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {Readable} from 'node:stream';
import {test} from 'node:test';
import {randomBytes} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {forwarding,lanIPv4} from '../fpk/app/gateway/forwarding.mjs';
import {createGateway} from '../fpk/app/gateway/server.mjs';

const lan='192.168.7.8',other='10.23.1.4',loopback='127.0.0.1',port=19793;
const ipv4=(address,internal=false)=>({address,internal,family:'IPv4'});

class Binding extends EventEmitter {
  constructor(bindings,conflict){
    super();this.bindings=bindings;this.conflict=conflict;
  }
  listen({host,port:actual,exclusive}){
    assert.equal(actual,port);
    assert.ok(exclusive);
    assert.ok([lan,other,loopback].includes(host));
    this.host=host;
    queueMicrotask(()=>{
      if(this.conflict===host)return this.emit('error',Object.assign(Error('busy'),{code:'EADDRINUSE'}));
      this.listening=true;
      this.bindings.set(host,this);
      this.emit('listening');
    });
  }
  close(){this.listening=false;this.bindings.delete(this.host)}
}

test('one port follows actual private addresses, excluding public, loopback and container networks',async t=>{
  const bindings=new Map();
  let map={en0:[ipv4(lan),ipv4('203.0.113.40'),ipv4('169.254.1.1')],
    br0:[ipv4(other),ipv4(lan)],lo:[ipv4(loopback,true)],en1:[ipv4('192.168.6.1',true)],
    docker0:[ipv4('172.17.0.1')],'br-0123456789ab':[ipv4('172.18.0.1')],veth12345:[ipv4('10.0.0.1')],
    tun0:[ipv4('10.0.0.2')],en2:[{address:'fd00::2',family:'IPv6',internal:false}]};
  assert.deepEqual(lanIPv4(map),[lan,other]);
  const proxy=new Binding(bindings);
  const manager=forwarding({port,proxy,makeLAN:()=>new Binding(bindings),interfaces:()=>map});
  t.after(()=>manager.stop());
  await manager.start();
  assert.deepEqual([...bindings.keys()],[loopback,lan,other]);
  assert.deepEqual(manager.addresses(),[lan,other]);
  const old=bindings.get(lan);
  const socket=Object.assign(new EventEmitter(),{destroy(){this.destroyed=true}});
  old.emit('connection',socket);
  map={br0:[ipv4(other)]};
  await manager.refresh();
  assert.equal(socket.destroyed,true);
  assert.equal(old.listening,false);
  assert.deepEqual(manager.addresses(),[other]);
  map={};
  await manager.refresh();
  assert.deepEqual(manager.addresses(),[]);
  assert.equal(proxy.listening,true);
  map={bond0:[ipv4(lan)]};
  await Promise.all([manager.refresh(),manager.refresh()]);
  assert.deepEqual(manager.addresses(),[lan]);
  manager.stop();
  assert.equal(bindings.size,0);
});

test('initial conflict on one private interface releases all bindings',async()=>{
  const bindings=new Map();
  const manager=forwarding({port,proxy:new Binding(bindings),makeLAN:()=>new Binding(bindings,other),
    interfaces:()=>({en0:[ipv4(lan),ipv4(other)]})});
  await assert.rejects(manager.start(),{code:'EADDRINUSE'});
  assert.equal(bindings.size,0);
});

// Exercise the real handler with synthetic source addresses. No packets leave
// this process and no private-network endpoints are opened on the test Mac.
function send(server,channel,path,body,cookie){
  return new Promise((resolve,reject)=>{
    const direct=channel==='lan',owner=channel==='nas';
    const host=owner?other+':5667':direct?lan+':'+port:'desk.example.test';
    const req=Readable.from(body?[JSON.stringify(body)]:[]);
    req.method=body?'POST':'GET';req.url='/app/wxdesk/api/'+path;
    req.headers={host,'x-wxdesk':'1','content-type':'application/json',
      origin:(direct?'http':'https')+'://'+host,
      ...(!direct?{'x-forwarded-proto':'https'}:{}),...(cookie?{cookie}:{}),
      ...(owner?{'x-trim-isadmin':'true','x-trim-userid':'1001'}:{})};
    req.socket={localAddress:direct?lan:loopback,remoteAddress:direct?'192.168.7.5':loopback};
    const res={writeHead(status,headers){this.status=status;this.headers=headers},
      end(raw){resolve({status:this.status,data:JSON.parse(raw),cookie:this.headers['Set-Cookie']?.split(';')[0]})},
      destroy(){reject(Error('destroyed'))}};
    server.emit('request',req,res);
  });
}
test('three independent sessions share one desktop and only the owner may lock all or see invitations',async t=>{
  const stateDir=await mkdtemp(join(tmpdir(),'wxdesk-net-'));
  const app=await createGateway({stateDir,internalPassword:randomBytes(32).toString('hex'),
    upstreamSocket:join(stateDir,'sim.sock'),forwardMode:'auto',forwardPort:port,forwardAddresses:()=>[lan,other,lan,'203.0.113.1']});
  const direct=app.makeLAN(),proxy=app.forwardServer;
  t.after(async()=>{app.close();direct.close();proxy.close();await rm(stateDir,{recursive:true,force:true})});
  const password='A7-'+randomBytes(16).toString('hex');
  const admin=await send(app,'nas','setup',{password});
  assert.equal(admin.status,200);
  const lanStatus=await send(direct,'lan','status');
  assert.equal(lanStatus.data.allowHttp,true);
  assert.ok(!('addresses' in lanStatus.data));
  assert.equal((await send(proxy,'proxy','status')).data.allowHttp,false);
  const pair=await send(app,'nas','pair',{},admin.cookie);
  const urls=[other,lan].map(ip=>'http://'+ip+':'+port+'/app/wxdesk/');
  assert.deepEqual(pair.data.addresses,urls);
  assert.equal(pair.data.address,urls[0]);
  const session=await send(direct,'lan','redeem',{code:pair.data.code});
  assert.equal(session.status,200);
  assert.match(session.cookie,/^wxdesk_lan_paired=/);
  assert.equal((await send(proxy,'proxy','redeem',{code:pair.data.code})).status,403);
  assert.equal((await send(proxy,'proxy','status',null,session.cookie)).data.unlocked,false);
  const status=async (app,channel,token)=>(await send(app,channel,'status',null,token)).data;
  const owner=()=>status(app,'nas',admin.cookie);
  const local=()=>status(direct,'lan',session.cookie);
  assert.equal((await owner()).pairState,'used');
  assert.equal((await local()).sessionCount,2);
  assert.ok(!('pairState' in await local()));
  assert.ok(!('sessionCount' in lanStatus.data));
  const second=await send(app,'nas','pair',{},admin.cookie);
  assert.equal((await owner()).pairState,'pending');
  const secure=await send(proxy,'proxy','redeem',{code:second.data.code});
  const remote=()=>status(proxy,'proxy',secure.cookie);
  assert.equal(secure.status,200);
  assert.match(secure.cookie,/^__Secure-wxdesk_paired=/);
  assert.equal((await send(direct,'lan','redeem',{code:second.data.code})).status,403);
  assert.equal((await status(direct,'lan',secure.cookie)).unlocked,false);
  assert.equal((await send(direct,'lan','lock-all',{},session.cookie)).status,403);
  assert.equal((await send(proxy,'proxy','lock-all',{},secure.cookie)).status,403);
  for(const state of await Promise.all([owner(),local(),remote()])){
    assert.equal(state.unlocked,true);
    assert.equal(state.sessionCount,3);
  }
  assert.equal((await send(direct,'lan','lock',{},session.cookie)).status,200);
  assert.equal((await local()).unlocked,false);
  assert.equal((await owner()).sessionCount,2);
  assert.equal((await remote()).sessionCount,2);
  assert.equal((await send(app,'nas','lock',{},admin.cookie)).status,200);
  assert.equal((await owner()).unlocked,false);
  assert.equal((await remote()).sessionCount,1);
  const back=await send(app,'nas','unlock',{password});
  const pending=await send(app,'nas','pair',{},back.cookie);
  assert.equal((await send(app,'nas','lock-all',{},back.cookie)).status,200);
  assert.equal((await status(app,'nas',back.cookie)).unlocked,false);
  assert.equal((await remote()).unlocked,false);
  assert.equal((await send(direct,'lan','redeem',{code:pending.data.code})).status,403);
});
