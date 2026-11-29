// BWH host-side bridge for an exact L1 invocation. No service restart and no
// network requests. The caller must stage it under a trusted local supervisor.
import {statSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {observeBoundRound,recover} from './l1-bwh-t5-bound-adapter.mjs';
import {openRun} from './l1-source-journal.mjs';
import {watchRecovery} from './l1-detached-recovery.mjs';

export async function runBwhRecovery({round,dbPath,api,runDir,expectedIdentity,verifyInstance,
 verifySealed,ready,verifyRecoveryBinding,signal,interval=1000,clock=Date.now}) {
 if(typeof verifyInstance!=='function'||typeof verifySealed!=='function'||typeof ready!=='function')
  throw Error('host_runner_missing_callbacks');
 if(!round||!Number.isSafeInteger(round.fromEpoch)||round.fromEpoch<1||
   !Number.isSafeInteger(round.restoreBy)||round.restoreBy<=clock())throw Error('host_runner_invalid_round');
 const st=statSync(runDir);
 if(process.platform!=='linux'||st.uid!==process.geteuid()||(st.mode&0o077)!==0)
  throw Error('host_runner_private_dir_required');
 const journal=openRun(runDir,round.snapshotId);
 if(journal.attempted('t1')||journal.attempted('t5'))throw Error('host_runner_stale_journal');
 const recoveryBinding=verifyRecoveryBinding??verifyInstance;
 const observe=()=>{
  recoveryBinding();
  return observeBoundRound({dbPath,api,expectedIdentity,snapshotId:round.snapshotId,fromEpoch:round.fromEpoch});
 };
 verifyInstance();
 const initial=observe();
 if(initial.chainValid!==true||initial.identityPinned!==true||initial.authority!=='BWH'||
   initial.phase!=='BWH_ACTIVE'||initial.epoch!==round.fromEpoch)throw Error('host_runner_baseline_mismatch');
 await ready({snapshotId:round.snapshotId,fromEpoch:round.fromEpoch,restoreBy:round.restoreBy});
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
