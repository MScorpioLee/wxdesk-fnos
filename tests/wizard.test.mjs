import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdtemp,mkdir,readFile,readdir,realpath,rm,stat,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {createGateway,forwardHeaders} from '../fpk/app/gateway/server.mjs';

const root=fileURLToPath(new URL('../fpk/',import.meta.url));
const wizard=JSON.parse(await readFile(join(root,'wizard/install'),'utf8'));
const fields=wizard.flatMap(step=>step.items).filter(item=>item.field);
const defaults=Object.fromEntries(fields.map(item=>[item.field,item.initValue]));
const run=(file,env)=>promisify(execFile)('/bin/bash',[join(root,'cmd',file)],{
  env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin',...env},timeout:5000
});
const init=env=>run('install_init',{...defaults,...env});
const skip=!process.getuid?.()||!process.getgid?.();
const loop='127.0.0.1';
const port=18790;

async function dirs(t){
  const tmp=await mkdtemp('/tmp/wxi-');
  t.after(()=>rm(tmp,{recursive:true,force:true}));
  const dir=join(tmp,'private'),share=join(tmp,'share'),target=join(tmp,'target');
  for(const path of [dir,share,target])await mkdir(path,{mode:0o700});
  const install=env=>run('install_callback',{TRIM_PKGVAR:dir,TRIM_DATA_SHARE_PATHS:share,TRIM_APPDEST:target,
    TRIM_UID:String(process.getuid()),TRIM_GID:String(process.getgid()),...env});
  return {dir,share,target,install,env:{WXDESK_DIR:dir,WXDESK_SHARE:share,WXDESK_TARGET:target}};
}

test('the wizard asks for only one port, defaulting to 18790, and enforces the full valid range',async()=>{
  assert.deepEqual(fields.map(item=>item.field),['wizard_forward_port']);
  assert.equal(String(defaults.wizard_forward_port),String(port));
  assert.ok(fields[0].rules.some(rule=>rule.required===true));
  await init({});
  const pattern=new RegExp(fields[0].rules.find(rule=>rule.pattern).pattern);
  for(let i=0;i<70000;i++)assert.equal(pattern.test(String(i)),i>=1024&&i<=65535);
  for(const value of ['0','22','1023','65536','01234','+1234','1234 ','abc','1;echo','']){
    assert.equal(pattern.test(value),false);
    await assert.rejects(init({wizard_forward_port:value}));
  }
  for(const value of ['1024','12000','65535'])await init({wizard_forward_port:value});
  await init({wizard_forward_mode:'obsolete',wizard_lan_ip:'invalid'});
});

test('auto mode constructs both gateway and forwarding endpoints without binding any network socket',async t=>{
  const {dir}=await dirs(t);
  const gateway=await createGateway({stateDir:dir,internalPassword:randomBytes(32).toString('hex'),
    forwardMode:'auto',forwardPort:port});
  t.after(()=>{
    gateway.forwardServer?.close(()=>{});
    gateway.close(()=>{});
  });
  assert.equal(gateway.listening,false);
  assert.ok(gateway.forwardServer && gateway.forwardServer!==gateway);
  assert.equal(gateway.forwardServer.listening,false);
});

