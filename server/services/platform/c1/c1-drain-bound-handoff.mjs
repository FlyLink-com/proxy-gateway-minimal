import {createHash, verify} from 'node:crypto';
import {encode} from './c1-target-offline.mjs';
import {createC1ScopedHandoff} from './c1-scoped-handoff.mjs';
import {DRAIN_COLLECTOR_SCHEMA_VERSION, DRAIN_EVIDENCE_TYPE, verifyDrainHwmObservations} from './c1-drain-collector.mjs';
import {verifyV5FreezeHwm} from './writer-freeze-receipt.mjs';

const fields=['intent','source','target','scope','version','snapshot','t1','manifest','frozenEpoch'];
const sha=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const count=x=>Number.isSafeInteger(x)&&x>=0;
const fail=code=>{throw Object.assign(new Error(code),{code});};

// The collector, not the operator, attests coverage of the node-side inventory.
// This gate verifies the attestation; it does not discover or drain real jobs.
//
// Gate-level detail enforcement (T07 #964): the gate verifies BOTH
// signatures — the 18-field record signature (as before) and the detail
// signature over encode(detail) with the same collector key — and binds
// the detail to this exact record: detail.recordDigest must equal the
// record digest, and the shared event fields (collectedAt/fencedReadAt,
// inventories, in-flight counts) must match the record. A missing detail
// signature, a wrong signature, a tampered detail, or a detail spliced
// in from another receipt all fail here, fail-closed. Only envelope
// version DRAIN_COLLECTOR_SCHEMA_VERSION is accepted: an older receipt
// (schemaVersion 1, no recordDigest binding) is refused with
// c1_drain_evidence_version_unsupported. It is preserved exactly as
// collected — never re-signed, never rewritten — and the only path to a
// gate-acceptable receipt is a fresh collection.
export function requireC1Drain({evidence,basis,collectorKey,expectedDigest,now}){
 const r=evidence?.record,s=evidence?.signature;
 if(!r||!basis||basis.scope!=='agent-only'||collectorKey?.type!=='public'||collectorKey.asymmetricKeyType!=='ed25519'||
    !(s instanceof Uint8Array)||s.length!==64||!sha(expectedDigest))fail('c1_drain_evidence_unavailable');
 if(evidence?.type!==DRAIN_EVIDENCE_TYPE||evidence?.schemaVersion!==DRAIN_COLLECTOR_SCHEMA_VERSION)fail('c1_drain_evidence_version_unsupported');
 const extra=['kind','capturedAt','fencedReadAt','sourceInventory','nodeInventory','inflight','completed','stopped','unresolved'];
 if(Object.keys(r).length!==fields.length+extra.length||[...fields,...extra].some(k=>!Object.hasOwn(r,k))||
    r.kind!=='c1-agent-drain-v1'||fields.some(k=>r[k]!==basis[k]||r[k]===undefined))fail('c1_drain_context_mismatch');
 const bytes=encode(r);
 if(!verify(null,bytes,collectorKey,s))fail('c1_drain_signature_invalid');
 const digest=createHash('sha256').update(bytes).digest('hex');
 if(digest!==expectedDigest)fail('c1_drain_digest_mismatch');
 if(!count(now)||!count(r.fencedReadAt)||!count(r.capturedAt)||
    r.fencedReadAt>r.capturedAt||r.capturedAt>now||now>=basis.expiresAt||
    !sha(r.sourceInventory)||!sha(r.nodeInventory))fail('c1_drain_time_or_inventory_invalid');
 if(![r.completed,r.stopped,r.inflight,r.unresolved].every(count)||
    r.completed+r.stopped!==r.inflight||r.unresolved!==0)fail('c1_drain_incomplete');
 // Detail enforcement (gate-level; fail-closed): the detail is part of
 // the attestation, not an annotation. Presence, digest, signature and
 // binding are all required; there is no legacy path in the gate.
 const d=evidence?.detail;
 if(!d||typeof d!=='object'||Array.isArray(d))fail('c1_drain_detail_missing');
 if(!sha(evidence.detailDigest))fail('c1_drain_detail_digest_mismatch');
 const ds=evidence.detailSignature;
 if(!(ds instanceof Uint8Array)||ds.length!==64)fail('c1_drain_detail_signature_missing');
 const detailBytes=encode(d);
 if(createHash('sha256').update(detailBytes).digest('hex')!==evidence.detailDigest)fail('c1_drain_detail_digest_mismatch');
 if(!verify(null,detailBytes,collectorKey,ds))fail('c1_drain_detail_signature_invalid');
 if(d.recordDigest!==digest||d.collectedAt!==r.capturedAt||d.fencedReadAt!==r.fencedReadAt||
    !d.inventories||d.inventories.sourceInventory!==r.sourceInventory||
    d.inventories.nodeInventory!==r.nodeInventory||!d.inflight||!d.inflight.counts||
    d.inflight.counts.inflight!==r.inflight||d.inflight.counts.completed!==r.completed||
    d.inflight.counts.stopped!==r.stopped||d.inflight.counts.unresolved!==r.unresolved)fail('c1_drain_detail_binding_mismatch');
 verifyDrainHwmObservations(d.hwm);
 return digest;
}

