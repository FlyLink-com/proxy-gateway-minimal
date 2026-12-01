import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {compileFormalBatches} from './l1-formal-batch-compiler.mjs';
import {restartFence} from './l1-restart-fence.mjs';
const [v,ddl,fixture]=process.argv.slice(2);
const mappingBytes=readFileSync(v);
const original=JSON.parse(readFileSync(fixture)).expected;
const parent=mappingBytes.toString().match(/const APPROVED_DEVIATION_ORDER_REF = '([^']+)';/)[1];
const tbls={lot:'platform_coin_lots',orig:'platform_coin_credit_origins',switches:'platform_scheduled_plan_switches',quotes:'platform_coin_commerce_plan_switch_quotes'};
const tbl=(s,t)=>s.tables.find(x=>x.table===tbls[t]).rows;
const compile=(src=original,p={})=>{
 const decisionBytes=Buffer.from(JSON.stringify({kind:'l1-formal-batch-decisions-v1',snapshotId:original.cutoff_evidence.snapshot_id,
  cutoff:original.cutoff,expectedExcludedParent:null,excludedQuoteRefs:[],ringMode:'atomic-paired',...p}));
 return compileFormalBatches({source:src,mappingBytes,decisionBytes,trustedDecisionSha:createHash('sha256').update(decisionBytes).digest('hex')});
};
test('formal compiler generates scoped batches that actually insert into pinned SQLite DDL',()=>{
 const f=compile(),db=new DatabaseSync(':memory:');
 try{
  db.exec(readFileSync(ddl,'utf8'));assert.equal(f.writeAuthorized,false);
  assert.equal(f.inputRows,36);assert.equal(f.writeRows,36);
  const ring=f.batches.filter(x=>x.ring);assert.equal(ring.length,1);
  assert.deepEqual(ring[0].data.map(r=>r[0]),[tbls.lot,tbls.orig]);
  for(const b of f.batches){db.exec('BEGIN');if(b.ring)db.exec('PRAGMA defer_foreign_keys=ON');
   for(const q of b.queries)db.prepare(q.sql).run(...q.params);db.exec('COMMIT');}
  for(const [t,n] of Object.entries(f.expectedCounts))assert.equal(db.prepare('SELECT count(*) n FROM "'+t+'"').get().n,n,t);
  assert.equal(db.prepare('SELECT count(*) n FROM platform_credential_versions').get().n,f.expectedCredentialDerivations);
  assert.equal(db.prepare('PRAGMA foreign_key_check').all().length,0);
 }finally{db.close();}
});
test('only the exact same-round parent and explicitly named child dispositions are excluded',()=>{
 const s=structuredClone(original);
 const a=tbl(s,'switches')[0],b=tbl(s,'quotes')[0];
 tbl(s,'switches').push({...structuredClone(a),pk:{switch_ref:parent},fields:{...a.fields,status:'superseded'}});
 tbl(s,'quotes').push({...structuredClone(b),pk:{quote_ref:'synthetic-deferral'},fields:{...b.fields,cancels_switch_ref:parent}});
 assert.throws(()=>compile(s),/unreviewed_switch/);
 assert.throws(()=>compile(s,{expectedExcludedParent:parent}),/unapproved_deferred_quote/);
 assert.throws(()=>compile(s,{expectedExcludedParent:parent,excludedQuoteRefs:['wrong-ref']}),/unapproved_deferred_quote/);
 const f=compile(s,{expectedExcludedParent:parent,excludedQuoteRefs:['synthetic-deferral']});
 assert.equal(f.inputRows,38);assert.equal(f.writeRows,36);assert.equal(f.approvedParentCount,1);assert.equal(f.approvedQuoteCount,1);
 assert.throws(()=>compile(original,{expectedExcludedParent:parent,excludedQuoteRefs:['synthetic-deferral']}),/expected_legacy_parent_missing/);
});
test('ring broken and duplicate or wrong-round inputs fail before any write',()=>{
 const s=structuredClone(original);tbl(s,'orig')[0].fields.lot_ref='unknown-lot';
 assert.throws(()=>compile(s),/ring_link_mismatch/);
 const d=structuredClone(original);tbl(d,'lot').push(structuredClone(tbl(d,'lot')[0]));
 assert.throws(()=>compile(d),/duplicate_source_key/);
 assert.throws(()=>compile({...original,cutoff:'2026-11-20T00:00:00Z'}),/field_decision_scope_mismatch/);
});
test('restart permitted only for original same-round durable T5 or unarmed normal state',()=>{
 const arm={snapshotId:'s2s-d1-freeze-20261129-restarttest',fromEpoch:7,freezeDigest:'a'.repeat(64)};
 const proof={snapshotId:arm.snapshotId,freezeDigest:arm.freezeDigest,epoch:9,phase:'BWH_ACTIVE',authority:'BWH',exactT1Link:true,identityPinned:true,chainValid:true,transitionId:'T5'};
 assert.equal(restartFence({armed:null}),'ALLOW_NORMAL');
 assert.equal(restartFence({armed:arm,observe:()=>proof}),'ALLOW_EXACT_T5');
 assert.equal(restartFence({armed:arm,observe:()=>({...proof,epoch:8})}),'HOLD_UNVERIFIED');
 assert.equal(restartFence({armed:arm,observe:()=>({...proof,freezeDigest:'b'.repeat(64)})}),'HOLD_UNVERIFIED');
 assert.equal(restartFence({armed:arm,observe:()=>({...proof,identityPinned:false})}),'HOLD_UNVERIFIED');
 assert.equal(restartFence({armed:arm,observe:()=>{throw Error('readback failed');}}),'HOLD_UNVERIFIED');
 assert.equal(restartFence({armed:{},observe:()=>proof}),'HOLD_INVALID_ARM');
});

