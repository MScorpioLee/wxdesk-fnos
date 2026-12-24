// The fnOS desktop uses its own Unix socket. For TCP, bind only localhost
// and the NAS's currently assigned LAN IPv4s, never a wildcard interface.
import {networkInterfaces} from 'node:os';
import {once} from 'node:events';
import {isIPv4} from 'node:net';

export function privateV4(input){
  const ip=input?.trim().replace(/^::ffff:/i,'');
  if(!isIPv4(ip))return false;
  const [a,b]=ip.split('.').map(Number);
  return a===10 || (a===172 && b>=16 && b<=31) || (a===192 && b===168);
}

const virtual=/^(?:docker|veth|virbr|podman|cni|flannel|kube|br-[a-f0-9]{12}(?:$|:)|tun\d|tap\d|wg\d|utun|tailscale|zt[a-z0-9]{8})/i;
export function lanIPv4(interfaces){
  const addresses=new Set();
  for(const [name,entries] of Object.entries(interfaces)){
    if(virtual.test(name))continue;
    for(const entry of entries||[]){
      if(!entry.internal && isIPv4(entry.address) && privateV4(entry.address))addresses.add(entry.address);
    }
  }
  return [...addresses];
}

// A separate server for each local address shares the same authenticated
// gateway and pairing state. Removing an address also drops upgraded sockets.
export function forwarding({port,proxy,makeLAN,interfaces=networkInterfaces,interval=15000,log=console.warn}){
  const live=new Map();
  let stopped=false,timer,updating;
  async function bind(server,host){
    const sockets=new Set();
    const record={server,sockets};
    live.set(host,record);
    server.on('connection',socket=>{
      if(stopped||live.get(host)!==record){socket.destroy();return}
      sockets.add(socket);
      socket.once('close',()=>sockets.delete(socket));
    });
    try{
      server.listen({host,port,exclusive:true});
      await once(server,'listening');
      if(stopped)remove(host);
    }catch(e){
      remove(host);
      throw e;
    }
  }
  function remove(host){
    const record=live.get(host);
    if(!record)return;
    live.delete(host);
    record.server.close();
    for(const socket of record.sockets)socket.destroy();
  }
  async function reconcile(initial){
    if(stopped)return;
    const wanted=lanIPv4(interfaces());
    for(const host of live.keys()){
      if(host!=='127.0.0.1'&&!wanted.includes(host))remove(host);
    }
    for(const host of wanted){
      if(stopped||live.has(host))continue;
      try{await bind(makeLAN(),host)}
      catch(error){
        if(initial&&error.code==='EADDRINUSE')throw error;
        log('局域网地址暂时无法监听，将自动重试。',error.code||'');
      }
    }
  }
  function refresh(initial=false){
    updating??=reconcile(initial).finally(()=>{updating=null});
    return updating;
  }
  function stop(){
    stopped=true;
    clearInterval(timer);
    for(const host of live.keys())remove(host);
  }
  return {
    async start(){
      try{
        await bind(proxy,'127.0.0.1');
        await refresh(true);
        if(!stopped){
          timer=setInterval(()=>refresh().catch(()=>log('读取网卡信息失败，将自动重试。')),interval);
          timer.unref();
        }
      }catch(error){stop();throw error}
    },
    refresh,stop,
    addresses:()=>[...live].filter(([host,entry])=>privateV4(host)&&entry.server.listening).map(([host])=>host),
  };
}
