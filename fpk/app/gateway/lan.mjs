// Some fnOS gateways pass only the authenticated identity and a host without
// its port. An auxiliary request verifies private network reachability on the
// real LAN listener. A proof is never a login or a source of fnOS identity.
import {randomBytes} from 'node:crypto';
import {privateV4} from './forwarding.mjs';

export function restoreNativePort(h,localAddresses=[]){
  if(!h.host)return;
  try{
    const page=new URL(h.origin||h.referer);
    if(!['http:','https:'].includes(page.protocol)||page.username||page.password||
        (page.hostname!==h.host&&page.host!==h.host))return;
    const socket=h.upgrade?.toLowerCase()==='websocket';
    const ref=h.referer&&new URL(h.referer);
    if(h.origin && (h.origin!==page.origin||
        (!socket && h['sec-fetch-site']!=='same-origin' && ref?.origin!==page.origin)))return;
    if(h['x-forwarded-proto']&&page.protocol!==h['x-forwarded-proto']+':'){
      // The native TLS listener may proxy the last hop over HTTP. Only
      // upgrade a confirmed private fnOS request to the stricter Secure
      // session. Never reinterpret HTTP as a public HTTPS connection.
      if(h['x-forwarded-proto']!=='http'||page.protocol!=='https:'||
         !localAddresses.includes(page.hostname)||!privateV4(page.hostname)||
         (h['sec-fetch-site']&&h['sec-fetch-site']!=='same-origin')||
         (h['x-forwarded-host']&&![page.hostname,page.host].includes(h['x-forwarded-host']))||
         h.via||(!socket&&!ref)||(ref&&(ref.origin!==page.origin||ref.username||ref.password)))return;
      h['x-forwarded-proto']='https';
    }
    h.host=page.host;
  }catch{}
}

function privateHost(value){
  if(!value||!/^\d+(?:\.\d+){3}(?::[1-9]\d{0,4})?$/.test(value))return;
  const [ip,port]=value.split(':');
  if(privateV4(ip)&&(!port||Number(port)<=65535))return ip;
}

export function lanChecks(addresses,port,base){
  const grants=new Map();
  const id=()=>randomBytes(24).toString('base64url');
  function candidate(h){
    const ip=privateHost(h.host);
    if(!ip||!addresses().includes(ip)||h.forwarded||h['cf-connecting-ip']||h['true-client-ip']||h.via)return;
    if(h['x-forwarded-host']&&privateHost(h['x-forwarded-host'])!==ip)return;
    if(h['x-forwarded-proto']&&h['x-forwarded-proto']!=='http')return;
    for(const raw of [h['x-real-ip'],h['x-forwarded-for']]){
      if(!raw)continue;
      for(const v of raw.split(',').map(x=>x.trim())){
        if(!privateV4(v)&&!['127.0.0.1','::1','unix:','@'].includes(v))return;
      }
    }
    return ip;
  }
  function expire(){
    for(const [key,g] of grants)if(g.until<=Date.now())grants.delete(key);
  }
  function verified(h){
    if(!candidate(h))return false;
    const matches=(h.cookie||'').split(';').map(x=>x.trim()).filter(x=>x.startsWith('wxdesk_network='));
    if(matches.length!==1)return false;
    const g=grants.get(matches[0].slice('wxdesk_network='.length));
    return Boolean(g&&!g.pending&&g.host===h.host&&g.uid===h['x-trim-userid']&&g.until>Date.now());
  }
  function issue(h){
    expire();
    if(!candidate(h)||grants.size>=256)return null;
    const key=id(),challenge=id();
    grants.set(key,{uid:h['x-trim-userid'],host:h.host,pending:challenge,until:Date.now()+20000});
    return {challenge,cookie:'wxdesk_network='+key+'; Path='+base+'; HttpOnly; SameSite=Strict; Max-Age=2400'};
  }
  function prove(req,challenge){
    const h=req.headers,{remoteAddress,localAddress}=req.socket;
    if(!privateV4(remoteAddress)||!privateV4(localAddress)||h.host!==localAddress+':'+port||
       typeof challenge!=='string'||!/^[a-zA-Z0-9_-]{32}$/.test(challenge)||h.cookie||h.authorization||
       ['forwarded','x-forwarded-for','x-real-ip','x-forwarded-host','x-forwarded-proto',
         'via','cf-connecting-ip','true-client-ip'].some(k=>k in h))return false;
    for(const g of grants.values()){
      if(g.pending!==challenge||g.until<=Date.now()||h.origin!=='http://'+g.host||
         privateHost(g.host)!==localAddress)continue;
      g.pending=null;
      g.until=Date.now()+2400000;
      return true;
    }
    return false;
  }
  return {candidate,issue,prove,verified,expire,clear:()=>grants.clear()};
}
