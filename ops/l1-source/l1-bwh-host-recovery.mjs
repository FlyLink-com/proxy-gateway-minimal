// BWH host-side bridge for an exact L1 invocation. No service restart and no
// network requests. The caller must stage it under a trusted local supervisor.
import {statSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {observeBoundRound,recover} from './l1-bwh-t5-bound-adapter.mjs';
import {openRun} from './l1-source-journal.mjs';
import {watchRecovery} from './l1-detached-recovery.mjs';

export function classifyRecoveryBoot({round,witness,attemptedT1,attemptedT5,now}){
 const w=witness;
 const exact=w?.identityPinned===true&&w.chainValid===true&&w.authority==='BWH'&&
  w.snapshotId===round.snapshotId&&w.fromEpoch===round.fromEpoch&&/^[a-f0-9]{64}$/.test(w.freezeDigest??'');
 if(attemptedT1&&exact&&w.phase==='BWH_ACTIVE'&&w.epoch===round.fromEpoch+2&&w.transitionId==='T5'&&w.exactT1Link===true)return 'restored';
 if(attemptedT5)return 'unknown_t5';
 if(attemptedT1)return exact&&w.phase==='FROZEN'&&w.epoch===round.fromEpoch+1&&w.transitionId==='T1'?'takeover':'unknown_t1';
 return now<round.restoreBy&&w?.identityPinned===true&&w.chainValid===true&&w.authority==='BWH'&&
  w.phase==='BWH_ACTIVE'&&w.epoch===round.fromEpoch?'fresh':'invalid';
}

export async function runBwhRecovery({round,dbPath,api,runDir,expectedIdentity,verifyInstance,
 verifySealed,ready,verifyRecoveryBinding,verifyTakeover,signal,interval=1000,clock=Date.now}) {
 if(typeof verifyInstance!=='function'||typeof verifySealed!=='function'||typeof ready!=='function')
  throw Error('host_runner_missing_callbacks');
 if(!round||!Number.isSafeInteger(round.fromEpoch)||round.fromEpoch<1||
   !Number.isSafeInteger(round.restoreBy))throw Error('host_runner_invalid_round');
 const st=statSync(runDir);
 if(process.platform!=='linux'||st.uid!==process.geteuid()||(st.mode&0o077)!==0)
  throw Error('host_runner_private_dir_required');
 const journal=openRun(runDir,round.snapshotId);
 const recoveryBinding=verifyRecoveryBinding??verifyInstance;
 const observe=()=>{
  recoveryBinding();
  return observeBoundRound({dbPath,api,expectedIdentity,snapshotId:round.snapshotId,fromEpoch:round.fromEpoch});
 };
 const initial=observe();
 const mode=classifyRecoveryBoot({round,witness:initial,attemptedT1:journal.attempted('t1'),attemptedT5:journal.attempted('t5'),now:clock()});
 if(mode==='fresh')verifyInstance();
 else if(mode==='takeover'||mode==='restored'){
  if(typeof verifyTakeover!=='function')throw Error('host_runner_takeover_not_bound');
  verifyTakeover(initial);
 }else throw Error('host_runner_'+mode);
 await ready({snapshotId:round.snapshotId,fromEpoch:round.fromEpoch,restoreBy:round.restoreBy,mode});
 if(mode==='restored')return {action:'restored'};
 return watchRecovery({
  round,observe,clock,interval,signal,sleep:delay,
  hasAttempt:()=>journal.attempted('t1'),
  sealed:witness=>verifySealed(round,witness),
  claimRecovery:()=>{
   try{journal.claim('t5');return true;}catch(e){if(e.code==='EEXIST')return false;throw e;}
  },
  recover:(run)=>{
   recoveryBinding();
   return recover({dbPath,api,expectedIdentity,run,apply:true});
  },
 });
}
