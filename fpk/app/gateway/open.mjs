// Click-to-open. Only an authenticated controller that recently clicked can
// claim the desktop helper's event. Neither HTTP endpoint accepts a path.
import {trustedSocket,privateGet,maxBytes} from './clipboard.mjs';

const skew=300,windowMs=5000,leaseMs=120000;
const token=/^[0-9a-f]{32}$/;

export function openBody(raw){
  const m=/^[ \t\r\n]*\{[ \t\r\n]*"(nonce|id)"[ \t\r\n]*:[ \t\r\n]*"([a-f0-9]{32})"[ \t\r\n]*\}[ \t\r\n]*$/.exec(raw);
  return m && {[m[1]]:m[2]};
}

function validUri(uri){
  const prefix='file:///config/xwechat_files/';
  if(typeof uri!=='string'||uri.length>8192||!uri.startsWith(prefix)||/[^\x21-\x7e]|[?#]/.test(uri))return false;
  const parts=uri.slice(prefix.length).split('/');
  if(parts[1]!=='msg'||!(parts.length===4&&parts[2]==='file'||
      parts.length===5&&['file','video'].includes(parts[2])&&/^\d{4}-(0[1-9]|1[0-2])$/.test(parts[3])))return false;
  return [parts[0],parts.at(-1)].every(raw=>{
    const value=decodeURIComponent(raw);
    return value.trim()&&!value.startsWith('.')&&Buffer.byteLength(value)<=255&&
      !/[/\\:\p{Cc}\u2028-\u202e\u2066-\u2069\ufffd]|%[a-fA-F0-9]{2}/u.test(value);
  });
}

async function readEvent(up){
  if(up.statusCode===204)return;
  const h=up.headers;
  if(up.statusCode!==200||up.headersDistinct['content-type']?.length!==1||
      !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(h['content-type'])||
      'content-encoding' in h||'transfer-encoding' in h||!/^[1-9]\d{0,4}$/.test(h['content-length'])||
      Number(h['content-length'])>12288)throw Error();
  const chunks=[];
  for await(const part of up)chunks.push(part);
  const data=Buffer.concat(chunks);
  if(!up.complete||data.length!==Number(h['content-length']))throw Error();
  const value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(data));
  const {id,uri,size,at}=value;
  if(Object.keys(value).length!==4||typeof id!=='string'||!token.test(id)||!validUri(uri)||
      !Number.isSafeInteger(size)||size<1||size>maxBytes||!Number.isSafeInteger(at)||at<1)throw Error();
  return Object.freeze({id,uri,size,at});
}

// Passively read the short masked Selkies m/m2 text frames. Skip opaque
// payloads by length (including video, clipboard, binary and extended frames).
// No frame or position is logged, forwarded to the helper, or modified.
export function watchMouse(button){
  const header=Buffer.alloc(14),mouse=Buffer.alloc(96);
  let filled=0,need=2,left=0,pos=0,inspect=false,down=false,seq=0,disabled=false;
  function finish(){
    const m=/^m2?,-?\d{1,10},-?\d{1,10},(\d{1,10}),\d{1,10}(?:,(\d{1,20}))?$/.exec(mouse.toString('latin1',0,pos));
    if(!m)return;
    if(m[2]!==undefined){
      const next=Number(m[2]);
      if(!Number.isSafeInteger(next)||next<=seq)return;
      seq=next;
    }
    const mask=Number(m[1]);
    if(mask>0xffffffff)return;
    const pressed=Boolean(mask&1);
    if(pressed===down)return;
    down=pressed;
    button(pressed);
  }
  return data=>{
    if(disabled)return;
    let i=0;
    while(i<data.length){
      if(!left){
        const n=Math.min(need-filled,data.length-i);
        data.copy(header,filled,i,i+n);
        filled+=n;i+=n;
        if(filled<need)continue;
        const len=header[1]&127;
        if(!(header[1]&128)){disabled=true;return}
        need=(len===126?4:len===127?10:2)+4;
        if(filled<need)continue;
        left=len===126?header.readUInt16BE(2):len===127?Number(header.readBigUInt64BE(2)):len;
        if(!Number.isSafeInteger(left)){disabled=true;return}
        inspect=header[0]===0x81&&left>=9&&left<=mouse.length;
        pos=0;filled=0;need=2;
        if(!left)continue;
      }
      const n=Math.min(left,data.length-i);
      if(inspect){
        for(let j=0;j<n;j++){
          const c=data[i+j]^header[2+(pos%4)];
          if((pos===0&&c!==109)||(pos===1&&c!==44&&c!==50)){inspect=false;break}
          mouse[pos++]=c;
        }
      }
      i+=n;left-=n;
      if(inspect&&!left){finish();mouse.fill(0,0,pos)}
    }
  };
}

export function createOpener(relay){
  const accounts=new WeakMap(),clients=new WeakMap();
  let polling=0;
  function account(desk){
    if(!accounts.has(desk))accounts.set(desk,{streams:new Set(),events:new Map(),busy:false,blocked:0,next:0});
    return accounts.get(desk);
  }
  function client(session){
    if(!clients.has(session))clients.set(session,{tag:Symbol(),nonces:new Map()});
    return clients.get(session);
  }
  function press(state,stream,now){
    if(state.last&&state.last.tag!==stream.tag&&now-state.last.at<=windowMs+skew)
      state.blocked=now+windowMs+skew;
    state.last={tag:stream.tag,stream,at:now,released:false,blocked:now<state.blocked};
    return state.last;
  }
  function observe(session,socket,head,compressed=false){
    const state=account(session.desk),stream={tag:client(session).tag,compressed};
    state.streams.add(stream);
    let pressed;
    const read=watchMouse(down=>{
      const now=Date.now();
      if(down)pressed=press(state,stream,now);
      else if(pressed&&state.last===pressed){
        pressed.released=now-pressed.at<=2000;
        pressed.at=now;
        pressed=null;
      }
    });
    if(!compressed){
      if(head?.length)read(head);
      socket.on('data',read);
    }
    socket.once('close',()=>{
      state.streams.delete(stream);
      socket.off('data',read);
    });
  }
  function live(state,click){
    return click===state.last&&click.released&&!click.blocked&&state.streams.has(click.stream)&&
      (state.streams.size===1||![...state.streams].some(s=>s.compressed));
  }
  function prune(state,now){
    for(const [key,v] of state.events)if(now>=v.until)state.events.delete(key);
  }
  function release(session){
    const state=accounts.get(session.desk),tag=clients.get(session)?.tag;
    if(!state||!tag)return;
    // Retain only a spent ID, not the URI, after logout.
    for(const entry of state.events.values())if(entry.tag===tag)entry.event=undefined;
    clients.delete(session);
  }
  function claim(session,id){
    const tag=clients.get(session)?.tag,state=accounts.get(session.desk);
    if(!tag||!state||session.controller.signal.aborted||session.desk.storage?.available===false)return;
    const entry=state.events.get(id);
    if(entry?.tag===tag&&entry.event&&Date.now()<entry.until)return entry;
  }
  function list(session){
    const state=accounts.get(session.desk);
    if(!state)return [];
    prune(state,Date.now());
    return [...state.events.keys()].map(id=>claim(session,id)?.event).filter(Boolean);
  }
  function file(res,session,id,access,range){
    const item=claim(session,id);
    if(!item)return access.fail(404);
    return relay(res,session.desk,{id,size:item.event.size,identity:item.identity,range},access);
  }
  async function poll(res,session,nonce,{signal,isActive,fail,reply}){
    const state=account(session.desk),c=client(session),now=Date.now();
    const empty=()=>reply();
    if(typeof nonce!=='string'||!token.test(nonce))return fail(400);
    if(res.destroyed||signal.aborted||!isActive())return fail(401);
    let probe=c.pending;
    if(!probe||probe.nonce!==nonce){
      for(const [key,end] of c.nonces)if(now>=end)c.nonces.delete(key);
      if(c.nonces.has(nonce))return empty();
      if(c.nonces.size>=1024)return fail(429);
      c.nonces.set(nonce,now+leaseMs);
      c.pending=probe={nonce,start:now};
      // An extension that compresses even short mouse frames is opaque here.
      // Only the sole connected controller's authenticated click registration
      // can substitute, and never while another client could have triggered it.
      const [only]=state.streams;
      if(state.streams.size===1&&only.compressed&&only.tag===c.tag)
        press(state,only,now).released=true;
    }
    if(probe.used||now-probe.start>=windowMs||now<probe.start)return empty();
    const click=state.last;
    if(!click||click.tag!==c.tag||Math.abs(click.at-probe.start)>skew||!live(state,click))return empty();
    if(click.probe&&click.probe!==probe)return empty();
    click.probe=probe;
    // Give a concurrent controller's input a chance to arrive before claiming.
    if(now-Math.max(click.at,probe.start)<skew||state.busy||now<state.next||polling>=12)return empty();
    state.next=now+100;
    state.busy=true;polling++;
    const controller=new AbortController();
    const abort=()=>controller.abort();
    signal.addEventListener('abort',abort,{once:true});
    res.once('close',abort);
    const timer=setTimeout(abort,1200);
    let helper,up;
    try{
      helper=trustedSocket(session.desk.upstreamSocket,'open.sock');
      up=await privateGet(helper,'/event',controller.signal);
      const event=await readEvent(up);
      if(!isActive()||signal.aborted)return fail(401);
      if(res.destroyed)return;
      const time=Date.now();
      if(!event||controller.signal.aborted||!helper.verify()||!live(state,click)||c.pending!==probe||
         time>=probe.start+windowMs||event.at<Math.max(probe.start,click.at)-skew||event.at>time)return empty();
      prune(state,time);
      if(state.events.has(event.id))return empty();
      if(state.events.size>=256)return fail(429);
      probe.used=true;
      // The container starts its lease at event creation, not at the first poll.
      state.events.set(event.id,{tag:c.tag,event,identity:helper.identity,until:event.at+leaseMs});
      setTimeout(()=>prune(state,Date.now()),leaseMs).unref();
      reply(event);
    }catch{
      if(!res.destroyed&&!res.writableEnded)fail(signal.aborted?401:helper?502:503);
    }finally{
      clearTimeout(timer);
      signal.removeEventListener('abort',abort);
      res.off('close',abort);
      up?.destroy();helper?.close();
      state.busy=false;polling--;
    }
  }
  return {observe,poll,release,list,lookup:(session,id)=>claim(session,id)?.event,file};
}
