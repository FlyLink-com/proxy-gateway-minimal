// The release-side operator is deliberately local-only until a verified remote D1 adapter exists.
import {createHash} from 'node:crypto';
import {encode} from './c1-target-offline.mjs';
import {checkFinalDelta} from './c1-final-delta-evidence.mjs';
const digest=x=>createHash('sha256').update(encode(x)).digest('hex');
const fail=code=>{throw Object.assign(new Error(code),{code});};
export function createC1Operator({mode,source,target,pinned,now=Date.now,withOperatorLock,readFinalDelta}={}){
 if(mode!=='local-rehearsal'||typeof source?.coordinator?.switchToD1!=='function'||typeof source?.state!=='function'||
    typeof source?.signCurrent!=='function'||typeof target?.read!=='function'||typeof target?.apply!=='function'||
    typeof withOperatorLock!=='function'||!['source','target','scope','version'].every(k=>typeof pinned?.[k]==='string'&&pinned[k]))
   fail('c1_operator_requires_local_rehearsal');
 const run=(basis,fn)=>withOperatorLock(()=>{
   for(const k of ['source','target','scope','version'])if(basis?.[k]!==pinned[k]) fail('c1_operator_binding_mismatch');
   if(!Number.isSafeInteger(basis.frozenEpoch)||!Number.isSafeInteger(basis.initialEpoch)||
      !Number.isSafeInteger(basis.expiresAt)||typeof basis.intent!=='string') fail('c1_operator_basis_invalid');
   return fn();
 });
 const deadline=(basis)=>{
   const t=now();
   if(!Number.isSafeInteger(t)||t>=basis.expiresAt)fail('c1_operator_window_expired');
 };
 function readTarget(basis){
   try {
     const x=target.read(basis.intent);
     if(x?.target!==pinned.target||x?.version!==pinned.version||x?.verified!==true)return null;
     return x;
   } catch {return null;}
 }
 function sourceState(){
   try{return source.state();}catch{return null;}
 }
 const prepareDigest=(signed,basis)=>digest({...signed.record,kind:'prepare',sourcePhase:'FROZEN',sourceEpoch:basis.frozenEpoch,sourceProof:basis.t1});
 // S1 (E4 v2 §2.1 point 4, direction (i)): an operator report of
 // `stop_unknown` must carry `retainLock:true` so that `createC1HostLock`
 // keeps the host lock instead of releasing it. Every other report is an
 // explicit terminal state and releases the lock.
 const report=(status,details={})=>status==='stop_unknown'
   ? {status,retainLock:true,trafficOpened:false,...details}
   : {status,trafficOpened:false,...details};
 function matches(x,signed,phase){
   return x?.phase===phase&&x.epoch===signed.record.sourceEpoch&&x.intent===signed.record.intent&&
     (phase==='FROZEN'?x.prepareProof:x.activationProof)===digest(signed.record);
 }
 function submitAndRead(basis,signed,phase){
   try {target.apply(signed);} catch { /* ACK is not authoritative, always read back. */ }
   const observed=readTarget(basis);
   if(matches(observed,signed,phase))return report(phase==='FROZEN'?'prepared':'activated');
   if(phase==='D1_ACTIVE'&&observed?.phase==='FROZEN'&&observed.epoch===basis.frozenEpoch&&observed.intent===basis.intent&&observed.prepareProof===prepareDigest(signed,basis))
     return report('activation_pending');
   return report('stop_unknown');
 }
 return {
   prepare:basis=>run(basis,()=>{
     const x=readTarget(basis);
     if(!x)return report('stop_unknown');
     const src=sourceState();
     if(!src)return report('stop_unknown');
     if(src.phase!=='FROZEN'||src.epoch!==basis.frozenEpoch)return report('stop_source_not_frozen');
     deadline(basis);
     if(x.phase==='FROZEN'){
      const signed=source.signCurrent('prepare',basis);
      return matches(x,signed,'FROZEN')?report('prepared'):report('stop_target_mismatch');
     }
     if(x.phase!=='BWH_ACTIVE'||x.epoch!==basis.initialEpoch||x.acceptedEpoch!==0)return report('stop_target_mismatch');
     return submitAndRead(basis,source.signCurrent('prepare',basis),'FROZEN');
   }),
   commit:(basis,reports)=>run(basis,()=>{
     const x=readTarget(basis);
     if(!x)return report('stop_unknown');
     const src=sourceState();
     if(!src)return report('stop_unknown');
     if(src.phase==='D1_ACTIVE')return report('requires_resume');
     if(!src)return report('stop_unknown');
     if(src.phase!=='FROZEN'||src.epoch!==basis.frozenEpoch)return report('stop_source_not_frozen');
     deadline(basis);
     if(x.phase!=='FROZEN'||x.epoch!==basis.frozenEpoch||x.intent!==basis.intent)return report('stop_target_mismatch');
     const prepare=source.signCurrent('prepare',basis);
     if(!matches(x,prepare,'FROZEN'))return report('stop_target_mismatch');
     let final;
     try { final=readFinalDelta?.(basis); } catch(e){return report('stop_final_delta',{code:e?.code??'delta_evidence_unavailable'});}
     if(!final?.expected||final.expected.snapshotId!==basis.snapshot||final.expected.freezeDigest!==basis.t1||
        final.expected.manifestDigest!==basis.manifest||final.expected.targetUuid!==basis.target||
        final.expected.workerVersion!==basis.version) return report('stop_final_delta',{code:'delta_context_mismatch'});
     const decision=checkFinalDelta(final);
     if(decision.verdict!=='PASS')return report('stop_final_delta',{code:decision.code});
     deadline(basis);
     const handover=reports?.handover;
     if(typeof handover?.receiptRef!=='string'||!handover.receiptRef) return report('stop_final_delta',{code:'delta_handover_ref_missing'});
     const finalProof=digest({expected:final.expected,source:final.source,replay:final.replay,target:final.target,comparison:final.comparison});
     const boundHandover={...handover,receiptRef:handover.receiptRef+'#final-delta-sha256:'+finalProof};
     try {source.coordinator.switchToD1({...reports,basis,handover:boundHandover});}
     catch(e){
       // A local throw is not sufficient proof of no commit; verify against the durable scoped ledger first.
       const after=sourceState();
       if(after?.phase==='D1_ACTIVE'&&after.epoch===basis.frozenEpoch+1)return report('requires_resume');
       if(after?.phase==='FROZEN'&&after.epoch===basis.frozenEpoch)return report('source_not_committed',{code:e?.code??'c1_switch_refused'});
       return report('stop_unknown');
     }
     const signed=source.signCurrent('activate',basis);
     const observedAt=now();
     if(!Number.isSafeInteger(observedAt)||observedAt>=basis.expiresAt)return report('activation_pending');
     return submitAndRead(basis,signed,'D1_ACTIVE');
   }),
   resume:basis=>run(basis,()=>{
     const x=readTarget(basis);
     if(!x)return report('stop_unknown');
     const src=sourceState();
     if(!src)return report('stop_unknown');
     if(src.phase!=='D1_ACTIVE'||src.epoch!==basis.frozenEpoch+1)return report('source_not_committed');
     const signed=source.signCurrent('activate',basis);
     if(matches(x,signed,'D1_ACTIVE'))return report('activated');
     if(x.phase!=='FROZEN'||x.epoch!==basis.frozenEpoch||x.intent!==basis.intent||
        x.prepareProof!==prepareDigest(signed,basis))
       return report('stop_target_mismatch');
     deadline(basis);
     return submitAndRead(basis,signed,'D1_ACTIVE');
   })
 };
}
