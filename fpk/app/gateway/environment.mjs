// The inherited socket is private to this process and its supervisor. There
// is no HTTP bridge to Docker and a browser cannot supply an image or a path.
import {Socket} from 'node:net';
import {writeFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';

const phases=new Set(['checking','downloading','extracting','starting','error']);
const sources=new Set(['auto','hub','ghcr','system']);
export const isImageSource=source=>sources.has(source);
export function runtime({stateDir,storage,fd,channel}){
  if(!channel && !fd)return undefined;
  const control=channel??new Socket({fd:Number(fd),readable:true,writable:true});
  const marker=join(stateDir,'environment-installed');
  let state={phase:'idle'},pending='',changed=Date.now(),disconnected=false,running=false;
  let resume=existsSync(marker);
  let memoryBytes,measuredAt,backgroundSample,withoutView=Date.now();
  let streaming=false;
  const update=next=>{
    if(['checking','error','idle'].includes(next.phase)||next.started===true){
      memoryBytes=backgroundSample=undefined;
      withoutView=Date.now();
    }
    state=next;
    changed=Date.now();
  };
  function remember(){
    try{writeFileSync(marker,'1\n',{mode:0o600,flag:'wx'})}catch{}
  }
  function fail(){
    disconnected=true;
    running=false;
    update({phase:'error',message:'环境管理服务已停止，请在飞牛应用中心重新启动工作台。'});
  }
  control.on('error',fail).on('close',fail).setEncoding('utf8');
  control.on('data',data=>{
    pending+=data;
    if(pending.length>65536)return control.destroy();
    while(pending.includes('\n')){
      const idx=pending.indexOf('\n');
      const line=pending.slice(0,idx);
      pending=pending.slice(idx+1);
      try{
        const next=JSON.parse(line);
        // Samples are independent of startup progress. They must not reset
        // the stall timer or become a new state visible to paired clients.
        if(next.phase==='usage'){
          if(storage.available&&Number.isSafeInteger(next.memoryBytes)&&next.memoryBytes>=0){
            memoryBytes=next.memoryBytes;
            measuredAt=Date.now();
            // Keep one sample in RAM so reconnecting doesn't erase the
            // evidence of what the account used without a screen attached.
            if(!streaming&&measuredAt-withoutView>=60000)
              backgroundSample={bytes:memoryBytes,at:measuredAt};
          }
          continue;
        }
        if(!phases.has(next.phase))throw Error();
        if(next.phase==='starting'&&next.started===true&&storage.available)remember();
        if(!running||next.phase==='error')update(next);
        if(next.phase==='error')running=false;
      }catch{control.destroy();return}
    }
  });
  function install(source='auto'){
    if(!isImageSource(source)||disconnected||running||!storage.available||!['idle','error'].includes(state.phase))return false;
    resume=false;
    running=false;
    update({phase:'checking',message:'正在检查 Docker 和本地镜像…'});
    control.write(source==='auto'?'install\n':'install '+source+'\n');
    return true;
  }
  const timer=setInterval(()=>{
    if(resume&&storage.available&&state.phase==='idle')install();
    if(!storage.available&&(running||!['idle','error'].includes(state.phase))){
      resume=existsSync(marker);
      running=false;
      if(!disconnected)control.write('pause\n');
      update({phase:'idle'});
    }
  },1500);
  timer.unref();
  return {
    install,
    get phase(){return state.phase},
    get memoryBytes(){return storage.available&&Date.now()-measuredAt<60000?memoryBytes:undefined},
    setStreaming(active){
      if(streaming&&!active)withoutView=Date.now();
      streaming=active;
    },
    get backgroundSample(){
      const age=Date.now()-backgroundSample?.at;
      return storage.available&&age>=0&&age<1800000?backgroundSample:undefined;
    },
    close(){clearInterval(timer);control.destroy()},
    status(ready){
      if(ready){
        if(!running){
          running=true;
          remember();
        }
        return undefined;
      }
      if(disconnected)return {...state,stalled:false};
      if(running){
        running=false;
        update({phase:'starting',message:'微信画面暂时不可用，正在重新连接…'});
      }
      const age=Date.now()-changed;
      if(['checking','downloading','extracting'].includes(state.phase)&&age>180000)
        update({phase:'error',message:'长时间未收到安装进度，请检查 NAS 的 Docker 服务后重试。'});
      if(state.phase==='starting'&&age>150000)
        update({phase:'error',message:'微信桌面启动超时，请检查 NAS Docker 中的微信容器日志后重试。'});
      return {...state,stalled:!!state.stalled||(!['idle','error'].includes(state.phase)&&age>25000)};
    }
  };
}
