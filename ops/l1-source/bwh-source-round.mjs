#!/usr/bin/env node
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const hex=/^[a-f0-9]{64}$/;
export function exactBwhWitness(round,w,leg) {
  const t5=leg==='T5';
  return w?.chainValid===true && w.identityPinned===true && w.authority==='BWH' &&
    w.snapshotId===round.snapshotId && w.fromEpoch===round.fromEpoch &&
    w.epoch===round.fromEpoch+(t5?2:1) && w.phase===(t5?'BWH_ACTIVE':'FROZEN') &&
    w.transitionId===leg && hex.test(w.freezeDigest??'') && (!t5||w.exactT1Link===true);
}

export async function runBwhRoundCommand(args, host, {clock=Date.now,sleep=delay,interval=300}={}) {
  if(args.length!==1||!['preflight','run','status'].includes(args[0])) throw Error('usage: bwh-source-round.mjs preflight | run | status');
  if(args[0]==='status') return host.status();
  const pre=await host.preflight();
  if(pre.ready!==true||args[0]==='preflight') return pre;
  const r=pre.round;
  if(!r||!Number.isSafeInteger(r.fromEpoch)||!(clock()<r.restoreBy&&r.restoreBy<r.verifyBy))
    return {state:'STOP',reason:'window_not_live'};
  const result={snapshotId:r.snapshotId,retry:false,loadAuthorized:false};
  // Claim before any socket mutation. The CLI never resends a timed-out T1.
  try{await host.claim(r);}catch{return {...result,state:'STOP',reason:'round_already_claimed_or_unverified'};}
  let submission, capture, t1, guardConfirmed=false;
  const sent=Promise.resolve().then(()=>host.submit(r)).then(x=>{submission=x;},()=>{submission={status:'outcome_unknown'};});
  void sent;
  while(clock()<r.verifyBy){
    let w;
    try{w=await host.observe(r);}catch{}
    if(!t1&&exactBwhWitness(r,w,'T1')){
      t1=w;
      try{await host.confirmT1(r,w);guardConfirmed=true;}catch{}
      if(clock()<r.restoreBy){
        capture=Promise.resolve().then(()=>host.capture(r)).catch(()=>({status:'source_rejected'}));
      }
    }
    if(exactBwhWitness(r,w,'T5')){
      if(!t1||!guardConfirmed||w.freezeDigest!==t1.freezeDigest)
        return {...result,state:'T5_VERIFIED_RESTART_HELD',epoch:w.epoch};
      const c=capture?await capture:{status:'not_captured'};
      let restored;
      try{restored=await host.restoreApplication(r,w);}catch{}
      if(restored?.restored!==true)return {...result,state:'T5_VERIFIED_APP_RESTORE_UNVERIFIED',epoch:w.epoch};
      const out={...result,state:c.status==='source_sealed'?'SOURCE_COMPLETE':'RESTORED_WITHOUT_SNAPSHOT',
        epoch:w.epoch,applicationRestored:true,sourceSealed:c.status==='source_sealed'};
      if(out.sourceSealed)out.snapshotSha=c.seal.snapshotSha;
      try{await host.record(out);}catch{return {...out,receiptPersisted:false};}
      return {...out,receiptPersisted:true};
    }
    if(!t1&&submission?.started===false&&await host.proveNoAttempt(r,w))
      return {...result,state:'STOP',reason:'t1_not_submitted'};
    if(clock()<r.verifyBy)await sleep(Math.min(interval,r.verifyBy-clock()));
  }
  return {...result,state:'OUTCOME_UNKNOWN',reason:'use_status_do_not_resubmit'};
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  try{
    const args=process.argv.slice(2);
    const {createHost, runPrivateChild}=await import('./l1-bwh-source-round-host.mjs');
    if(args[0]==='_private') await runPrivateChild(args.slice(1));
    else{
      const result=await runBwhRoundCommand(args,createHost());
      console.log(JSON.stringify(result));
      if(result.ready!==true&&!['SOURCE_COMPLETE','STATUS'].includes(result.state))process.exitCode=1;
    }
  }catch(e){
    console.error(e?.message?.startsWith('usage:')?e.message:'bwh_source_cli_failed_closed');
    process.exitCode=1;
  }
}
