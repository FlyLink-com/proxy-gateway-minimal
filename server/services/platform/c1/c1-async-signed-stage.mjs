import {mkdir, rmdir, lstat} from 'node:fs/promises';
import {isAbsolute, dirname} from 'node:path';
import {createHash} from 'node:crypto';
import {checkSignedTargetReceipt, encode} from './c1-target-offline.mjs';
import {checkFinalDelta} from './c1-final-delta-evidence.mjs';

const fail=code=>{throw Object.assign(new Error(code),{code});};

// Single BWH host, one fixed path in a dedicated service-owned directory.
// Never reclaim by timeout or PID: after a crash a remote write may have committed.
export function createC1HostLock(path) {
 if(typeof path!=='string'||!isAbsolute(path)||dirname(path)===path)fail('c1_lock_path_invalid');
 return async action=>{
   const parent=await lstat(dirname(path));
   if(!parent.isDirectory()||parent.isSymbolicLink()||
      (process.platform!=='win32'&&(parent.uid!==process.getuid()||(parent.mode&0o077)!==0)))fail('c1_lock_parent_invalid');
   try{await mkdir(path,{mode:0o700});}catch(error){
     if(error.code==='EEXIST')fail('c1_lock_held');
     throw error;
   }
   // Deliberately leave the lock on a throw, an unknown result, or process death.
   const result=await action();
   if(result?.retainLock!==true)await rmdir(path);
   return result;
 };
}

