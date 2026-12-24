import {Socket} from 'node:net';
import {EventEmitter} from 'node:events';
import {join} from 'node:path';
import {readFileSync} from 'node:fs';
import {openProfiles} from './profiles.mjs';
import {createStorage} from './storage.mjs';
import {runtime,isImageSource} from './environment.mjs';

// A single inherited control channel. The supervisor has no TCP listener.
// Route updates by the supervisor's account ID, never by browser input.
export function routeProgress(control){
  const listeners=new Map();
  let pending='',closed=false;
  function close(){
    if(closed)return;
    closed=true;
    for(const c of listeners.values())c.emit('close');
    listeners.clear();
    control.destroy();
  }
  control.setEncoding('utf8').on('close',close).on('error',close);
  control.on('data',chunk=>{
    pending+=chunk;
    if(pending.length>131072)return close();
    let i;
    while((i=pending.indexOf('\n'))!==-1){
      const line=pending.slice(0,i);
      pending=pending.slice(i+1);
      try{
        const {profileId='1',...report}=JSON.parse(line);
        listeners.get(profileId)?.emit('data',JSON.stringify(report)+'\n');
      }catch{close();return}
    }
  });
  return {
    close,
    channel(id){
      if(typeof id!=='string'||!/^[1-9][0-9]?$/.test(id)||listeners.has(id))throw Error('Invalid profile');
      const events=new EventEmitter();
      events.setEncoding=()=>events;
      events.write=action=>{
        if(closed||typeof action!=='string')return;
        const command=/^(install|pause)(?: ([a-z]+))?\n$/.exec(action);
        if(!command)return;
        const [,verb,source='auto']=command;
        if(!isImageSource(source)||(verb==='pause'&&command[2]))return;
        // Account numbers come only from this channel, never the command.
        control.write(verb+(id==='1'?'':' '+id)+(source==='auto'?'':' '+source)+'\n');
      };
      events.destroy=()=>listeners.delete(id);
      listeners.set(id,events);
      if(closed)queueMicrotask(()=>events.emit('close'));
      return events;
    }
  };
}

export function workspaces({dir,target,share,fd,control,fnos,isLocal}){
  const store=openProfiles(dir);
  const records=store.list();
  const bus=control||fd?routeProgress(control??new Socket({fd:Number(fd),readable:true,writable:true})):null;
  const items=new Map();
  // Even for the same trusted admin, two accounts must never claim overlapping parents.
  const roots=new Map();
  for(const r of records){
    try{
      const saved=JSON.parse(readFileSync(join(r.dir,'gateway/storage.json'),'utf8'));
      roots.set(r.id,Object.values(saved.parents));
    }catch(e){if(e.code!=='ENOENT')roots.set(r.id,[])}
  }
  function attach({dir:home,id,name}){
    const conflicts=p=>[...roots].some(([other,paths])=>id!==other&&paths.some(
      q=>typeof q==='string'&&(p===q||p.startsWith(q+'/')||q.startsWith(p+'/'))));
    const storage=createStorage({dir:home,target,share,fnos,isLocal,conflicts,
      reserved:paths=>roots.set(id,paths)});
    const secret=readFileSync(join(home,'internal/password'),'utf8').trim();
    if(!/^[a-f0-9]{64}$/.test(secret))throw Error('Invalid desktop credential');
    const environment=bus?runtime({stateDir:join(home,'gateway'),storage,channel:bus.channel(id)}):undefined;
    const item={id,name,storage,environment,internalPassword:secret,upstreamSocket:join(home,'transport/desktop.sock')};
    items.set(id,item);
    return item;
  }
  for(const record of records)attach(record);
  return {
    items,
    add(name){return attach(store.add(name))},
    close(){
      for(const item of items.values()){item.environment?.close();item.storage.stop()}
      bus?.close();
    }
  };
}
