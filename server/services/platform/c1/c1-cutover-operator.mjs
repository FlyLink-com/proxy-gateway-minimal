// The release-side operator accepts the local rehearsal target and the
// verified remote D1 adapter (mode remote-d1); the verification evidence
// itself is external to this module (E4 v2 §7).
//
// Production `afterCommit` — definition (G1 step 1, landed 2026-12-06;
// boundary settled by Muse, accepted by Yi):
//   - The production callback is optional and defaults to absent: no
//     per-op production side effect is required. The checkpoint advance
//     happens inside the D1 batch and progress lands in the target D1's
//     `c1_delta_progress` table; neither goes through the callback.
//   - No design (E9 v2, E4 v2, D-7 ruling, three-batch ruling) requires
//     any per-op production side effect.
//   - If a caller ever supplies a callback, that caller (this operator /
//     wiring layer) owns its side effects; the adapter only accepts and
//     awaits it, and the plan §8.3 idempotency contract applies to it.
//   - With no side effects, plan §8.4 steps 2-4 have nothing to
//     enumerate or confirm and converge on "no side effects".
//   - Wiring (G1 step 1, landed 2026-12-06; G3 closed by Yi 2026-12-06:
//     the four O-3 fields are supplied by the handover channel):
//     `commit` passes the four fields to the injected `readFinalDelta`
//     (plan §9.1); the production implementation is
//     `createD1ReadFinalDelta` in `c1-d1-data-delta-adapter.mjs`, which
//     calls `runD1FinalDelta` and returns the five-segment delta.
import {createHash} from 'node:crypto';
import {encode} from './c1-target-offline.mjs';
import {checkFinalDelta} from './c1-final-delta-evidence.mjs';
const digest=x=>createHash('sha256').update(encode(x)).digest('hex');
const fail=code=>{throw Object.assign(new Error(code),{code});};
export function createC1Operator({mode,source,target,pinned,now=Date.now,withOperatorLock,readFinalDelta,diagnose=()=>{}}={}){
 if((mode!=='local-rehearsal'&&mode!=='remote-d1')||typeof source?.coordinator?.switchToD1!=='function'||typeof source?.state!=='function'||
    typeof source?.signCurrent!=='function'||typeof target?.read!=='function'||typeof target?.apply!=='function'||
    typeof withOperatorLock!=='function'||typeof diagnose!=='function'||!['source','target','scope','version'].every(k=>typeof pinned?.[k]==='string'&&pinned[k]))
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
 // D-1 (E4 v2 §2.1): the operator is async — `target.read` / `target.apply`
 // are async on the real D1 adapter. A sync fake target still works:
 // `await` passes a plain value through unchanged.
 // D-5 (E4 v2 §5.3): a failed read stays merged into `null` (stop_unknown),
 // but the swallowed error is reported through `diagnose` — code + intent +
 // target only, never a signature or receipt. A transport error with no
 // adapter code is reported as `c1_target_read_failed`.
 async function readTarget(basis){
   try {
     const x=await target.read(basis.intent);
     if(x?.target!==pinned.target||x?.version!==pinned.version||x?.verified!==true)return null;
     return x;
   } catch(e){diagnose({code:e?.code??'c1_target_read_failed',intent:basis.intent,target:pinned.target,where:'readTarget'});return null;}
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
 // E4 v2 §5.2: classify from BOTH the apply result and the independent
 // readback; the readback wins. The error is retained (S2) so a thrown
 // pre-write rejection is diagnosed instead of silently dropped. #9 (a
 // distinct "not submitted, retryable" report) is NOT implemented — no
 // report code for it exists yet (D-6) — so a throw still falls through
 // to readback classification below; the retained error only feeds the
 // diagnose event and never changes the classification.
 async function submitAndRead(basis,signed,phase){
   // try/catch (not the design's literal `.catch(...)` form) so a SYNC
   // target — whose apply returns a plain object with no `.catch` — keeps
   // working: `await` passes its value through unchanged (E4 v2 §4.3).
   // Semantics are identical for async targets.
   let applyError, applied = null;
   try { applied = await target.apply(signed); }
   catch(e){ applyError = e; }
   if(applyError)diagnose({code:applyError?.code??'c1_target_apply_failed',intent:basis.intent,target:pinned.target,where:'submitAndRead'});
   // #4 (D-6 accepted): `historical` means the target already holds this
   // proof in a state off this step's expected path.
   if(applied?.status==='historical')return report('stop_target_mismatch');
   if(applied?.status==='unknown')diagnose({code:'c1_target_apply_unknown',intent:basis.intent,target:pinned.target,where:'submitAndRead',status:'unknown'});
   const observed=await readTarget(basis);
   if(matches(observed,signed,phase))return report(phase==='FROZEN'?'prepared':'activated');
   // #6: `activation_pending` only when apply did NOT positively confirm
   // (unknown result or a throw) and the readback is still the pre-state.
   // #3: a confirmed / already-recorded apply that the readback
   // contradicts is `stop_unknown`, never `activation_pending`.
   if(applied?.status!=='confirmed'&&applied?.status!=='already-recorded'&&phase==='D1_ACTIVE'&&observed?.phase==='FROZEN'&&observed.epoch===basis.frozenEpoch&&observed.intent===basis.intent&&observed.prepareProof===prepareDigest(signed,basis))
     return report('activation_pending');
   return report('stop_unknown');
 }
 return {
   prepare:basis=>run(basis,async()=>{
     const x=await readTarget(basis);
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
   commit:(basis,reports)=>run(basis,async()=>{
     const x=await readTarget(basis);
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
     // G1 wiring (plan §9.1; G3 closed by Yi 2026-12-06): the four O-3
     // fields travel with the basis to the execution entry. `basisHash`
     // is `digest(basis)` and `prepareProof` is the `prepareDigest`
     // recomputation over the signed prepare record — both equal what
     // the receipt path stored in the prepare event row (verified
     // against `checkSignedTargetReceipt`); the entry never derives
     // them from `destination`. `afterCommit` stays absent (G1
     // boundary: no per-op production side effect is required).
     try { final=await readFinalDelta?.(basis,{
       frozenEpoch:basis.frozenEpoch,
       initialEpoch:basis.initialEpoch,
       basisHash:digest(basis),
       prepareProof:prepareDigest(prepare,basis),
     }); } catch(e){return report('stop_final_delta',{code:e?.code??'delta_evidence_unavailable'});}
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
   resume:basis=>run(basis,async()=>{
     const x=await readTarget(basis);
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
