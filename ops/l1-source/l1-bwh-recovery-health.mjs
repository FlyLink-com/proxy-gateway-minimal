// Evaluate application recovery from the new invocation, not a stale health response.
import {readFileSync,realpathSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
const service='proxy-gateway-candidate.service';
const sha=p=>createHash('sha256').update(readFileSync(p)).digest('hex');
const text=(cmd,args)=>execFileSync(cmd,args,{encoding:'utf8',timeout:3000,maxBuffer:1_000_000});
const verified=x=>x?.active===true&&Number.isSafeInteger(x.pid)&&x.pid>1&&/^[a-f0-9]{32}$/.test(x.invocation??'');
const same=(a,b)=>verified(a)&&verified(b)&&a.pid===b.pid&&a.invocation===b.invocation;
export function readBwhInstance(){
 const fields=Object.fromEntries(text('/usr/bin/systemctl',['show',service,'-p','MainPID','-p','ActiveState','-p','InvocationID'])
    .trim().split('\n').map(l=>{const i=l.indexOf('=');return [l.slice(0,i),l.slice(i+1)];}));
 return {active:fields.ActiveState==='active',pid:Number(fields.MainPID),invocation:fields.InvocationID};
}
export function createBwhHealthProbe({releaseRoot,startSha,before,readInstance=readBwhInstance,
 run=text,fetchFn=fetch,checkRelease=(pid)=>realpathSync('/proc/'+pid+'/cwd')===releaseRoot&&
   sha(join(releaseRoot,'server','start.mjs'))===startSha,clock=Date.now,wait=sleep}){
 if(!verified(before)||!/^[a-f0-9]{64}$/.test(startSha??''))throw Error('restart_baseline_not_witnessed');
 return async ({deadline})=>{
  while(clock()<deadline){
   try{
    const x=readInstance();
    if(verified(x)&&before.invocation!==x.invocation&&before.pid!==x.pid&&checkRelease(x.pid)){
     const portsHealthy=[3456,18180].every(port=>run('/usr/bin/ss',['-H','-ltnp','sport = :'+port]).includes('pid='+x.pid+','));
     // Exact message scoped to this systemd invocation + PID. The pinned
     // deployed entrypoint logs it only after configured coordinator starts resolve.
     const started=run('/usr/bin/journalctl',['-q','--no-pager','-o','cat','_SYSTEMD_INVOCATION_ID='+x.invocation,
       '_PID='+x.pid,'--grep','^Proxy Gateway Console$']).split(/\r?\n/).includes('Proxy Gateway Console');
     if(portsHealthy&&started&&clock()<deadline){
      const res=await fetchFn('http://127.0.0.1:3456/api/health',{redirect:'error',cache:'no-store',signal:AbortSignal.timeout(Math.min(3000,Math.max(1,deadline-clock())))});
      if(res.status===200&&same(x,readInstance())&&clock()<deadline)
       return {newInstance:true,portsHealthy:true,httpHealthy:true,schedulerHealthy:true,
         schedulerEvidence:'configured_start_completed'};
     }
    }
   }catch{/* service may still be starting; retry read-only, never restart again */}
   if(clock()<deadline)await wait(Math.min(750,deadline-clock()));
  }
  throw Error('application_recovery_not_witnessed');
 };
}
