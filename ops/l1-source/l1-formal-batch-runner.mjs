import {createHash} from 'node:crypto';
import {compileFormalBatches} from './l1-formal-batch-compiler.mjs';
const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const ident=x=>{if(!/^[a-z][a-z0-9_]*$/.test(x))throw Error('not_an_identifier');return '"'+x+'"';};
const q=(sql,params=[])=>({sql,params});
const must=(ok,err)=>{if(!ok)throw Error(err);};
const deep=o=>{if(o&&typeof o==='object'){Object.values(o).forEach(deep);Object.freeze(o);}return o;};
const authentic=new WeakSet();
const authSql="(SELECT count(*) FROM platform_writer_authority)=1 AND EXISTS(SELECT 1 FROM platform_writer_authority WHERE singleton=1 AND authority='BWH' AND phase='BWH_ACTIVE' AND epoch=1) AND (SELECT count(*) FROM platform_writer_gate)=1 AND EXISTS(SELECT 1 FROM platform_writer_gate WHERE singleton=1 AND accepted_epoch=0)";
export const formalBatchSchema=Object.freeze([
 'CREATE TABLE l1_load_binding (identity TEXT PRIMARY KEY CHECK(length(identity)=64))',
 'CREATE TABLE l1_load_guard (batch_id TEXT PRIMARY KEY, checked INTEGER NOT NULL CHECK(checked=1))',
 'CREATE TABLE l1_load_receipt (batch_id TEXT PRIMARY KEY, identity TEXT NOT NULL, digest TEXT NOT NULL, n INTEGER NOT NULL CHECK(n>0))'
]);

// Only compiles and exercises the formal algorithm; no network or production launch entry.
export function buildFormalCandidate({input,target,formalManifestSha,sourceSnapshotSha}){
 const p=compileFormalBatches(input);
 must(hex(formalManifestSha)&&hex(sourceSnapshotSha)&&/^flylink-control-migration-l1-final(?:-[a-z0-9]+)*$/.test(target?.name??'')&&
   /^[a-f0-9]{32}$/.test(target.account??'')&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(target.uuid??'')&&
   !['7b8837ff-3770-46c6-817d-5f2a510134cd','05732071-22a5-4e04-834c-f5dd4407a462','62030cd9-737b-47cc-9540-615e0b567b6f'].includes(target.uuid),'invalid_candidate_target');
 const keys=Object.keys(p.expectedCounts), counts=Object.fromEntries(keys.map(k=>[k,0]));
 const artifactDigest=digest(p.batches.map(b=>[b.id,b.digest,b.rows,b.ring]));
 const identity=digest([target.account,target.name,target.uuid,formalManifestSha,sourceSnapshotSha,p.decisionSha,artifactDigest]);
 const binds=q('INSERT INTO l1_load_binding VALUES (?)',[identity]);
 const batches=p.batches.map((b,i)=>{
  const expectedRows=b.data.map(([table,pk,fields])=>[table,{...pk,...fields}]);
  const reads=b.data.map(([table,pk,fields])=>q('SELECT '+[...Object.keys(pk),...Object.keys(fields)].map(ident).join(',')+' FROM '+ident(table)+' WHERE '+Object.keys(pk).map(k=>ident(k)+' IS ?').join(' AND '),Object.values(pk)));
  const cond=['(SELECT count(*) FROM l1_load_binding)=1','EXISTS(SELECT 1 FROM l1_load_binding WHERE identity=?)',authSql,
  '(SELECT count(*) FROM l1_load_guard)=?', '(SELECT count(*) FROM l1_load_receipt)=?',
  ...keys.map(t=>'(SELECT count(*) FROM '+ident(t)+')=?')].join(' AND ');
  const guard=q('INSERT INTO l1_load_guard VALUES (?,CASE WHEN '+cond+' THEN 1 ELSE 0 END)',[b.id,identity,i,i,...keys.map(t=>counts[t])]);
  for(const [t] of b.data) counts[t]++;
  const write=[...(b.ring?[q('PRAGMA defer_foreign_keys=ON')]:[]),guard,...b.queries,q('INSERT INTO l1_load_receipt VALUES (?,?,?,?)',[b.id,identity,b.digest,b.rows])];
  return {id:b.id,n:b.rows,digest:b.digest,write,reads,expectedRows};
 });
 const c=deep({batches,identity,target:{...target},artifactDigest,binds,writeAuthorized:false,expectedCounts:p.expectedCounts,inputRows:p.inputRows,writeRows:p.writeRows});
 authentic.add(c);return c;
}

export function formalBatchObservation(c,b){
 must(authentic.has(c)&&c.batches.includes(b),'uncompiled_observation');
 return [
  q('SELECT identity FROM l1_load_binding'),q('SELECT '+authSql+' AS ok'),
  q('SELECT checked FROM l1_load_guard WHERE batch_id=?',[b.id]),
  q('SELECT identity,digest,n FROM l1_load_receipt WHERE batch_id=?',[b.id]),...b.reads];
}
export async function observeFormalBatch(c,b,adapter){
 must(authentic.has(c)&&c.batches.includes(b),'uncompiled_observation');
  try{
   const w=await adapter.witness();
   if(!w||!['account','name','uuid'].every(k=>w[k]===c.target[k])) return 'STOP_UNKNOWN';
   const [identity,auth,guard,receipt,...rows]=await adapter.read(formalBatchObservation(c,b));
   if(identity.length!==1||identity[0].identity!==c.identity||auth.length!==1||auth[0].ok!==1||
     rows.length!==b.n)return 'STOP_UNKNOWN';
   if(!guard.length&&!receipt.length&&rows.every(r=>r.length===0))return 'ABSENT';
   if(guard.length!==1||guard[0].checked!==1||receipt.length!==1||receipt[0].identity!==c.identity||receipt[0].digest!==b.digest||receipt[0].n!==b.n)return 'STOP_UNKNOWN';
   return rows.every((list,i)=>{const expected=b.expectedRows[i][1];return list.length===1&&Object.keys(list[0]).length===Object.keys(expected).length&&Object.keys(expected).every(k=>Object.hasOwn(list[0],k)&&list[0][k]===expected[k]);})?
    'COMMITTED_DO_NOT_RETRY':'STOP_UNKNOWN';
  }catch{return 'STOP_UNKNOWN';}
 }
export async function applyCandidateBatchLocally(c,index,{adapter,journal}){
 must(authentic.has(c)&&adapter?.kind==='LOCAL_FIXTURE_ONLY'&&Number.isInteger(index)&&c.batches[index],'local_candidate_only');
 const b=c.batches[index];
 const observe=()=>observeFormalBatch(c,b,adapter);
 const before=await observe();
 if(before!=='ABSENT')return before;
 if(await journal.has(b.id))return 'ABSENT_REQUIRES_EXPLICIT_DECISION';
 await journal.claim(b.id);
 let w;try{w=await adapter.witness();}catch{return 'STOP_UNKNOWN';}
 if(!w||!['account','name','uuid'].every(k=>w[k]===c.target[k]))return 'STOP_UNKNOWN';
 try{await adapter.atomic(b.write);}catch{ /* transaction may or may not have committed */ }
 const result=await observe();
 return result==='ABSENT'?'ABSENT_REQUIRES_EXPLICIT_DECISION':result;
}
