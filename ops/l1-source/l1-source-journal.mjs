// Crash-safe one-shot journal shared by the L1 operator and recovery process.
// Directory must be private, durable, and unique to the invocation.
import {createHash} from 'node:crypto';
import {openSync,readFileSync,writeFileSync,fsyncSync,closeSync,realpathSync,statSync} from 'node:fs';
import {join} from 'node:path';
const phases=new Set(['t1','t5','restart']);
const id=/^s2s-d1-freeze-\d{8}-[a-z0-9]{6,30}$/;
const sha=x=>createHash('sha256').update(x).digest('hex');
export function openRun(dir,snapshotId){
 if(!id.test(snapshotId))throw Error('invalid_snapshot_id');
 const root=realpathSync(dir),st=statSync(root);
 if(!st.isDirectory()||(process.platform!=='win32'&&(st.mode&0o077)!==0))throw Error('run_directory_not_private');
 function name(kind){if(!phases.has(kind))throw Error('invalid_stage');return join(root,snapshotId+'.'+kind+'.attempt');}
 function claim(kind){
  const fd=openSync(name(kind),'wx',0o600);
  try{writeFileSync(fd,JSON.stringify({kind,snapshotId,utc:new Date().toISOString()}));fsyncSync(fd);}
  finally{closeSync(fd);}
  if(process.platform!=='win32'){const d=openSync(root,'r');try{fsyncSync(d);}finally{closeSync(d);}}
 }
 function attempted(kind){try{readFileSync(name(kind));return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}}
 function archiveT1(bytes){
  if(!Buffer.isBuffer(bytes)||bytes.length===0||bytes.length>4_000_000)throw Error('invalid_receipt_size');
  const fd=openSync(join(root,snapshotId+'.t1.raw.json'),'wx',0o600);
  try{writeFileSync(fd,bytes);fsyncSync(fd);}
  finally{closeSync(fd);}
  if(process.platform!=='win32'){const d=openSync(root,'r');try{fsyncSync(d);}finally{closeSync(d);}}
  return sha(bytes);
 }
 return {claim,attempted,archiveT1};
}
// Service restarts are permitted once, only after independently observed, exact durable T5.
export async function restartOnce({journal,snapshotId,fromEpoch,observe,requestRestart,health,deadline,clock=Date.now}){
 const witness=x=>x?.snapshotId===snapshotId&&x?.authority==='BWH'&&x.phase==='BWH_ACTIVE'&&x.epoch===fromEpoch+2&&x.transitionId==='T5'&&x.exactT1Link===true;
 if(!Number.isSafeInteger(deadline)||!Number.isSafeInteger(fromEpoch)||clock()>=deadline||!witness(await observe()))throw Error('not_safe_to_restart');
 if(!journal.attempted('restart')){
  if(clock()>=deadline)throw Error('restart_deadline_elapsed');
  journal.claim('restart');
  try{await requestRestart({unit:'proxy-gateway-candidate.service',deadline});}catch{/* Resolve from independent status, never resubmit. */}
 }
 const p=await health({deadline});
 if(clock()>deadline||p?.newInstance!==true||p?.portsHealthy!==true||p?.httpHealthy!==true||p?.schedulerHealthy!==true||!witness(await observe()))throw Error('restart_outcome_unverified_do_not_repeat');
 return {restored:true,phase:'BWH_ACTIVE',epoch:fromEpoch+2};
}
