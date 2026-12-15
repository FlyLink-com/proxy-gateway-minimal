import {createHash,randomBytes} from 'node:crypto';
import {closeSync,fsyncSync,lstatSync,openSync,readFileSync,realpathSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
const id=/^s2s-d1-freeze-\d{8}-[a-z0-9]{6,30}$/;
const hex=/^[a-f0-9]{64}$/;
const must=(x,e)=>{if(!x)throw Error(e);};
const checked=(o,dbIdentity)=>o?.kind==='l1-restart-control-v1'&&o.dbIdentity===dbIdentity&&['idle','arming','armed'].includes(o.mode);
const bound=(w,r,phase,n,kind)=>w?.authority==='BWH'&&w.phase===phase&&w.epoch===n&&
 w.identityPinned===true&&w.chainValid===true&&(!kind||(w.transitionId===kind&&w.snapshotId===r.snapshotId&&hex.test(w.freezeDigest??'')));
export const digest=o=>createHash('sha256').update(JSON.stringify(o)).digest('hex');
export function transitionL1RestartState({state,dbIdentity,action,round,witness,attempted}){
 must(checked(state,dbIdentity),'guard_state_identity_unverified');
 const next=(mode,r)=>({kind:state.kind,dbIdentity,mode,...(r?{round:r}:{})});
 if(action==='arm'){
  must(state.mode==='idle'&&attempted===false&&id.test(round?.snapshotId??'')&&Number.isSafeInteger(round.fromEpoch)&&
   round.fromEpoch>0&&round.fromEpoch<Number.MAX_SAFE_INTEGER-2&&bound(witness,round,'BWH_ACTIVE',round.fromEpoch),'cannot_arm_this_round');
  return next('arming',{snapshotId:round.snapshotId,fromEpoch:round.fromEpoch});
 }
 const r=state.round;
 must(r&&id.test(r.snapshotId)&&Number.isSafeInteger(r.fromEpoch)&&round?.snapshotId===r.snapshotId&&round.fromEpoch===r.fromEpoch,'round_identity_changed');
 if(action==='confirm-t1'){
  must(state.mode==='arming'&&attempted===true&&bound(witness,r,'FROZEN',r.fromEpoch+1,'T1'),'exact_frozen_t1_missing');
  return next('armed',{...r,freezeDigest:witness.freezeDigest});
 }
 if(action==='confirm-recovered-t1'){
  must(state.mode==='arming'&&attempted===true&&bound(witness,r,'BWH_ACTIVE',r.fromEpoch+2,'T5')&&
    witness.fromEpoch===r.fromEpoch&&witness.exactT1Link===true,'exact_recovery_chain_required');
  return next('armed',{...r,freezeDigest:witness.freezeDigest});
 }
 if(action==='cancel-never-submitted'){
  must(state.mode==='arming'&&attempted===false&&bound(witness,r,'BWH_ACTIVE',r.fromEpoch),'attempt_or_authority_uncertain');
  return next('idle');
 }
 if(action==='finish-after-recovery'){
  must(state.mode==='armed'&&attempted===true&&bound(witness,r,'BWH_ACTIVE',r.fromEpoch+2,'T5')&&witness.exactT1Link===true&&
   witness.freezeDigest===r.freezeDigest&&witness.applicationRestored===true,'durable_t5_and_health_required');
  return next('idle');
 }
 throw Error('unsupported_guard_transition');
}

// App startup only reads, never owns this lock or writes state. Failure leaves the
// old hold in place. A stale lock is manual review, never self-cleared.
export function openRootGuard(dir){
 must(process.platform==='linux'&&process.geteuid()===0&&realpathSync(dir)===dir,'root_guard_directory_required');
 const root=lstatSync(dir);
 must(root.isDirectory()&&root.uid===0&&(root.mode&0o022)===0,'root_guard_directory_required');
 const path=join(dir,'state.json'), lock=join(dir,'.state.transition');
 const read=()=>{
  const st=lstatSync(path);
  must(st.isFile()&&st.uid===0&&(st.mode&0o022)===0&&realpathSync(path)===path,'root_guard_state_untrusted');
  return JSON.parse(readFileSync(path,'utf8'));
 };
 return Object.freeze({read, apply({expectedDigest,inputs}){
  const fd=openSync(lock,'wx',0o600);
  const tmp=join(dir,'.state.'+randomBytes(8).toString('hex'));
  try{
   const state=read();
   must(digest(state)===expectedDigest,'guard_state_compare_and_swap_failed');
   const next=transitionL1RestartState({...inputs,state});
   const f=openSync(tmp,'wx',0o644);
   try{writeFileSync(f,JSON.stringify(next)+'\n');fsyncSync(f);}finally{closeSync(f);}
   renameSync(tmp,path);
   const d=openSync(dir,'r');try{fsyncSync(d);}finally{closeSync(d);}
   return {state:next,sha:digest(next)};
  }finally{
   try{unlinkSync(tmp);}catch(e){if(e.code!=='ENOENT')throw e;}
   closeSync(fd);unlinkSync(lock);
  }
 }});
}