const forwarded=(h,peer,local)=>forwardHeaders(h,peer,local,'auto',port);
const forged={'x-trim-userid':'1001','x-trim-isadmin':'true','x-trim-token':'dummy'};
test('direct LAN access requires private peers and the exact local HTTP authority',()=>{
  for(const local of ['10.1.2.3','172.16.0.3','172.31.255.254','192.168.1.10']){
    const host=local+':'+port;
    const headers={host,origin:'http://'+host,...forged};
    assert.equal(forwarded(headers,'192.168.1.34',local),true);
    assert.equal(headers['x-real-ip'],'192.168.1.34');
    assert.equal(headers['x-forwarded-proto'],'http');
    assert.ok(!Object.keys(headers).some(key=>key.startsWith('x-trim-')));
  }
  for(const address of [loop,'::1','0.0.0.0','169.254.0.1','172.15.255.254','172.32.0.1','203.0.113.2']){
    assert.equal(forwarded({host:'192.168.1.10:18790'},address,'192.168.1.10'),false);
    assert.equal(forwarded({host:address+':'+port},'192.168.1.34',address),false);
  }
  const lan=extra=>forwarded({host:'192.168.1.10:18790',...extra},'192.168.1.34','192.168.1.10');
  assert.equal(lan({}),true);
  for(const host of ['other.test:18790','192.168.1.10','192.168.1.11:18790','192.168.1.10:21111'])
    assert.equal(lan({host}),false);
  for(const origin of ['https://192.168.1.10:18790','http://192.168.1.11:18790','http://192.168.1.10:21111'])
    assert.equal(lan({origin}),false);
  for(const key of ['forwarded','x-forwarded-for','x-real-ip','x-forwarded-host','x-forwarded-proto',
    'cf-connecting-ip','true-client-ip','via']){
    assert.equal(lan({[key]:key==='x-forwarded-proto'?'https':'10.1.2.3'}),false);
  }
  assert.equal(forwarded({host:'192.168.1.10:18790','x-real-ip':'192.168.1.34'},
    '203.0.113.22','192.168.1.10'),false);
});

test('auto accepts HTTPS proxy headers only for IPv4 loopback on both sides',()=>{
  const proxy={host:'desk.example.test:9443',origin:'https://desk.example.test:9443','x-forwarded-proto':'https'};
  const headers={...proxy,...forged};
  assert.equal(forwarded(headers,loop,loop),true);
  assert.ok(!Object.keys(headers).some(key=>key.startsWith('x-trim-')));
  assert.equal(forwarded({host:proxy.host,'x-forwarded-proto':'https'},loop,loop),true);
  for(const address of ['127.0.0.2','::1','10.1.2.3','203.0.113.8']){
    assert.equal(forwarded({...proxy},address,loop),false);
    assert.equal(forwarded({...proxy},loop,address),false);
  }
  for(const protocol of [undefined,'http','https,http','https, https'])
    assert.equal(forwarded({host:proxy.host,'x-forwarded-proto':protocol},loop,loop),false);
  for(const origin of ['http://desk.example.test:9443','https://desk.example.test','https://another.test:9443'])
    assert.equal(forwarded({...proxy,origin},loop,loop),false);
  assert.equal(forwarded({...proxy,'x-forwarded-for':loop,'x-real-ip':loop},
    '192.168.1.34','192.168.1.10'),false);
});

test('fresh installation creates only a port setting and inert private mounts',{skip},async t=>{
  const {dir,share,install}=await dirs(t);
  await install({});
  const internal=join(dir,'internal');
  assert.equal(await readFile(join(internal,'forward_port'),'utf8'),String(port));
  assert.deepEqual((await readdir(internal)).filter(key=>key.startsWith('forward_')),['forward_port']);
  for(const kind of ['profile','exchange'])
    assert.equal(await realpath(join(dir,'mounts',kind)),await realpath(join(dir,'mounts','empty-'+kind)));
  for(const path of [join(dir,'profile/home'),join(dir,'internal/mounts.ready'),join(share,'待发送')])
    await assert.rejects(stat(path),{code:'ENOENT'});
});

test('upgrade retains the port without wizard values and ignores invalid legacy mode and IP',{skip},async t=>{
  const {dir,install}=await dirs(t);
  const internal=join(dir,'internal');
  const readPort=()=>readFile(join(internal,'forward_port'),'utf8');
  await install({wizard_forward_port:'19341',wizard_forward_mode:'invalid',wizard_lan_ip:'not-an-ip'});
  assert.equal(await readPort(),'19341');
  assert.deepEqual((await readdir(internal)).filter(key=>key.startsWith('forward_')),['forward_port']);
  await writeFile(join(internal,'forward_mode'),'invalid-old-mode');
  await writeFile(join(internal,'forward_ip'),'not-an-ip');
  await install({});
  assert.equal(await readPort(),'19341');
  await assert.rejects(install({wizard_forward_port:'65536'}));
  assert.equal(await readPort(),'19341');
  await install({wizard_forward_port:'21111'});
  assert.equal(await readPort(),'21111');
  await install({});
  assert.equal(await readPort(),'21111');
});
