import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createServer,request} from 'node:http';
import {once} from 'node:events';
import {createDAV} from '../fpk/app/gateway/dav.mjs';

test('DAV volume is read-only, bound to one live session and one HTTPS origin',async t=>{
  const body=Buffer.from('document bytes');
  const item={id:'a'.repeat(32),uri:'file:///config/xwechat_files/account/msg/file/2026-12/letter%20%26%20report.PDF',
    size:body.length,at:Date.now()};
  const session={host:'mount.example:8888',proto:'https',forwardClient:true,controller:new AbortController()};
  const dav=createDAV({
    lookup:(s,id)=>s===session&&id===item.id?item:undefined,
    list:s=>s===session?[item]:[],
    file:(res,s,id,{isActive},range)=>{
      assert.equal(id,item.id);assert.equal(s,session);assert.ok(isActive());
      res.writeHead(range?206:200).end(range?body.subarray(range.start,range.end+1):body);
    }
  },s=>!s.controller.signal.aborted);
  const http=createServer((req,res)=>dav.handle(req,res));
  http.listen(0,'127.0.0.1');await once(http,'listening');
  t.after(()=>{http.closeAllConnections();http.close()});
  assert.equal(dav.issue({...session,proto:'http'}),null);
  assert.equal(dav.issue({...session,forwardClient:false}),null);
  const ticket=dav.issue(session);
  assert.equal(dav.issue(session),null);
  const other=dav.issue({...session,controller:new AbortController()});
  const root='/app/wxdesk/dav/'+ticket.id+'/';
  const leaf=item.id+'.pdf';
  async function send(method,path='',headers={},owner=ticket){
    const h={host:session.host,'x-forwarded-proto':'https',...headers};
    if(owner)h.authorization='Basic '+Buffer.from('wxdesk:'+owner.password).toString('base64');
    const q=request({method,path:root+path,host:'127.0.0.1',port:http.address().port,agent:false,headers:h});
    q.end();const [r]=await once(q,'response');const a=[];
    for await(const part of r)a.push(part);
    return {code:r.statusCode,headers:r.headers,data:Buffer.concat(a).toString()};
  }
  const noLogin=await send('OPTIONS','',{},null);
  assert.equal(noLogin.code,401);assert.equal(noLogin.headers['www-authenticate'],'Basic realm="WXDesk-'+ticket.id+'"');
  assert.equal((await send('OPTIONS')).headers.dav,'1');
  assert.equal((await send('GET',leaf,{},other)).code,401);
  assert.equal((await send('GET',leaf,{host:'other.example:8888'})).code,401);
  assert.equal((await send('GET',leaf,{'x-forwarded-proto':'http'})).code,404);
  assert.equal((await send('GET',leaf,{origin:'https://mount.example:8888'})).code,404);
  for(const verb of ['PUT','MOVE','MKCOL','DELETE','LOCK','COPY','PROPPATCH'])assert.equal((await send(verb)).code,405);
  assert.equal((await send('PROPFIND','',{depth:'infinity'})).code,403);
  const props=await send('PROPFIND','',{depth:'1'});
  assert.equal(props.code,207);assert.match(props.data,/letter &amp; report.PDF/);
  assert.ok(props.data.includes(root+leaf));
  assert.ok(!props.data.includes('xwechat_files')&&!props.data.includes(ticket.password));
  assert.ok(!(await send('PROPFIND','',{depth:'0'})).data.includes(leaf));
  assert.equal((await send('PROPFIND',leaf)).code,207);
  assert.equal((await send('HEAD',leaf)).headers['content-length'],String(body.length));
  assert.equal((await send('GET',leaf)).data,body.toString());
  for(const path of [leaf+'?token=xyz',leaf+'.txt','%2e%2e/secret','/etc/shadow','b'.repeat(32)+'.pdf'])
    assert.equal((await send('GET',path)).code,404);
  assert.equal((await send('GET',leaf,{range:'bytes=0-2'})).data,'doc');
  assert.equal((await send('GET',leaf,{range:'bytes=-5'})).data,'bytes');
  assert.equal((await send('GET',leaf,{range:'bytes=9-'})).data,'bytes');
  for(const range of ['bytes=0-1,4-5','bytes=999-','bytes=-0'])assert.equal((await send('GET',leaf,{range})).code,416);
  session.controller.abort();
  assert.equal((await send('GET',leaf)).code,401);
});
