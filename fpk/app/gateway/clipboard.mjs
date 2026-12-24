// A client can identify a recent clipboard selection, never name a file. Only
// the container in that account's private transport directory can resolve it.
import {closeSync, constants, fstatSync, lstatSync, openSync} from 'node:fs';
import {request} from 'node:http';
import {dirname, isAbsolute, join} from 'node:path';
import {pipeline} from 'node:stream/promises';

export const maxBytes=512*1024*1024;
const headers={
  'Content-Type':'application/octet-stream',
  'Content-Disposition':'attachment',
  'Cache-Control':'private, no-store, max-age=0',
  'X-Accel-Buffering':'no',
  'Content-Security-Policy':"default-src 'none'; sandbox",
  'X-Content-Type-Options':'nosniff',
  'Referrer-Policy':'no-referrer'
};

// This one-field JSON grammar also rejects duplicate keys before JSON.parse
// could silently discard one. The gateway bounds the input to 4096 bytes.
export function clipboardBody(raw){
  const match=/^[ \r\n\t]*\{[ \r\n\t]*"fingerprint"[ \r\n\t]*:[ \r\n\t]*"([0-9a-f]{64})"[ \r\n\t]*\}[ \r\n\t]*$/.exec(raw);
  return match && {fingerprint:match[1]};
}

export function trustedSocket(desktop,name){
  if(!desktop||!isAbsolute(desktop)||!['clipboard.sock','open.sock'].includes(name))throw Error();
  const dir=dirname(desktop);
  const fd=openSync(dir,constants.O_DIRECTORY|constants.O_NOFOLLOW|constants.O_RDONLY);
  try{
    const owner=process.getuid();
    const root=fstatSync(fd,{bigint:true});
    // Pin the private directory on fnOS, even if a mount is replaced mid-request.
    const path=join(process.platform==='linux'?'/proc/self/fd/'+fd:dir,name);
    if(Buffer.byteLength(path)>103)throw Error();
    const inspect=()=>{
      const parent=lstatSync(dir,{bigint:true});
      if(!parent.isDirectory()||parent.uid!==BigInt(owner)||(parent.mode&0o077n)!==0n||
          parent.dev!==root.dev||parent.ino!==root.ino)throw Error();
      const st=lstatSync(path,{bigint:true});
      if(!st.isSocket()||st.uid!==parent.uid||st.dev!==parent.dev||st.nlink!==1n||
          (st.mode&0o022n)!==0n)throw Error();
      return st.ino;
    };
    const inode=inspect();
    return {path,identity:[root.dev,root.ino,inode].join(':'),verify:()=>inspect()===inode,close:()=>closeSync(fd)};
  }catch(err){closeSync(fd);throw err}
}

export function privateGet(socket,path,signal,fingerprint){
  return new Promise((resolve,reject)=>{
    if(!socket.path||!(path==='/event'||path==='/file'||/^\/file\/[a-f0-9]{32}$/.test(path)))throw Error();
    const out=request({socketPath:socket.path,agent:false,path,method:'GET',signal,
      headers:{Host:'localhost',...(fingerprint&&{'X-Wxdesk-Fingerprint':fingerprint})}},resolve);
    out.on('error',reject);
    out.once('upgrade',(_,peer)=>{peer.destroy();reject(Error())});
    // Do not write even the fingerprint if the endpoint changed while connecting.
    out.once('socket',peer=>peer.once('connect',()=>{
      try{if(!signal.aborted&&socket.verify())return out.end()}catch{}
      out.destroy(Error());
    }));
  });
}

function validResponse(up){
  const h=up.headers;
  return up.statusCode===200 && up.headersDistinct['content-type']?.length===1 &&
    h['content-type']?.toLowerCase()==='application/octet-stream' &&
    !('transfer-encoding' in h) && !('content-encoding' in h) &&
    /^(0|[1-9]\d{0,8})$/.test(h['content-length']) && Number(h['content-length'])<=maxBytes;
}

export function createFileRelay(){
  let transfers=0;
  const counts=new WeakMap();
  return async (res,desk,{fingerprint,id,size,identity,range},{signal,isActive,fail})=>{
    if(res.destroyed||signal.aborted||!isActive())return fail(401);
    if(id===undefined ? !/^[a-f0-9]{64}$/.test(fingerprint) :
        !/^[a-f0-9]{32}$/.test(id)||!Number.isSafeInteger(size)||size<1||size>maxBytes||!identity)return fail(400);
    if(range&&(!id||!Number.isSafeInteger(range.start)||!Number.isSafeInteger(range.end)||
        range.start<0||range.start>range.end||range.end>=size))return fail(416);
    const count=counts.get(desk)??0;
    if(count>=2||transfers>=4)return fail(429);
    counts.set(desk,count+1);
    transfers++;
    const controller=new AbortController();
    const abort=()=>controller.abort();
    const disconnected=()=>{if(!res.writableFinished)abort()};
    let timedOut=false,socket,up;
    const timeout=()=>{timedOut=true;abort()};
    const opening=setTimeout(timeout,10000);
    const deadline=setTimeout(timeout,600000);
    signal.addEventListener('abort',abort,{once:true});
    res.once('close',disconnected);
    try{
      socket=trustedSocket(desk.upstreamSocket,id?'open.sock':'clipboard.sock');
      if(id&&socket.identity!==identity)return fail(409);
      up=await privateGet(socket,id?'/file/'+id:'/file',controller.signal,id?undefined:fingerprint);
      clearTimeout(opening);
      if(!validResponse(up)||!socket.verify())return fail(502);
      if(controller.signal.aborted||!isActive())return fail(401);
      up.setTimeout(30000,timeout);
      const length=Number(up.headers['content-length']);
      if(id&&length!==size)return fail(409);
      const start=range?.start??0,stop=range?range.end+1:length;
      res.writeHead(range?206:200,{...headers,'Content-Length':stop-start,
        ...(id&&{'Accept-Ranges':'bytes'}),
        ...(range&&{'Content-Range':'bytes '+start+'-'+range.end+'/'+length})});
      // The helper serves a full, verified file. For DAV, discard just the
      // prefix and stop reading once the requested interval has been sent.
      await pipeline(async function* (){
        let bytes=0;
        for await (const chunk of up){
          const offset=bytes;
          bytes+=chunk.length;
          if(bytes>length||!isActive())throw Error();
          if(bytes>start)yield chunk.subarray(Math.max(0,start-offset),stop-offset);
          if(stop<length&&bytes>=stop)return;
        }
        if(bytes!==length||!up.complete)throw Error();
      },res,{signal:controller.signal});
    }catch{
      if(res.destroyed||res.writableEnded)return;
      if(res.headersSent)return res.destroy();
      fail(signal.aborted?401:timedOut?504:socket?502:503);
    }finally{
      clearTimeout(opening);
      clearTimeout(deadline);
      signal.removeEventListener('abort',abort);
      res.off('close',disconnected);
      up?.destroy();
      socket?.close();
      counts.set(desk,counts.get(desk)-1);
      transfers--;
    }
  };
}
