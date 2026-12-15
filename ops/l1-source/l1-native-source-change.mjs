import {transitionL1RestartState,digest as stableDigest} from './l1-restart-state-control.mjs';
const must=(v,e)=>{if(!v)throw Error(e);};
const hex=/^[0-9a-f]{64}$/;
export function verifyNativeBinding({policy,active,guardState,ready,clock=Date.now}){
 const p=policy,r=p?.round,a=active,h=ready;
 must(p?.kind==='l1-source-window-v1'&&p.enableNativeSource===true&&hex.test(p.releaseSha??'')&&
  p.unit==='proxy-gateway-candidate.service'&&p.serviceUser==='proxy-gateway'&&
  p.socketPath==='/run/flylink-d1-source/ops.sock'&&typeof p.dbIdentity==='string'&&
  hex.test(p.expectedUnitSha??'')&&r&&Number.isSafeInteger(r.restoreBy)&&Number.isSafeInteger(r.verifyBy)&&
  clock()<r.restoreBy&&r.verifyBy>r.restoreBy,'native_source_policy_not_ready');
 must(a?.unit===p.unit&&a.active===true&&a.systemdSha===p.expectedUnitSha&&a.releaseSha===p.releaseSha&&
  a.dbIdentity===p.dbIdentity&&a.user===p.serviceUser,'native_source_host_mismatch');
 must(guardState?.kind==='l1-restart-control-v1'&&guardState.mode==='arming'&&guardState.dbIdentity===p.dbIdentity&&
  guardState.round?.snapshotId===r.snapshotId&&guardState.round?.fromEpoch===r.fromEpoch,'restart_hold_not_armed');
 must(h?.alive===true&&h.writeRecoveryArmed===true&&h.releasePinned===true&&h.databasePinned===true&&
  h.safeUntil==='until_outcome_known'&&h.independent===true&&h.snapshotId===r.snapshotId&&h.epoch===r.fromEpoch&&
  h.restoreBy===r.restoreBy&&h.verifyBy===r.verifyBy&&h.dbIdentity===p.dbIdentity&&Number.isSafeInteger(h.pid)&&h.pid>1&&
  h.pid!==a.pid,'independent_recovery_not_verified');
 return {ready:true,snapshotId:r.snapshotId,epoch:r.fromEpoch};
}
export function planRollback({state,dbIdentity,round,witness,attempted,oldRelease,oldUnitSha}){
 must(typeof oldRelease==='string'&&oldRelease.startsWith('/opt/proxy-gateway-minimal-candidate/releases/')&&!oldRelease.includes('..')&&
  hex.test(oldUnitSha??''),'rollback_baseline_not_pinned');
 const action=attempted===false?'cancel-never-submitted':attempted===true?'finish-after-recovery':'unknown';
 const final=transitionL1RestartState({state,dbIdentity,round,witness,attempted,action});
 return {kind:'L1_ROLLBACK_PLAN_ONLY',targetUnit:'proxy-gateway-candidate.service',previousRelease:oldRelease,previousUnitSha:oldUnitSha,
  expectedRestoredGuardState:final,changeOnlyThisRound:true,overwriteDatabase:false,deleteD1:false,mutationAuthorized:false};
}
export async function mountNativeSourceWindow({state,dbPath,expectedIdentity,runDir,principal,readPolicy,readActive,readGuard,readRecovery,install,clock=Date.now}){
 must([readPolicy,readActive,readGuard,readRecovery].every(f=>typeof f==='function'),'live_witness_callbacks_required');
 const policy=readPolicy(),active=readActive(),r=policy.round;
 must(active.pid===process.pid&&expectedIdentity&&policy.dbIdentity===String(expectedIdentity.dev)+':'+String(expectedIdentity.ino),
  'native_source_wrong_process');
 const identity=JSON.stringify(policy);
 const inspect=async()=>{
  must(JSON.stringify(readPolicy())===identity,'native_source_policy_changed');
  const live=readActive(), guard=readGuard(),ready=await readRecovery();
  const finalLive=readActive(), finalGuard=readGuard();
  must(JSON.stringify(live)===JSON.stringify(finalLive)&&JSON.stringify(guard)===JSON.stringify(finalGuard)&&JSON.stringify(readPolicy())===identity&&live.pid===process.pid,
   'native_source_witness_changed');
  verifyNativeBinding({policy,active:live,guardState:guard,ready,clock});
  return ready;
 };
 await inspect();
 if(!install)({installBwhSourceCli:install}=await import('../d1-source-app-binding.mjs'));
 return install({state,dbPath,expectedIdentity,runDir,principal,round:r,
  inspectRecovery:inspect,verifyLiveBinding:()=>{
   const a=readActive(),g=readGuard();
   return JSON.stringify(readPolicy())===identity&&a.pid===process.pid&&
    a.active===true&&a.unit===policy.unit&&a.user===policy.serviceUser&&a.systemdSha===policy.expectedUnitSha&&
    a.releaseSha===policy.releaseSha&&a.dbIdentity===policy.dbIdentity&&
    g.kind==='l1-restart-control-v1'&&g.dbIdentity===policy.dbIdentity&&['arming','armed'].includes(g.mode)&&
    g.round?.snapshotId===r.snapshotId&&g.round?.fromEpoch===r.fromEpoch;
  }});
}

export async function persistT1BeforeRecovery({guard,dbIdentity,round,readFrozen,hasAttempt,recover}){
 must(guard&&typeof guard.apply==='function'&&[readFrozen,hasAttempt,recover].every(x=>typeof x==='function'),'recovery_guard_binding_missing');
 const witness=await readFrozen();
 must(await hasAttempt()===true,'freeze_attempt_not_durably_claimed');
 must(witness?.phase==='FROZEN'&&witness.transitionId==='T1'&&witness.snapshotId===round.snapshotId&&
  witness.epoch===round.fromEpoch+1&&witness.authority==='BWH'&&witness.identityPinned===true&&witness.chainValid===true&&hex.test(witness.freezeDigest??''),'exact_frozen_t1_missing');
 let allowRestart=false;
 try{
  const before=await guard.read();
  let after=before;
  if(before.mode==='arming')after=(await guard.apply({expectedDigest:stableDigest(before),
   inputs:{action:'confirm-t1',dbIdentity,round,witness,attempted:true}})).state;
  const fresh=await guard.read();
  allowRestart=after.mode==='armed'&&after.dbIdentity===dbIdentity&&after.round?.snapshotId===round.snapshotId&&
   after.round?.fromEpoch===round.fromEpoch&&after.round?.freezeDigest===witness.freezeDigest&&
   stableDigest(fresh)===stableDigest(after);
 }catch{/* Recovery from exact T1 must not depend on availability of restart state storage. */}
 const outcome=await recover({...round,frozenEpoch:witness.epoch,freezeDigest:witness.freezeDigest});
 return {outcome,restartHoldVerified:allowRestart};
}