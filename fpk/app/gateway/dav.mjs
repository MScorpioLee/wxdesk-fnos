// Read-only WebDAV projection of this Mac's recently opened attachments.
// The random volume name identifies a mount, never authenticates a request.
// The login is independent of the browser cookie and dies with its session.
import {randomBytes,timingSafeEqual} from 'node:crypto';

const base='/app/wxdesk/dav/';
const valid=/^[a-f0-9]{32}$/;
const allow='OPTIONS, PROPFIND, HEAD, GET';
const security={'Cache-Control':'private, no-store, max-age=0','Referrer-Policy':'no-referrer',
  'Content-Security-Policy':"default-src 'none'; sandbox",'X-Content-Type-Options':'nosniff'};
const xml=text=>text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const empty=(res,code,extra={})=>{
  res.writeHead(code,{...security,'Content-Length':0,...extra});
  res.end();
};
function nameFor(item){
  try {
    const name=decodeURIComponent(item.uri.split('/').at(-1));
    if(!valid.test(item.id)||!Number.isSafeInteger(item.size)||item.size<1||item.size>512*1024*1024||
        !Number.isSafeInteger(item.at)||!name||name.startsWith('.')||Buffer.byteLength(name)>255||
        /[\/\\:\0-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/.test(name))return null;
    const ext=/\.([a-zA-Z0-9]{1,10})$/.exec(name)?.[1].toLowerCase();
    // Avoid putting chat account names, original filenames or credentials in
    // proxy access logs. The authorized display name is inside PROPFIND XML.
    if(!ext)return null;
    return {...item,name,leaf:item.id+'.'+ext};
  }catch{return null}
}

function response(root,item,created){
  const href=root+(item?.leaf??'');
  const time=new Date(item?.at??created);
  const props=[
    '<D:displayname>'+xml(item?.name??'微信附件')+'</D:displayname>',
    '<D:resourcetype>'+(item?'':'<D:collection/>')+'</D:resourcetype>',
    '<D:creationdate>'+time.toISOString()+'</D:creationdate>',
    '<D:getlastmodified>'+time.toUTCString()+'</D:getlastmodified>',
    item?'<D:getetag>"'+item.id+'"</D:getetag>':'',
    item?'<D:getcontentlength>'+item.size+'</D:getcontentlength>':'',
    '<D:getcontenttype>'+(item?'application/octet-stream':'httpd/unix-directory')+'</D:getcontenttype>',
    '<D:supportedlock/><D:lockdiscovery/>',
    item?'':'<D:quota-available-bytes>0</D:quota-available-bytes><D:quota-used-bytes>0</D:quota-used-bytes>'
  ].join('');
  return '<D:response><D:href>'+href+'</D:href><D:propstat><D:prop>'+props+
    '</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>';
}

function parseRange(s,length){
  const m=/^bytes=(\d{0,12})-(\d{0,12})$/.exec(s);
  if(!m||(!m[1]&&!m[2]))return null;
  const start=m[1]?Number(m[1]):Math.max(0,length-Number(m[2]));
  const end=m[1]&&m[2]?Math.min(Number(m[2]),length-1):length-1;
  return start<length&&end>=start?{start,end}:null;
}

export function createDAV(opener,active){
  const volumes=new Map(), bySession=new WeakMap();
  function issue(session){
    if(!active(session)||!session.forwardClient||session.proto!=='https')return null;
    const old=bySession.get(session);
    if(old){
      // One volume per paired session. Retry can rotate a failed mount.
      if(Date.now()-old.created<1500)return null;
      old.clear();
    }
    const id=randomBytes(16).toString('hex'), password=randomBytes(32).toString('hex');
    const secret=Buffer.from('Basic '+Buffer.from('wxdesk:'+password).toString('base64'));
    const clear=()=>{
      volumes.delete(id);
      bySession.delete(session);
      session.controller.signal.removeEventListener('abort',clear);
      secret.fill(0);
    };
    const volume={session,secret,created:Date.now(),clear};
    volumes.set(id,volume);bySession.set(session,volume);
    session.controller.signal.addEventListener('abort',clear,{once:true});
    return {id,password};
  }

  async function handle(req,res){
    const {headers:h,method,url}=req;
    const match=/^\/app\/wxdesk\/dav\/([a-f0-9]{32})(?:\/([a-f0-9]{32}\.[a-z0-9]{1,10})?)?$/.exec(url);
    if(!match||h.origin||h['sec-fetch-site']==='cross-site'||h['x-forwarded-proto']!=='https')return empty(res,404);
    const [,id,leaf]=match;
    const volume=volumes.get(id);
    const challenge=()=>empty(res,401,{'WWW-Authenticate':'Basic realm="WXDesk-'+id+'"'});
    const auth=Buffer.from(h.authorization??'');
    if(!volume||req.headersDistinct?.authorization?.length>1||auth.length!==volume.secret.length||
       !timingSafeEqual(auth,volume.secret))return challenge();
    const {session,created}=volume;
    const isActive=()=>volumes.get(id)===volume&&session.host===h.host&&active(session);
    if(!isActive())return challenge();
    if(method==='OPTIONS')return empty(res,200,{DAV:'1',Allow:allow,'MS-Author-Via':'DAV'});
    if(!['PROPFIND','GET','HEAD'].includes(method))return empty(res,405,{Allow:allow});
    const item=leaf?nameFor(opener.lookup(session,leaf.split('.')[0])):null;
    if(leaf&&item?.leaf!==leaf)return empty(res,404);
    if(method==='PROPFIND'){
      const depth=h.depth??'1';
      if(depth!=='0'&&depth!=='1')return empty(res,403);
      // Always return the fixed safe property set. Never parse untrusted XML.
      if(h['content-encoding']||Number(h['content-length'])>32768)return empty(res,413);
      let bytes=0;
      for await(const chunk of req)if((bytes+=chunk.length)>32768)return empty(res,413);
      if(!isActive())return challenge();
      const prefix=base+id+'/';
      let body='<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">'+response(prefix,item,created);
      if(!item&&depth==='1'){
        for(const event of opener.list(session).slice(-64)){
          const child=nameFor(event);
          if(child)body+=response(prefix,child,created);
        }
      }
      body+='</D:multistatus>';
      res.writeHead(207,{...security,DAV:'1','Content-Type':'application/xml; charset=utf-8','Content-Length':Buffer.byteLength(body)});
      return res.end(body);
    }
    if(!item)return empty(res,method==='HEAD'?200:405,{Allow:allow});
    const headers={'Accept-Ranges':'bytes','Last-Modified':new Date(item.at).toUTCString(),ETag:'"'+item.id+'"'};
    if(method==='HEAD'){
      res.writeHead(200,{...security,...headers,'Content-Type':'application/octet-stream','Content-Length':item.size});
      return res.end();
    }
    let range;
    if(h.range){
      range=parseRange(h.range,item.size);
      if(!range)return empty(res,416,{'Content-Range':'bytes */'+item.size});
    }
    for(const [key,value] of Object.entries(headers))res.setHeader(key,value);
    return opener.file(res,session,item.id,{signal:session.controller.signal,isActive,
      fail:code=>empty(res,code)},range);
  }
  return {issue,handle};
}