import {applyCandidateBatchLocally,buildFormalCandidate,formalBatchSchema} from './l1-formal-batch-runner.mjs';
const target={account:'a'.repeat(32),name:'flylink-control-migration-l1-final-fixture',uuid:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'};
function localCandidate({wrong=false}={}){
 const decisionBytes=Buffer.from(JSON.stringify({kind:'l1-formal-batch-decisions-v1',snapshotId:original.cutoff_evidence.snapshot_id,
  cutoff:original.cutoff,expectedExcludedParent:null,excludedQuoteRefs:[],ringMode:'atomic-paired'}));
 const c=buildFormalCandidate({input:{source:original,mappingBytes,decisionBytes,trustedDecisionSha:createHash('sha256').update(decisionBytes).digest('hex')},target,formalManifestSha:'e'.repeat(64),sourceSnapshotSha:'f'.repeat(64)});
 const db=new DatabaseSync(':memory:');db.exec(readFileSync(ddl,'utf8'));formalBatchSchema.forEach(s=>db.exec(s));
 db.prepare(c.binds.sql).run(...c.binds.params);
 const attempts=new Set();let calls=0,fail='';
 const run=async i=>applyCandidateBatchLocally(c,i,{adapter:{
  kind:'LOCAL_FIXTURE_ONLY',witness:async()=>wrong?{...target,uuid:'wrong'}:target,
  read:async qs=>{db.exec('BEGIN');try{return qs.map(q=>db.prepare(q.sql).all(...q.params));}finally{db.exec('ROLLBACK');}},
  atomic:async batch=>{calls++;db.exec('BEGIN IMMEDIATE');try{for(const q of batch)db.prepare(q.sql).run(...q.params);
   if(fail==='rollback')throw Error('before_commit_fixture');db.exec('COMMIT');
   if(fail==='ack')throw Error('after_commit_fixture');
  }finally{if(db.isTransaction)db.exec('ROLLBACK');}},
 },journal:{has:x=>attempts.has(x),claim:x=>{assert.ok(!attempts.has(x));attempts.add(x);}}});
 return {run,c,db,fault:x=>{fail=x;},calls:()=>calls};
}
test('formal candidate writes a guard and receipt atomically, ring intact, and lost ACK not reinserted',async t=>{
 const f=localCandidate();t.after(()=>f.db.close());f.fault('ack');
 for(let i=0;i<f.c.batches.length;i++)assert.equal(await f.run(i),'COMMITTED_DO_NOT_RETRY');
 const calls=f.calls();assert.equal(await f.run(0),'COMMITTED_DO_NOT_RETRY');assert.equal(f.calls(),calls);
 assert.equal(f.db.prepare('SELECT count(*) n FROM l1_load_receipt').get().n,f.c.batches.length);
 assert.equal(f.db.prepare('PRAGMA foreign_key_check').all().length,0);
});
test('failed formal batch leaves data and receipt absent and is not automatically resubmitted',async t=>{
 const f=localCandidate();t.after(()=>f.db.close());f.fault('rollback');
 assert.equal(await f.run(0),'ABSENT_REQUIRES_EXPLICIT_DECISION');
 f.fault(null);assert.equal(await f.run(0),'ABSENT_REQUIRES_EXPLICIT_DECISION');assert.equal(f.calls(),1);
 for(const x of ['platform_accounts','l1_load_guard','l1_load_receipt'])assert.equal(f.db.prepare('SELECT count(*) n FROM '+x).get().n,0);
});
test('wrong formal target causes zero candidate submission',async t=>{
 const f=localCandidate({wrong:true});t.after(()=>f.db.close());
 assert.equal(await f.run(0),'STOP_UNKNOWN');assert.equal(f.calls(),0);
});
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {prepareFormalRound} from './l1-formal-round.mjs';
const bb=x=>Buffer.from(JSON.stringify(x)), s256=x=>createHash('sha256').update(x).digest('hex');
const canon=x=>x===null||typeof x!=='object'?JSON.stringify(x):Array.isArray(x)?'['+x.map(canon).join(',')+']':'{'+Object.keys(x).sort().map(k=>JSON.stringify(k)+':'+canon(x[k])).join(',')+'}';
test('sealed SQLite and real native-shape T1/HWM feed the recomputed candidate read-only',async t=>{
 const path=mkdtempSync(join(tmpdir(),'formal-load-v2-')), snapshotPath=join(path,'snapshot.sqlite');
 t.after(()=>rmSync(path,{recursive:true,force:true}));
 const s=new DatabaseSync(snapshotPath);
 try{
  s.exec("CREATE TABLE platform_writer_authority(phase TEXT,epoch INTEGER); INSERT INTO platform_writer_authority VALUES('FROZEN',2)");
  const mapping=JSON.parse(mappingBytes.toString().match(/const MAPPING = (\{[\s\S]*?\n\});/)[1]);
  for(const {table,rows} of original.tables){
   const cols=[...mapping[table].pk,...mapping[table].compare];
   s.exec('CREATE TABLE "'+table+'" ('+cols.map(c=>'"'+c+'"').join(',')+')');
   const a=s.prepare('INSERT INTO "'+table+'" VALUES ('+cols.map(()=>'?').join(',')+')');
   for(const r of rows){const values={...r.pk,...r.fields};a.run(...cols.map(c=>values[c]));}
  }
 }finally{s.close();}
 const snapshotId=original.cutoff_evidence.snapshot_id,cutoff=original.cutoff;
 const mark={tables:original.tables.map(r=>({table:r.table,rowCount:r.rows.length,maxUpdatedAt:null})),totalRows:36};
 const freeze={type:'bwh_freeze_receipt',version:1,authority:'BWH',phase:'BWH_ACTIVE',epoch:1,snapshotId,checkpointId:'proof-checkpoint',
  highWaterMark:mark,outstandingJobs:{count:0,jobs:[]},writerQuiescenceAsserted:true,timestamp:cutoff};
 const freezeDigest=s256(canon(freeze));
 const native=bb({schemaVersion:'d1-freeze-execution/v1',snapshotId,transitionId:'T1',checkpointId:freeze.checkpointId,
  authority:{authority:'BWH',phase:'FROZEN',epoch:2},freezeReceipt:{...freeze,receiptDigest:freezeDigest},
  coordinatorReceipt:{type:'d1_freeze_drain_coordinator_receipt',from:'BWH_ACTIVE',to:'FROZEN',fromEpoch:1,toEpoch:2,snapshotId,transitionId:'T1'},
  coverageMatrix:{cutoverBlocked:false},readinessBundleHash:'a'.repeat(64),postFreezeAnomaly:false,
  executionEvidence:{steps:{a2Hwm:{first:mark,second:mark,credentialManifestHashes:{lock:'b'.repeat(64),first:'b'.repeat(64),second:'b'.repeat(64)}}}}});
 const sqliteSha=s256(readFileSync(snapshotPath));
 const seal=bb({kind:'l1-snapshot-seal-v1',snapshotId,epoch:2,transitionId:'T1',nativeFreezeSha:s256(native),freezeDigest,cutoff,sqliteSha});
 const ddlBytes=readFileSync(ddl);
 const decisionBytes=bb({kind:'l1-formal-batch-decisions-v1',snapshotId,cutoff,expectedExcludedParent:null,excludedQuoteRefs:[],ringMode:'atomic-paired'});
 const trustedDecisionSha=s256(decisionBytes);
 const c=buildFormalCandidate({input:{source:original,mappingBytes,decisionBytes,trustedDecisionSha},target,formalManifestSha:'e'.repeat(64),sourceSnapshotSha:sqliteSha});
 function options(batches=c.batches.length){
  const runId='l1-native-fixture';
  const inputs={
   native,seal,ddl:ddlBytes,mapping:mappingBytes,plan:bb({kind:'l1-verified-batch-plan-v1',snapshotId,cutoff,artifactDigest:c.artifactDigest,sourceRows:36,writeRows:36,batches}),
   targetWitness:bb({kind:'l1-target-witness-v1',runId,target,authority:'BWH',phase:'BWH_ACTIVE',epoch:1,gate:0,ddlSha:s256(ddlBytes),
    counts:Object.fromEntries(original.tables.map(x=>[x.table,0]))}),
  };
  const manifestBytes=bb({kind:'l1-formal-preflight-v1',runId,target,source:{snapshotId,cutoff,epoch:2},
   digests:{...Object.fromEntries(Object.entries(inputs).map(([k,v])=>[k,s256(v)])),decision:trustedDecisionSha}});
  return {manifestBytes,trustedManifestSha:s256(manifestBytes),inputs,snapshotPath,mappingPath:v,decisionBytes,trustedDecisionSha};
 }
 const ok=await prepareFormalRound(options());
 assert.equal(ok.writeAuthorized,false);assert.equal(ok.candidate.artifactDigest,c.artifactDigest);assert.equal(ok.projectionSummary.rows,36);
 assert.equal(s256(readFileSync(snapshotPath)),sqliteSha);
 await assert.rejects(prepareFormalRound(options(c.batches.length+1)),/recomputed_batch_plan_mismatch/);
 await assert.rejects(prepareFormalRound({...options(),trustedDecisionSha:'0'.repeat(64)}),/field_decision_not_bound/);
});

import {generateKeyPairSync,sign} from 'node:crypto';
import {validateFormalApproval,createFormalD1Transport} from './l1-formal-d1-transport.mjs';
test('formal transport needs an independently pinned signed round, exact T5, and durable one-attempt claim',async t=>{
 const f=localCandidate();t.after(()=>f.db.close());
 const {publicKey,privateKey}=generateKeyPairSync('ed25519');
 const trustedKeyBytes=publicKey.export({type:'spki',format:'pem'});
 const key=Buffer.from(trustedKeyBytes);
 const pin={status:'INPUTS_MATCH_ONLY',target,manifestSha:'e'.repeat(64),runId:'l1-test-fixture',snapshotId:original.cutoff_evidence.snapshot_id,
  cutoff:original.cutoff,freezeDigest:'a'.repeat(64),frozenEpoch:2};
 const stamp='2026-11-29T10:00:00.000Z';let now=Date.parse(stamp);
 const payload={kind:'L1_FORMAL_WRITE_V1',operation:'LOAD_ONLY_NO_CUTOVER',runId:pin.runId,target,manifestSha:pin.manifestSha,
  snapshotId:pin.snapshotId,cutoff:pin.cutoff,freezeDigest:pin.freezeDigest,frozenEpoch:pin.frozenEpoch,
  artifactDigest:f.c.artifactDigest,identity:f.c.identity,validFrom:stamp,validUntil:'2026-11-29T10:02:00.000Z'};
 const approvalBytes=bb(payload),signature=sign(null,approvalBytes,privateKey);
 const args={pin,candidate:f.c,approvalBytes,signature,trustedKeyBytes:key,trustedKeySha:s256(key),clock:()=>now};
 assert.throws(()=>validateFormalApproval({...args,trustedKeySha:'0'.repeat(64)}),/operator_key_not_pinned/);
 const other=bb({...payload,target:{...target,name:'wrong'}});
 assert.throws(()=>validateFormalApproval({...args,approvalBytes:other}),/operator_signature_invalid/);
 assert.throws(()=>validateFormalApproval({...args,approvalBytes:other,signature:sign(null,other,privateKey)}),/operator_scope_mismatch/);
 const approved=validateFormalApproval(args), requests=[], attempts=new Set();
 let thaw=false, drift=false;
 const proof=()=>({authority:'BWH',phase:'BWH_ACTIVE',transitionId:'T5',exactT1Link:true,identityPinned:true,
  chainValid:true,snapshotId:pin.snapshotId,freezeDigest:pin.freezeDigest,epoch:thaw?3:2});
 const fake=async (url,opts)=>{
  requests.push([new URL(url).pathname,opts.method,opts.redirect]);
  const r=opts.method==='GET'?{name:target.name,uuid:drift?'wrong':target.uuid}:JSON.parse(opts.body).batch.map(()=>({success:true,results:[]}));
  if(opts.method==='POST')assert.ok(attempts.size>0);
  return {ok:true,json:async()=>({success:true,result:r})};
 };
 const options={approved,candidate:f.c,token:'fake-fixture-only',verifyBwhRestored:proof,clock:()=>now,fetchFn:fake,
  journal:{has:x=>attempts.has(x),claim:x=>{assert.ok(!attempts.has(x));attempts.add(x);}}};
 const remote=createFormalD1Transport(options),first=f.c.batches[0].write;
 await assert.rejects(remote.atomic(first),/formal_source_not_restored/);assert.equal(requests.length,0);
 thaw=true;drift=true;
 await assert.rejects(remote.atomic(first),/formal_provider_witness_mismatch/);assert.equal(attempts.size,0);
 drift=false;
 await assert.rejects(remote.atomic(structuredClone(first)),/formal_invalid_or_repeat_submission/);
 await remote.atomic(first);assert.equal(attempts.size,1);
 await assert.rejects(createFormalD1Transport(options).atomic(first),/formal_invalid_or_repeat_submission/);
 await assert.rejects(remote.read([{sql:'UPDATE fake SET a=3'}]),/formal_non_read_query/);
 now+=120000;await assert.rejects(remote.atomic(f.c.batches[1].write),/formal_invalid_or_repeat_submission/);
 assert.equal(requests.filter(x=>x[1]==='POST').length,1);
 assert.ok(requests.every(x=>x[0].includes(target.uuid)&&x[2]==='error'));
});
