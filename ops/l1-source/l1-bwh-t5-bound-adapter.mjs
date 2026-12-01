import {readFileSync,realpathSync,statSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {resolve,join,basename} from 'node:path';
import {pathToFileURL} from 'node:url';
export const SERVICE='proxy-gateway-candidate.service';
const hex=s=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
const requireThat=(x,reason)=>{if(!x)throw Error(reason);};
const same=(a,b)=>a.dev===b.dev&&a.ino===b.ino;
const sha=p=>createHash('sha256').update(readFileSync(p)).digest('hex');
export async function loadPinnedRelease(root,expectedSha){
 const path=realpathSync(root);
 const c=join(path,'server','services','platform','d1-card9-freeze-drain-coordinator.mjs');
 requireThat(hex(expectedSha)&&sha(c)===expectedSha,'release_sha_mismatch');
 const Database=(await import(pathToFileURL(join(path,'node_modules','better-sqlite3','lib','index.js')))).default;
 const mod=await import(pathToFileURL(c));
 const {readWriterAuthority}=await import(pathToFileURL(join(path,'server','services','platform','single-writer-authority.mjs')));
 return {Database,readWriterAuthority,...mod};
}
function matchRun(run){
 requireThat(run&&/^s2s-d1-freeze-\d{8}-[a-z0-9]{6,30}$/.test(run.snapshotId??'')&&
 hex(run.freezeDigest)&&Number.isSafeInteger(run.fromEpoch)&&run.fromEpoch>0&&run.fromEpoch+1===run.frozenEpoch,'run_identity_invalid');
}
function inspect(db,api,run,expected){
 requireThat(api.verifyCoordinatorLog(db).valid===true,'invalid_coordinator_chain');
 const row=api.readWriterAuthority(db);
 const logs=api.readCoordinatorLog(db),tip=logs.at(-1), prior=logs.at(-2);
 const t1=expected==='FROZEN'?tip:prior;
 requireThat(t1?.transitionId==='T1'&&t1.snapshotId===run.snapshotId&&t1.from==='BWH_ACTIVE'&&t1.to==='FROZEN'&&t1.fromEpoch===run.fromEpoch&&
 t1.toEpoch===run.frozenEpoch&&t1.gateRefs?.freezeReceiptDigest===run.freezeDigest,'not_this_freeze_round');
 const epoch=run.frozenEpoch+(expected==='FROZEN'?0:1);
 requireThat(row?.authority==='BWH'&&row.phase===expected&&row.epoch===epoch&&row.receiptRef===tip.receiptRef,'durable_authority_mismatch');
 if(expected==='BWH_ACTIVE')requireThat(tip.transitionId==='T5'&&tip.snapshotId===run.snapshotId&&tip.from==='FROZEN'&&tip.to==='BWH_ACTIVE'&&tip.fromEpoch===run.frozenEpoch&&tip.toEpoch===epoch&&
 tip.gateRefs?.voidedFreezeReceiptRef===run.freezeDigest&&tip.previousDigest===t1.receiptDigest,'not_this_thaw_round');
 return {authority:row.authority,phase:row.phase,epoch,transition:tip.transitionId,snapshotId:run.snapshotId};
}
export function recover({dbPath,api,run,apply=false,expectedIdentity,reason='Restore BWH after authorized L1 source capture'}){
 matchRun(run);
 const path=realpathSync(resolve(dbPath)), fresh=()=>new api.Database(path,{readonly:true,fileMustExist:true,timeout:3000});
 requireThat(basename(path)==='subscription-control.sqlite','wrong_db_name');
 requireThat(expectedIdentity&&same(expectedIdentity,statSync(path,{bigint:true})),'database_inode_mismatch');
 const pre=fresh();try{inspect(pre,api,run,'FROZEN');}finally{pre.close();}
 if(!apply)return {phase:'FROZEN',approvedRound:true,productionChanged:false};
 requireThat(same(expectedIdentity,statSync(path,{bigint:true})),'database_inode_mismatch');
 const db=new api.Database(path,{fileMustExist:true,timeout:3000});
 try{
  db.transaction(()=>{
   inspect(db,api,run,'FROZEN');
   api.createFreezeDrainCoordinator(db,{snapshotId:run.snapshotId}).unfreeze({reason,voidedFreezeReceiptRef:run.freezeDigest});
   inspect(db,api,run,'BWH_ACTIVE');
  }).immediate();
 }finally{db.close();}
 requireThat(same(expectedIdentity,statSync(path,{bigint:true})),'database_inode_mismatch_after_change');
 const ro=fresh();try{return inspect(ro,api,run,'BWH_ACTIVE');}finally{ro.close();}
}

 // Read both the authority and coordinator tip in one SQLite read transaction.
 // An unchanged active row is never reported as terminal by this adapter.
export function observeBoundRound({dbPath,api,snapshotId,fromEpoch,expectedIdentity}){
 const path=realpathSync(resolve(dbPath));
 requireThat(basename(path)==='subscription-control.sqlite','wrong_db_name');
 const pinned=()=>expectedIdentity&&same(expectedIdentity,statSync(path,{bigint:true}));
 requireThat(pinned(),'database_inode_mismatch');
 const db=new api.Database(path,{readonly:true,fileMustExist:true,timeout:3000});
 try{
  const result=db.transaction(()=>{
   const chainValid=api.verifyCoordinatorLog(db).valid===true;
   const row=api.readWriterAuthority(db);
   const base={identityPinned:true,chainValid,authority:row?.authority,phase:row?.phase,epoch:row?.epoch};
   if(!chainValid || row?.authority!=='BWH'||!['BWH_ACTIVE','FROZEN'].includes(row?.phase))return base;
   if(row.phase==='BWH_ACTIVE'&&row.epoch===fromEpoch)return base;
   const logs=api.readCoordinatorLog(db),tip=logs.at(-1);
   const t1=row.phase==='FROZEN'?tip:logs.at(-2);
   const run={snapshotId,fromEpoch,frozenEpoch:fromEpoch+1,freezeDigest:t1?.gateRefs?.freezeReceiptDigest};
   if(!hex(run.freezeDigest)||t1?.snapshotId!==snapshotId)return {...base,transitionId:tip?.transitionId};
   try{
    const proof=inspect(db,api,run,row.phase);
    return {...base,...run,transitionId:proof.transition,exactT1Link:proof.transition==='T5'};
   }catch{return {...base,transitionId:tip?.transitionId};}
  })();
  requireThat(pinned(),'database_inode_mismatch_after_read');
  return result;
 }finally{db.close();}
}
