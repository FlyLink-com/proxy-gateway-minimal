// Seals a verified frozen SQLite copy. Never opens the source for writes.
import {openSync,closeSync,fsyncSync,writeFileSync,readFileSync,realpathSync,statSync,
  createReadStream,linkSync,unlinkSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {normalizeNativeT1} from './l1-normalize-native-t1.mjs';
const sha=x=>createHash('sha256').update(x).digest('hex');
const same=(a,b)=>a?.dev===b?.dev&&a?.ino===b?.ino;
const ensure=(x,m)=>{if(!x)throw Error(m);};
const plain=x=>/^[a-z][a-z0-9_]*$/.test(x);
const json=x=>Buffer.from(JSON.stringify(x));
function syncDir(path){if(process.platform!=='win32'){const d=openSync(path,'r');try{fsyncSync(d);}finally{closeSync(d);}}}
function writeOnce(p,bytes){
 const fd=openSync(p,'wx',0o600);
 try{writeFileSync(fd,bytes);fsyncSync(fd);}finally{closeSync(fd);}
}
export async function sealFrozenSnapshot({runDir,dbPath,expectedIdentity,api,round,nativeBytes,nativeTrustedSha,
 tables,observe,clock=Date.now}) {
 const root=realpathSync(runDir), st=statSync(root);
 ensure(st.isDirectory()&&(process.platform==='win32'||(st.uid===process.geteuid()&&(st.mode&0o077)===0)),'snapshot_dir_not_private');
 ensure(round&&/^s2s-d1-freeze-\d{8}-[a-z0-9]{6,30}$/.test(round.snapshotId)&&Number.isSafeInteger(round.restoreBy)&&
   Number.isSafeInteger(round.fromEpoch)&&round.epoch===round.fromEpoch+1&&Array.isArray(tables)&&tables.every(plain),'snapshot_scope_invalid');
 ensure(Buffer.isBuffer(nativeBytes)&&sha(nativeBytes)===nativeTrustedSha,'native_not_pinned');
 const n=JSON.parse(nativeBytes);
 ensure(n.snapshotId===round.snapshotId&&n.transitionId==='T1'&&n.authority?.epoch===round.epoch&&
   n.freezeReceipt?.receiptDigest===round.freezeDigest,'wrong_native_round');
 const source=realpathSync(dbPath);
 const prefix=join(root,round.snapshotId);
 const partial=prefix+'.partial.sqlite', final=prefix+'.sqlite', seal=prefix+'.seal.json';
 ensure(![partial,final,seal].includes(source),'snapshot_destination_is_source');
 const time=()=>ensure(clock()<round.restoreBy,'snapshot_deadline');
 const check=async()=>{
  time();
  const a=await observe();
  ensure(same(statSync(source,{bigint:true}),expectedIdentity)&&a?.chainValid===true&&a.identityPinned===true&&
    a?.authority==='BWH'&&a.phase==='FROZEN'&&a.transitionId==='T1'&&a.epoch===round.epoch&&
    a.snapshotId===round.snapshotId&&a.freezeDigest===round.freezeDigest,'snapshot_frozen_identity_changed');
  time();
 };
 function sealBytes(sqliteSha,cutoff){
  return json({kind:'l1-snapshot-seal-v1',snapshotId:round.snapshotId,transitionId:'T1',epoch:round.epoch,
    nativeFreezeSha:nativeTrustedSha,sqliteSha,cutoff,freezeDigest:round.freezeDigest});
 }
 function normalize(sealBytes){
   return normalizeNativeT1({nativeBytes,nativeTrustedSha,sealBytes,sealTrustedSha:sha(sealBytes),tables});
 }
 // Fail before copying if the genuine receipt, HWM or credential witness is not valid.
 const preliminary=normalize(sealBytes('0'.repeat(64),new Date(clock()).toISOString()));
 const expectedCounts=JSON.parse(preliminary.manifestBytes).counts;
 const expectedHwm=Object.fromEntries(n.freezeReceipt.highWaterMark.tables.map(row=>[row.table,row.maxUpdatedAt]));
 await check();
 writeOnce(partial,Buffer.alloc(0)); // reserve an exclusive name, never replace
 const live=new api.Database(source,{readonly:true,fileMustExist:true,timeout:3000});
 try{
   live.pragma('query_only = ON');
   await live.backup(partial,{progress:()=>{time();return 128;}});
 } finally{live.close();}
 await check();
 // Only the private copy may be opened read-write to make it standalone.
 const copy=new api.Database(partial,{fileMustExist:true,timeout:3000});
 try{
  ensure(copy.pragma('journal_mode = DELETE',{simple:true})==='delete','snapshot_not_standalone');
  ensure(copy.pragma('quick_check',{simple:true})==='ok','snapshot_quick_check_failed');
  const row=api.readWriterAuthority(copy);
  ensure(row?.authority==='BWH'&&row.phase==='FROZEN'&&row.epoch===round.epoch,'snapshot_copy_wrong_authority');
  for(const table of tables){
   time();
   const hasUpdatedAt=copy.pragma('table_info('+table+')').some(col=>col.name==='updated_at');
   const r=copy.prepare('select count(*) as c'+(hasUpdatedAt?', max(updated_at) as m':'')+' from '+table).get();
   ensure(r.c===expectedCounts[table]&&(r.m==null?null:String(r.m))===expectedHwm[table],'snapshot_copy_hwm_mismatch');
  }
 }finally{copy.close();}
 const fd=openSync(partial,'r');try{fsyncSync(fd);}finally{closeSync(fd);}
 const h=createHash('sha256');
 for await(const chunk of createReadStream(partial)){time();h.update(chunk);}
 const sqliteSha=h.digest('hex');
 await check();
 const bytes=sealBytes(sqliteSha,new Date(clock()).toISOString());
 const normalized=normalize(bytes);
 linkSync(partial,final); // does not clobber
 unlinkSync(partial);
 syncDir(root);
 time();
 const candidate=seal+'.pending';
 writeOnce(candidate,bytes);
 await check();
 linkSync(candidate,seal); // marker only visible once completely written
 syncDir(root);
 unlinkSync(candidate);
 return {snapshotId:round.snapshotId,epoch:round.epoch,freezeDigest:round.freezeDigest,
   snapshotSha:sqliteSha,nativeFreezeSha:nativeTrustedSha,doubleHwmVerified:true,
   sealSha:sha(readFileSync(seal)),manifestSha:normalized.derivedManifestSha};
}
