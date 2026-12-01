import {createHash, verify} from 'node:crypto';
import {encode} from './c1-target-offline.mjs';
import {createC1ScopedHandoff} from './c1-scoped-handoff.mjs';

const fields=['intent','source','target','scope','version','snapshot','t1','manifest','frozenEpoch'];
const sha=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const count=x=>Number.isSafeInteger(x)&&x>=0;
const fail=code=>{throw Object.assign(new Error(code),{code});};

// The collector, not the operator, attests coverage of the node-side inventory.
// This gate verifies the attestation; it does not discover or drain real jobs.
export function requireC1Drain({evidence,basis,collectorKey,expectedDigest,now}){
 const r=evidence?.record,s=evidence?.signature;
 if(!r||!basis||basis.scope!=='agent-only'||collectorKey?.type!=='public'||collectorKey.asymmetricKeyType!=='ed25519'||
    !(s instanceof Uint8Array)||s.length!==64||!sha(expectedDigest))fail('c1_drain_evidence_unavailable');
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
 return digest;
}

export function createDrainBoundC1Handoff({openSource,readSwitchReports,readDrain,collectorKey,expectedDrainDigest,now=Date.now,...opts}){
 if(typeof readDrain!=='function'||!sha(expectedDrainDigest)||typeof openSource!=='function'||
    typeof readSwitchReports!=='function'||collectorKey?.asymmetricKeyType!=='ed25519'||
    collectorKey.type!=='public'||collectorKey.equals(opts.publicKey))fail('c1_drain_gate_unconfigured');
 const check=basis=>requireC1Drain({evidence:readDrain(basis),basis,collectorKey,expectedDigest:expectedDrainDigest,now:now()});
 return createC1ScopedHandoff({...opts,now,
   openSource:config=>{
     const source=openSource(config);
     return {...source,signCurrent(kind,basis){
       // Abort remains available before activation; a failed drain must not prevent T5.
       if(kind==='prepare'||kind==='activate')check(basis);
       return source.signCurrent(kind,basis);
     }};
   },
   readSwitchReports(basis){
     const digest=check(basis);
     const reports=readSwitchReports(basis);
     if(typeof reports?.handover?.receiptRef!=='string'||!reports.handover.receiptRef)fail('c1_drain_handover_ref_missing');
     return {...reports,handover:{...reports.handover,receiptRef:reports.handover.receiptRef+'#drain-sha256:'+digest}};
   }
 });
}