export function createDrainBoundC1Handoff({openSource,readSwitchReports,readDrain,collectorKey,expectedDrainDigest,readFreezeReceipt,readSourceHighWaterMark,now=Date.now,...opts}){
 if(typeof readDrain!=='function'||!sha(expectedDrainDigest)||typeof openSource!=='function'||
    typeof readSwitchReports!=='function'||collectorKey?.asymmetricKeyType!=='ed25519'||
    collectorKey.type!=='public'||collectorKey.equals(opts.publicKey)
    ||typeof readFreezeReceipt!=='function'||typeof readSourceHighWaterMark!=='function')fail('c1_drain_gate_unconfigured');
 const check=basis=>requireC1Drain({evidence:readDrain(basis),basis,collectorKey,expectedDigest:expectedDrainDigest,now:now()});
 // G2 check #1 (PR-5): prepare-time early stop. After the drain gate
 // passes and before any prepare signature is issued, the frozen HWM
 // is re-verified against the T1 receipt with the shared
 // verifyV5FreezeHwm. The receipt and the fresh HWM come from the
 // caller-bound callbacks (same pattern as readDrain): the caller
 // binds them to the real source database and the real T1 receipt, so
 // this layer never invents a receipt or a read. Any mismatch refuses
 // prepare here, before signCurrent writes the basis row. The
 // evidence object is the early-stop observation; the evidence cited
 // by the two-sided report and passed to switchToD1 is produced by
 // the report builder through the same verifyV5FreezeHwm (see the
 // integration fixture), and check #2 re-reads independently — so a
 // drift between prepare and T2 is still caught at commit time.
 const checkV5=(basis,drainDigest)=>{
   let freezeReceipt;
   try { freezeReceipt=readFreezeReceipt(basis); } catch { fail('freeze_v5_read_failed'); }
   let freshHwm;
   try { freshHwm=readSourceHighWaterMark(); } catch { fail('freeze_v5_read_failed'); }
   return verifyV5FreezeHwm(null,{snapshotId:basis.snapshot,freezeReceipt,frozenEpoch:basis.frozenEpoch,
     intent:basis.intent,drainDigest,observedBy:'v5-prepare',evidenceKind:'c1',freshHwm,
     now:()=>new Date(now()),expiresAt:basis.expiresAt,expectedReceiptDigest:basis.t1}).evidence;
 };
 return createC1ScopedHandoff({...opts,now,
   openSource:config=>{
     const source=openSource(config);
     return {...source,signCurrent(kind,basis){
       // Abort remains available before activation; a failed drain must not prevent T5.
       let drainDigest;
       if(kind==='prepare'||kind==='activate')drainDigest=check(basis);
       // Check #1 runs only for prepare: activate is signed after T2,
       // when the HWM invariant is already established by check #2.
       if(kind==='prepare')checkV5(basis,drainDigest);
       return source.signCurrent(kind,basis);
     }};
   },
   readSwitchReports(basis){
     const digest=check(basis);
     const reports=readSwitchReports(basis);
     if(typeof reports?.handover?.receiptRef!=='string'||!reports.handover.receiptRef)fail('c1_drain_handover_ref_missing');
     if(reports.v5PrepareEvidence?.drainDigest!==digest)fail('c1_drain_context_mismatch');
     return {...reports,handover:{...reports.handover,receiptRef:reports.handover.receiptRef+'#drain-sha256:'+digest}};
   }
 });
}
