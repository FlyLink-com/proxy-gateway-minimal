// Local execution candidate. Synthetic rehearsal tables by default;
// the real profile is gated by the pinned 30-table allowlist
// (c1-real-table-scope.mjs, derived from ops/v03-reconcile/reconcile.mjs
// MAPPING). The agent profile stays gated by publishMap.
// BWH snapshots are read in a consistent SQLite transaction; D1 is a separate SQLite fixture.
import {createHash} from 'node:crypto';
import {checkFinalDelta} from './c1-final-delta-evidence.mjs';
import {publishMap,verifyAgentPublicationSchema} from './c1-agent-table-scope.mjs';
import {realAllowlist,realShape,verifyRealAllowlistDigest} from './c1-real-table-scope.mjs';
export {realShape};
const agentShape=Symbol('synthetic-agent-schema');
export {agentShape};
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const fail=code=>{throw Object.assign(new Error(code),{code});};
const safe=/^[a-z][a-z0-9_]{0,62}$/;
const value=x=>x===null||typeof x==='string'||Number.isSafeInteger(x);
const own=(x,k)=>Object.hasOwn(x,k);
const quote=x=>{if(!safe.test(x))fail('delta_identifier_invalid');return '"'+x+'"';};
function normalizeMap(mapping,profile){
 const names=Object.keys(mapping??{}).sort();
 const inScope=n=>profile===agentShape?Object.hasOwn(publishMap,n):profile===realShape?Object.hasOwn(realAllowlist,n):n.startsWith('c1_rehearsal_');
 if(!names.length||names.some(n=>!safe.test(n)||!inScope(n)))fail('delta_synthetic_scope_required');
 return names.map(name=>{
  const {pk,columns}=mapping[name];
  if(!Array.isArray(pk)||!pk.length||!Array.isArray(columns)||!columns.length||
   [...pk,...columns].some(c=>typeof c!=='string'||!safe.test(c))||new Set([...pk,...columns]).size!==pk.length+columns.length)
    fail('delta_mapping_invalid');
  return {name,pk,columns};
 });
}
function projection(db,map){
 return map.map(({name,pk,columns})=>{
   const all=[...pk,...columns];
   const rows=db.prepare('SELECT '+all.map(quote).join(',')+' FROM '+quote(name)).all();
   const index=new Map();
   for(const row of rows){
     if(!all.every(c=>own(row,c)&&value(row[c]))||pk.some(c=>row[c]===null))fail('delta_unsupported_or_missing_value');
     const key=JSON.stringify(pk.map(c=>row[c]));
     if(index.has(key))fail('delta_duplicate_primary_key');
     index.set(key,all.map(c=>row[c]));
   }
   return [name,[...index].sort(([a],[b])=>a<b?-1:a>b?1:0)];
 });
}
function diff(base,final){
 const ops=[];
 for(let i=0;i<base.length;i++){
   const [table,baseRows]=base[i], before=new Map(baseRows),after=new Map(final[i][1]);
   for(const key of [...new Set([...before.keys(),...after.keys()])].sort()){
    const a=before.get(key)??null,b=after.get(key)??null;
    if(hash(a)!==hash(b))ops.push({table,key,before:a,after:b});
   }
 }
 return ops;
}
function applyExpected(base,ops){
 const model=new Map(base.map(([name,rows])=>[name,new Map(rows)]));
 for(const {table,key,after} of ops){const rows=model.get(table);if(after===null)rows.delete(key);else rows.set(key,after);}
 return [...model].map(([name,rows])=>[name,[...rows].sort(([a],[b])=>a<b?-1:a>b?1:0)]);
}
export function runLocalFinalDelta({baseline,frozenSource,target,mapping,expected,readFrozenSource,readTarget,now=()=>new Date(),afterCommit,profile}){
 if(typeof readFrozenSource!=='function'||typeof readTarget!=='function'||baseline===frozenSource||baseline===target||frozenSource===target)
  fail('delta_fixture_handles_required');
 if(profile===realShape)verifyRealAllowlistDigest();
 const map=normalizeMap(mapping,profile); const tableScope=map.map(x=>x.name);
 const byName=new Map(map.map(x=>[x.name,x]));
 const {snapshotId,manifestDigest,freezeDigest,cutoff,targetUuid,workerVersion}=expected;
 if(typeof snapshotId!=='string'||![manifestDigest,freezeDigest].every(x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x))||
    !Number.isFinite(Date.parse(cutoff))||!targetUuid||!workerVersion) fail('delta_context_invalid');
 const context={snapshotId,manifestDigest,freezeDigest,cutoff};
 const destination={...context,targetUuid,workerVersion};
 const start=baseline.transaction(()=>projection(baseline,map))();
 if(hash(start)!==expected.baseExportDigest)fail('delta_loaded_base_mismatch');
 const final=frozenSource.transaction(()=>{
   const s=readFrozenSource();
   if(s?.phase!=='FROZEN'||Object.entries(context).some(([k,v])=>s[k]!==v)) fail('delta_source_cutoff_mismatch');
   return projection(frozenSource,map);
 })();
 const ops=diff(start,final);
 if(profile===agentShape){
   const order=['agent_nodes','agent_node_channels','agent_desired_states','agent_desired_state_materials'];
   const rank=op=>{
     if(op.after===null)return 3-order.indexOf(op.table);
     if(op.table==='agent_desired_states'&&op.before){
       if(op.before[1]!==op.after[1]||op.before[2]!==op.after[2])fail('delta_agent_lineage_immutable');
       // Release the one-active-per-node partial index before inserting/promoting a successor.
       if(op.before[3]==='active'&&op.after[3]!=='active')return 4;
     }
     return 5+order.indexOf(op.table);
   };
   const ranks=new Map(ops.map(x=>[x,rank(x)]));
   ops.sort((a,b)=>ranks.get(a)-ranks.get(b));
 }
 const sourceDigest=hash(final);
 const journalDigest=hash([destination,expected.baseExportDigest,sourceDigest,map,ops]);
 const plan=hash([destination,journalDigest]);
 function requireTarget(){
  const t=readTarget();
  if(t?.phase!=='FROZEN'||t.targetUuid!==targetUuid||t.workerVersion!==workerVersion||
     t.snapshotId!==snapshotId||t.freezeDigest!==freezeDigest)fail('delta_target_not_frozen_or_wrong');
 }
 const progress=()=>target.prepare('SELECT plan_id,applied_seq FROM c1_rehearsal_progress WHERE id=1').get();
 const setup=target.transaction(()=>{
  requireTarget();
  target.exec('CREATE TABLE IF NOT EXISTS c1_rehearsal_progress (id INTEGER PRIMARY KEY CHECK(id=1),plan_id TEXT NOT NULL,applied_seq INTEGER NOT NULL CHECK(applied_seq>=0))');
  const p=progress();
  if(!p){if(hash(projection(target,map))!==hash(start))fail('delta_target_base_mismatch');
   target.prepare('INSERT INTO c1_rehearsal_progress VALUES(1,?,0)').run(plan);
   return 0;
  }
  if(p.plan_id!==plan||!Number.isSafeInteger(p.applied_seq)||p.applied_seq<0||p.applied_seq>ops.length)fail('delta_checkpoint_mismatch');
  if(hash(projection(target,map))!==hash(applyExpected(start,ops.slice(0,p.applied_seq))))fail('delta_checkpoint_rows_mismatch');
  return p.applied_seq;
 }).immediate();
 for(let i=setup;i<ops.length;i++){
  target.transaction(()=>{
   requireTarget();
   const cursor=progress();
   if(cursor?.plan_id!==plan||cursor.applied_seq!==i)fail('delta_checkpoint_mismatch');
   const op=ops[i],{pk,columns}=byName.get(op.table),all=[...pk,...columns],key=JSON.parse(op.key);
   const table=quote(op.table), where=pk.map(k=>quote(k)+'=?').join(' AND ');
   const row=target.prepare('SELECT '+all.map(quote).join(',')+' FROM '+table+' WHERE '+where).get(...key);
   if(hash(row?all.map(k=>row[k]):null)!==hash(op.before))fail('delta_unexpected_target_row');
   if(op.after===null)target.prepare('DELETE FROM '+table+' WHERE '+where).run(...key);
   else if(op.before===null)target.prepare('INSERT INTO '+table+'('+all.map(quote).join(',')+') VALUES('+all.map(()=>'?').join(',')+')').run(...op.after);
   else target.prepare('UPDATE '+table+' SET '+columns.map(k=>quote(k)+'=?').join(',')+' WHERE '+where).run(...op.after.slice(pk.length),...key);
   const p=target.prepare('UPDATE c1_rehearsal_progress SET applied_seq=? WHERE id=1 AND plan_id=? AND applied_seq=?').run(i+1,plan,i);
   if(p.changes!==1)fail('delta_checkpoint_mismatch');
  }).immediate();
  if(afterCommit)afterCommit(i+1);
 }
 const completedAt=now().toISOString();
 const replay={...destination,completed:true,journalDigest,journalHead:ops.length,appliedSeq:ops.length,completedAt};
 replay.receiptDigest=hash(replay);
 const outcome=target.transaction(()=>{
   requireTarget();
   const p=progress();
   if(p?.plan_id!==plan||p.applied_seq!==ops.length)fail('delta_checkpoint_mismatch');
   const rows=projection(target,map);
   return {rows,digest:hash(rows),observedAt:now().toISOString()};
 })();
 const comparisonRows=final.map(([table,e],i)=>({table,match:hash(e)===hash(outcome.rows[i][1]),rows:e.length}));
 const failures=comparisonRows.filter(x=>!x.match).length;
 const delta={
   expected:{...destination,tableScope},
   source:{...context,phase:'FROZEN',enumerationComplete:true,exportDigest:sourceDigest,journalDigest,journalHead:ops.length},
   replay,
   target:{...destination,phase:'FROZEN',appliedSeq:ops.length,replayReceiptDigest:replay.receiptDigest,exportDigest:outcome.digest,observedAt:outcome.observedAt},
   comparison:{...destination,sourceExportDigest:sourceDigest,targetExportDigest:outcome.digest,verdict:failures?'FAIL':'PASS',unsanctioned:failures,tables:comparisonRows}
 };
 return {gate:checkFinalDelta(delta),delta};
}
export function localProjectionDigest(db,mapping,profile){
 const map=normalizeMap(mapping,profile);
 return db.transaction(()=>hash(projection(db,map)))();
}

export function runRealFinalDelta({baseline,frozenSource,target,...options}){
 verifyRealAllowlistDigest();
 return runLocalFinalDelta({...options,baseline,frozenSource,target,mapping:realAllowlist,profile:realShape});
}


export function runAgentSchemaRehearsal({mode,baseline,frozenSource,target,...options}){
 if(mode!=='synthetic-agent-schema')fail('delta_synthetic_scope_required');
 for(const db of [baseline,frozenSource,target])verifyAgentPublicationSchema(db);
 return runLocalFinalDelta({...options,baseline,frozenSource,target,mapping:publishMap,profile:agentShape});
}
export function agentSchemaFixtureDigest(db){
 verifyAgentPublicationSchema(db);
 return db.transaction(()=>hash(projection(db,normalizeMap(publishMap,agentShape))))();
}
