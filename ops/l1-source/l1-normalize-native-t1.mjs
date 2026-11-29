import {createHash} from 'node:crypto';
const sha=x=>createHash('sha256').update(x).digest('hex');
const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const must=(x,e)=>{if(!x)throw Error(e);};
const canonical=x=>x===null||typeof x!=='object'?JSON.stringify(x):Array.isArray(x)?'['+x.map(canonical).join(',')+']':'{'+Object.keys(x).sort().map(k=>JSON.stringify(k)+':'+canonical(x[k])).join(',')+'}';
const parse=b=>JSON.parse(b.toString('utf8').replace(/^\uFEFF/,''));
const bytes=x=>Buffer.from(JSON.stringify(x));
function hwm(x){
 must(Array.isArray(x?.tables)&&Number.isSafeInteger(x.totalRows),'native_hwm_shape');
 const out=new Map();
 for(const {table,rowCount,maxUpdatedAt} of x.tables){
  must(/^[a-z][a-z0-9_]*$/.test(table)&&!out.has(table)&&Number.isSafeInteger(rowCount)&&rowCount>=0&&(maxUpdatedAt===null||typeof maxUpdatedAt==='string'),'native_hwm_entry');
  out.set(table,{rowCount,maxUpdatedAt});
 }
 must([...out.values()].reduce((n,r)=>n+r.rowCount,0)===x.totalRows,'native_hwm_total');
 return Object.fromEntries(out);
}
// Only accepts native executor evidence plus an independently pinned snapshot seal.
// The seal is an explicit handoff contract, not invented from T1's timestamps.
export function normalizeNativeT1({nativeBytes,nativeTrustedSha,sealBytes,sealTrustedSha,tables}){
 must(Buffer.isBuffer(nativeBytes)&&hex(nativeTrustedSha)&&sha(nativeBytes)===nativeTrustedSha,'native_not_pinned');
 const n=parse(nativeBytes);
 must(!Object.hasOwn(n,'_provenance'),'reconstructed_receipt_not_native');
 must(Buffer.isBuffer(sealBytes)&&hex(sealTrustedSha)&&sha(sealBytes)===sealTrustedSha,'snapshot_seal_not_pinned');
 const seal=parse(sealBytes);
 const t=n.coordinatorReceipt, f=n.freezeReceipt, a=n.authority;
 must(n.schemaVersion==='d1-freeze-execution/v1'&&n.postFreezeAnomaly===false&&n.coverageMatrix?.cutoverBlocked===false&&hex(n.readinessBundleHash),'native_execution_receipt_incomplete');
 must(t?.type==='d1_freeze_drain_coordinator_receipt'&&t.from==='BWH_ACTIVE'&&t.to==='FROZEN'&&Number.isSafeInteger(t.fromEpoch)&&t.fromEpoch>=1&&t.toEpoch===t.fromEpoch+1&&
  a?.authority==='BWH'&&a.phase==='FROZEN'&&a.epoch===t.toEpoch&&n.transitionId===t.transitionId&&t.snapshotId===n.snapshotId,'native_transition_mismatch');
 must(f?.type==='bwh_freeze_receipt'&&f.version===1&&f.authority==='BWH'&&f.phase==='BWH_ACTIVE'&&f.epoch===t.fromEpoch&&f.snapshotId===n.snapshotId&&f.checkpointId===n.checkpointId&&f.writerQuiescenceAsserted===true&&f.outstandingJobs?.count===0&&f.outstandingJobs.jobs?.length===0,'native_pre_freeze_receipt_mismatch');
 const {receiptDigest,...unsigned}=f;
 must(hex(receiptDigest)&&sha(canonical(unsigned))===receiptDigest,'native_pre_freeze_digest');
 const h=n.executionEvidence?.steps?.a2Hwm;
 const p=hwm(f.highWaterMark), x=hwm(h?.first), y=hwm(h?.second);
 must(canonical(x)===canonical(y)&&canonical(p)===canonical(x),'native_hwm_drift');
 const c=h.credentialManifestHashes;
 must(hex(c?.lock)&&c.lock===c.first&&c.lock===c.second,'native_credential_drift');
 must(Array.isArray(tables)&&tables.length===30&&new Set(tables).size===30&&tables.every(k=>Object.hasOwn(p,k)),'native_hwm_scope');
 must(seal.kind==='l1-snapshot-seal-v1'&&seal.snapshotId===n.snapshotId&&seal.transitionId===n.transitionId&&seal.epoch===t.toEpoch&&seal.nativeFreezeSha===nativeTrustedSha&&hex(seal.sqliteSha)&&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(seal.cutoff)&&Number.isFinite(Date.parse(seal.cutoff))&&Date.parse(seal.cutoff)>=Date.parse(f.timestamp),'snapshot_seal_identity');
 const counts=Object.fromEntries(tables.map(k=>[k,p[k].rowCount]));
 const base={snapshot_id:n.snapshotId,snapshot_sha256:seal.sqliteSha,epoch:t.toEpoch,cutoff:seal.cutoff,nativeFreezeSha:nativeTrustedSha,sealSha:sealTrustedSha};
 const freezeReceiptBytes=bytes({...base,phase:'FROZEN',from_epoch:t.fromEpoch});
 const hwmReceiptBytes=bytes({...base,counts});
 const manifestBytes=bytes({format:'l1-snapshot-cutoff-v1',snapshotId:n.snapshotId,cutoff:seal.cutoff,snapshotSha:seal.sqliteSha,epoch:t.toEpoch,fromEpoch:t.fromEpoch,counts,freezeReceiptSha:sha(freezeReceiptBytes),hwmReceiptSha:sha(hwmReceiptBytes)});
 return {manifestBytes,derivedManifestSha:sha(manifestBytes),freezeReceiptBytes,hwmReceiptBytes};
}