// The optional commit port is a trusted in-process BWH coordinator, not an HTTP
// endpoint. This stage never freezes BWH or opens the target's traffic/writer gate.
export function createC1SignedStage({pinned,publicKey,signFromSource,target,withHostLock,commitSource,readFinalDelta,finalTableScope,now=Date.now}={}){
 if(pinned?.scope!=='agent-only'||!['source','target','version','intent'].every(k=>typeof pinned[k]==='string'&&pinned[k])||
    publicKey?.type!=='public'||publicKey.asymmetricKeyType!=='ed25519'||
    typeof signFromSource!=='function'||typeof withHostLock!=='function'||
    typeof target?.read!=='function'||typeof target?.apply!=='function')fail('c1_signed_stage_unconfigured');
 if((commitSource!==undefined||readFinalDelta!==undefined||finalTableScope!==undefined)&&
    (typeof commitSource!=='function'||typeof readFinalDelta!=='function'||!Array.isArray(finalTableScope)||!finalTableScope.length||
    new Set(finalTableScope).size!==finalTableScope.length||!finalTableScope.every(x=>typeof x==='string'&&x)))fail('c1_signed_commit_unconfigured');
 const tables=new Set(finalTableScope);
 pinned=Object.freeze({...pinned});
 const stopped=code=>({status:'stopped',code,trafficOpened:false});
 const unknown=()=>({status:'unknown',retainLock:true,trafficOpened:false});
 return async (kind,rawBasis)=>{
   if(!['prepare','activate','abort','commit'].includes(kind))fail('c1_stage_invalid');
   const committing=kind==='commit';
   if(committing&&!commitSource)return stopped('c1_signed_commit_unconfigured');
   if(committing)kind='activate';
   const basis=Object.freeze({...rawBasis});
   if(!Object.keys(pinned).every(k=>basis[k]===pinned[k])||
      !Number.isSafeInteger(basis.initialEpoch)||basis.frozenEpoch!==basis.initialEpoch+1||
      !Number.isSafeInteger(basis.expiresAt))return stopped('c1_stage_basis_mismatch');
   const live=()=>{const t=now();return Number.isSafeInteger(t)&&t<basis.expiresAt;};
   return withHostLock(async ()=>{
     if(!live())return stopped('c1_stage_expired');
     let signed, proof;
     const getSigned=async expected=>{
       const result=await signFromSource(expected,basis);
       const signed={record:Object.freeze({...result.record}),signature:Buffer.from(result.signature)};
       const {kind:actual,sourceEpoch,sourcePhase,sourceProof,...signedBasis}=signed.record;
       if(actual!==expected||!encode(signedBasis).equals(encode(basis)))fail('c1_stage_receipt_mismatch');
       return {signed,...checkSignedTargetReceipt(signed.record,signed.signature,{publicKey,pinned})};
     };
     const prepareExpected=createHash('sha256').update(encode({...basis,kind:'prepare',sourceEpoch:basis.frozenEpoch,sourcePhase:'FROZEN',sourceProof:basis.t1})).digest('hex');
     const bound=r=>r?.target===pinned.target&&r.version===pinned.version&&r.intent===pinned.intent&&r.acceptedEpoch===0;
     const prepared=r=>bound(r)&&r.phase==='FROZEN'&&r.epoch===basis.frozenEpoch&&r.eventCount===1&&
       r.prepareProof===prepareExpected&&!r.activationProof&&!r.abortProof;
     let sourceAttempted=false;
     let sourceReceipt;
     let before;
     if(committing){
       try{if((await getSigned('prepare')).proof!==prepareExpected)return stopped('c1_stage_source_unverified');}
       catch{return stopped('c1_stage_source_not_frozen');}
       try{before=await target.read(basis.intent);}catch{return stopped('c1_stage_precheck_unavailable');}
       if(!prepared(before))return stopped('c1_stage_target_mismatch');
       let final;
       // G1 wiring (plan §9.1; G3 closed by Yi 2026-12-06): the same
       // four O-3 fields travel with the basis to the execution entry.
       // `prepareProof` is `prepareExpected` above — the same digest
       // the receipt path stored in the prepare event row.
       try{final=structuredClone(await readFinalDelta(basis,{
         frozenEpoch:basis.frozenEpoch,
         initialEpoch:basis.initialEpoch,
         basisHash:createHash('sha256').update(encode(basis)).digest('hex'),
         prepareProof:prepareExpected,
       }));}
       catch{return stopped('c1_stage_final_delta_unavailable');}
       const e=final?.expected;
       if(e?.snapshotId!==basis.snapshot||e?.freezeDigest!==basis.t1||e?.manifestDigest!==basis.manifest||
          e?.targetUuid!==basis.target||e?.workerVersion!==basis.version||!Array.isArray(e?.tableScope)||
          e.tableScope.length!==tables.size||!e.tableScope.every(name=>tables.has(name))||checkFinalDelta(final).verdict!=='PASS')
         return stopped('c1_stage_final_delta_mismatch');
       const finalProof=createHash('sha256').update(encode({expected:final.expected,source:final.source,replay:final.replay,target:final.target,comparison:final.comparison})).digest('hex');
       try{before=await target.read(basis.intent);}catch{return stopped('c1_stage_precheck_unavailable');}
       if(!prepared(before))return stopped('c1_stage_target_mismatch');
       if(!live())return stopped('c1_stage_expired');
       sourceAttempted=true;
       try{
         const result=await commitSource({basis,preparedTarget:Object.freeze({...before}),finalProof});
         sourceReceipt=result?.coordinatorReceipt?.receiptDigest;
       }
       catch{return unknown();}
       if(typeof sourceReceipt!=='string'||!/^[a-f0-9]{64}$/.test(sourceReceipt))return unknown();
     }
     try{({signed,proof}=await getSigned(kind));}
     catch(error){return sourceAttempted?unknown():stopped(error.code==='c1_stage_receipt_mismatch'?error.code:'c1_stage_source_unverified');}
     if(sourceAttempted&&signed.record.sourceProof!==sourceReceipt)return unknown();
     const proofKey={prepare:'prepareProof',activate:'activationProof',abort:'abortProof'}[kind];
     const matches=r=>bound(r)&&r.phase===signed.record.sourcePhase&&r.epoch===signed.record.sourceEpoch&&
       r[proofKey]===proof&&r.prepareProof===prepareExpected&&r.eventCount===(kind==='prepare'?1:2)&&
       (kind==='activate'?!r.abortProof:!r.activationProof)&&(kind==='prepare'?!r.abortProof:true);
     try{before=await target.read(basis.intent);}catch{return sourceAttempted?unknown():stopped('c1_stage_precheck_unavailable');}
     if(matches(before))return {status:'already-recorded',trafficOpened:false};
     const precondition=bound(before)&&!before.activationProof&&!before.abortProof&&(kind==='prepare'
       ?before.phase==='BWH_ACTIVE'&&before.epoch===basis.initialEpoch&&before.eventCount===0&&!before.prepareProof
       :prepared(before));
     if(!precondition)return sourceAttempted?unknown():stopped('c1_stage_target_mismatch');
     if(!live())return sourceAttempted?unknown():stopped('c1_stage_expired');
     try{await target.apply(signed);}catch{/* Resolve from durable readback, never retry. */}
     try{if(matches(await target.read(basis.intent)))return {status:'confirmed',trafficOpened:false};}
     catch{/* The post-write outcome is unknown. */}
     return unknown();
   });
 };
}
