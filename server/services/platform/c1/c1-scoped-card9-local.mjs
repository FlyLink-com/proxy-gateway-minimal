import {createHash,sign} from 'node:crypto';
import {encode} from './c1-target-offline.mjs';
import {createCard9EvidenceVerifier} from './c1-card9-evidence-offline.mjs';
import * as scopedAuthority from '../c1-agent-writer-authority.mjs';
import * as card9 from './d1-card9-freeze-drain-coordinator.mjs';
const deny=(code)=>{throw Object.assign(new Error(code),{code,statusCode:503});};
export function openScopedCard9Candidate(db,{snapshotId,now,scheduler,privateKey,pinned,readReports,readPreparedTarget,readT6Target}){
 if(privateKey?.asymmetricKeyType!=='ed25519'||!pinned||typeof readReports!=='function'||typeof readPreparedTarget!=='function') deny('c1_scope_unconfigured');
 db.exec(`CREATE TABLE IF NOT EXISTS c1_scoped_signed_basis(
    freeze_digest TEXT PRIMARY KEY, intent TEXT NOT NULL UNIQUE, basis_text TEXT NOT NULL
   );
   CREATE TRIGGER IF NOT EXISTS c1_scoped_basis_no_update BEFORE UPDATE ON c1_scoped_signed_basis
    BEGIN SELECT RAISE(ABORT,'c1_scoped_basis_immutable'); END;
   CREATE TRIGGER IF NOT EXISTS c1_scoped_basis_no_delete BEFORE DELETE ON c1_scoped_signed_basis
    BEGIN SELECT RAISE(ABORT,'c1_scoped_basis_immutable'); END;
   CREATE TRIGGER IF NOT EXISTS c1_scoped_basis_no_replace BEFORE INSERT ON c1_scoped_signed_basis
    WHEN EXISTS(SELECT 1 FROM c1_scoped_signed_basis WHERE freeze_digest=NEW.freeze_digest OR intent=NEW.intent)
    BEGIN SELECT RAISE(ABORT,'c1_scoped_basis_immutable'); END;`);
 pinned=Object.freeze({...pinned});
 const raw=card9.createFreezeDrainCoordinator(db,{snapshotId,now,scheduler,readT6Target});
 function inSourceLock(fn){return db.transaction(fn).immediate();}
 const coordinator={
   freeze:(args)=>inSourceLock(()=>raw.freeze(args)),
   issueSnapshotGateInstruction:(args)=>inSourceLock(()=>raw.issueSnapshotGateInstruction(args)),
   bindSnapshotManifest:(args)=>inSourceLock(()=>raw.bindSnapshotManifest(args)),
   voidSnapshotManifest:(args)=>inSourceLock(()=>raw.voidSnapshotManifest(args)),
   switchToD1({basis,...args}){
     if(!basis) deny('c1_scope_basis_mismatch');
     // Read the local target before the source transaction; production needs a trusted attestation and serialization across operators.
     const state=readPreparedTarget(basis);
     return inSourceLock(()=>{
       const accepted=db.prepare('SELECT basis_text FROM c1_scoped_signed_basis WHERE freeze_digest=?').get(basis.t1);
       if(accepted?.basis_text!==encode(basis).toString('utf8')||args.deltaReport?.reportDigest!==basis.delta||
          args.verificationReport?.reportDigest!==basis.verification) deny('c1_scope_basis_mismatch');
       const current=scopedAuthority.readWriterAuthority(db);
       if(current?.phase!=='FROZEN'||current.epoch!==basis.frozenEpoch) deny('c1_receipt_not_current');
       // G2 check #2, basis-bound half (PR-5): the raw coordinator
       // cannot see the basis, so the intent binding and the expiresAt
       // window are enforced here, where the basis is in scope. The
       // raw coordinator enforces the rest (report cross-check +
       // in-transaction re-read). Missing params are refused by the
       // raw coordinator (freeze_v5_receipt_unavailable /
       // freeze_v5_evidence_missing); this wrapper only adds the two
       // basis-bound checks when evidence is present.
       if(args.v5PrepareEvidence!==undefined){
         if(args.v5PrepareEvidence.intent!==basis.intent) deny('freeze_v5_round_mismatch');
         if(typeof args.v5PrepareEvidence.observedAt!=='number'||args.v5PrepareEvidence.observedAt>=basis.expiresAt) deny('freeze_v5_evidence_stale');
       }
       const prepared=signCurrent('prepare',basis).record;
       const proof=createHash('sha256').update(encode(prepared)).digest('hex');
       if(state?.target!==pinned.target||state.intent!==basis.intent||state.phase!=='FROZEN'||state.epoch!==basis.frozenEpoch||
          state.proof!==proof) deny('c1_target_prepare_unverified');
       return raw.switchToD1(args);
     });
   },
   unfreeze:(args)=>inSourceLock(()=>raw.unfreeze(args)),
   enterRecovery:(args)=>inSourceLock(()=>raw.enterRecovery(args)),
 };
 const verify=createCard9EvidenceVerifier({db,card9,readReports});
 function signCurrent(kind,basis){
  for(const k of ['source','target','scope','version']) if(!pinned[k]||basis[k]!==pinned[k]) deny('wrong_binding');
  if(basis.snapshot!==snapshotId||typeof basis.intent!=='string'||!Number.isSafeInteger(basis.initialEpoch)||
     typeof basis.checkpoint!=='string'||!Number.isSafeInteger(basis.frozenEpoch)) deny('c1_scope_basis_invalid');
  return inSourceLock(()=>{
   const current=scopedAuthority.readWriterAuthority(db);
   const expect={prepare:['FROZEN',basis.frozenEpoch],activate:['D1_ACTIVE',basis.frozenEpoch+1],abort:['BWH_ACTIVE',basis.frozenEpoch+1]};
   if(!Object.hasOwn(expect,kind) || !current||current.phase!==expect[kind][0]||current.epoch!==expect[kind][1]) deny('c1_receipt_not_current');
   const sourceProof=verify({kind,basis,current:{epoch:basis.frozenEpoch}});
   const basisText=encode(basis).toString('utf8');
   const accepted=db.prepare('SELECT basis_text FROM c1_scoped_signed_basis WHERE freeze_digest=?').get(basis.t1);
   if(accepted?.basis_text!==basisText){
     if(accepted||kind!=='prepare') deny('c1_scope_basis_mismatch');
     db.prepare('INSERT INTO c1_scoped_signed_basis VALUES(?,?,?)').run(basis.t1,basis.intent,basisText);
   }
   const record={...basis,kind,sourcePhase:current.phase,sourceEpoch:current.epoch,sourceProof};
   return {record,signature:sign(null,encode(record),privateKey)};
  });
 }
 function requireReturnBasis(basis){
   for(const key of ['source','target','scope','version'])if(basis?.[key]!==pinned[key])deny('wrong_binding');
   if(basis.snapshot!==snapshotId||!pinned.intent||basis.intent!==pinned.intent)deny('c1_scope_basis_mismatch');
   const accepted=db.prepare('SELECT basis_text FROM c1_scoped_signed_basis WHERE freeze_digest=?').get(basis.t1);
   if(accepted?.basis_text!==encode(basis).toString('utf8'))deny('c1_scope_basis_mismatch');
 }
 function readT6Return(operationId,basis){
   return inSourceLock(()=>{
     requireReturnBasis(basis);
     const operation=raw.readT6Return(operationId);
     if(operation&&(operation.intent!==basis.intent||operation.targetId!==basis.target||operation.targetVersion!==basis.version))
       deny('c1_return_binding_mismatch');
     return operation;
   });
 }
 function prepareT6Return(basis,input){
   return inSourceLock(()=>{
     requireReturnBasis(basis);
     raw.verifyLog();
     const activation=raw.readLog().find(entry=>entry.transitionId==='T2'&&entry.snapshotId===snapshotId
       &&entry.toEpoch===basis.frozenEpoch+1&&entry.gateRefs?.freezeReceiptDigest===basis.t1);
     if(!activation)deny('c1_return_activation_unverified');
     const activationRecord={...basis,kind:'activate',sourcePhase:'D1_ACTIVE',sourceEpoch:activation.toEpoch,sourceProof:activation.receiptDigest};
     const expected=createHash('sha256').update(encode(activationRecord)).digest('hex');
     if(input.activationProof!==expected)deny('c1_return_activation_unverified');
     return raw.prepareT6Return({...input,intent:basis.intent,targetId:basis.target,targetVersion:basis.version});
   });
 }
 function signT6Return(operationId,basis){
   return inSourceLock(()=>{
     const operation=readT6Return(operationId,basis);
     const current=scopedAuthority.readWriterAuthority(db);
     if(operation?.status!=='pending'||current?.phase!=='RECOVERY'||current.epoch!==operation.fromEpoch)
       deny('c1_receipt_not_current');
     const record={...basis,kind:'return',sourcePhase:current.phase,sourceEpoch:current.epoch,sourceProof:operation.operationId,
       recoveryEpoch:operation.fromEpoch,recoveryProof:operation.recoveryProof,activationProof:operation.activationProof,
       recoveryAcceptedEpoch:operation.recoveryAcceptedEpoch,returnExpiresAt:operation.returnExpiresAt};
     return {record,signature:sign(null,encode(record),privateKey)};
   });
 }
 const t6=typeof readT6Target==='function'?{prepareT6Return,readT6Return,signT6Return,
   claimT6ReturnAttempt:(operationId,proof)=>raw.claimT6ReturnAttempt(operationId,proof),
   finalizeT6Return:operationId=>raw.finalizeT6Return(operationId),
 }:{};
 return {...t6,coordinator,signCurrent,state:()=>scopedAuthority.readWriterAuthority(db),
   guarded(fn){return scopedAuthority.guardedTransaction(db,undefined,()=>{
    const result=fn();
    if(result&&typeof result.then==='function') deny('agent_scope_sync_required');
    return result;
   });}};
}
export const installLocalCard9AgentScope=scopedAuthority.ensureWriterAuthority;
