import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync,sign} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,realpathSync,rmSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {buildFormalCandidate,formalBatchSchema,observeFormalBatch} from './l1-formal-batch-runner.mjs';
import {runFormalLoad} from './l1-formal-load-entry.mjs';
import {openFormalAttemptJournal} from './l1-formal-attempt-journal.mjs';
import {decideHostStart} from './l1-bwh-restart-condition.mjs';
const [mapping,ddl,fixture]=process.argv.slice(2);
const sha=x=>createHash('sha256').update(x).digest('hex');
const b=x=>Buffer.from(JSON.stringify(x));
const source=JSON.parse(readFileSync(fixture)).expected;
const target={account:'a'.repeat(32),name:'flylink-control-migration-l1-final-fixture',uuid:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'};
function model(t,{lose=false}={}){
 const sealDir=realpathSync(mkdtempSync(join(tmpdir(),'l1-formal-journal-')));
 const journal=openFormalAttemptJournal(sealDir);
 const db=new DatabaseSync(':memory:');
 t.after(()=>{db.close();rmSync(sealDir,{recursive:true,force:true});});
 db.exec(readFileSync(ddl,'utf8'));formalBatchSchema.forEach(x=>db.exec(x));
 const pin={status:'INPUTS_MATCH_ONLY',target,manifestSha:'a'.repeat(64),freezeDigest:'e'.repeat(64),frozenEpoch:2,
  runId:'l1-entry-fixture',snapshotId:source.cutoff_evidence.snapshot_id,cutoff:source.cutoff};
 const decisionBytes=b({kind:'l1-formal-batch-decisions-v1',snapshotId:pin.snapshotId,cutoff:pin.cutoff,expectedExcludedParent:null,excludedQuoteRefs:[],ringMode:'atomic-paired'});
 const candidate=buildFormalCandidate({input:{source,mappingBytes:readFileSync(mapping),decisionBytes,trustedDecisionSha:sha(decisionBytes)},
  target,formalManifestSha:pin.manifestSha,sourceSnapshotSha:'c'.repeat(64)});
 db.prepare(candidate.binds.sql).run(...candidate.binds.params);
 const {publicKey,privateKey}=generateKeyPairSync('ed25519'),trustedKeyBytes=publicKey.export({type:'spki',format:'pem'});
 const now=Date.parse('2026-11-29T11:00:00.000Z'),clock=()=>now;
 const approvalBytes=b({kind:'L1_FORMAL_WRITE_V1',operation:'LOAD_ONLY_NO_CUTOVER',target,runId:pin.runId,manifestSha:pin.manifestSha,
  snapshotId:pin.snapshotId,cutoff:pin.cutoff,freezeDigest:pin.freezeDigest,frozenEpoch:2,artifactDigest:candidate.artifactDigest,identity:candidate.identity,
  validFrom:new Date(now).toISOString(),validUntil:new Date(now+60000).toISOString()});
 const approval={approvalBytes,signature:sign(null,approvalBytes,privateKey),trustedKeyBytes:Buffer.from(trustedKeyBytes),trustedKeySha:sha(trustedKeyBytes)};
 const verifyBwhRestored=()=>({authority:'BWH',phase:'BWH_ACTIVE',transitionId:'T5',exactT1Link:true,chainValid:true,identityPinned:true,
  snapshotId:pin.snapshotId,freezeDigest:pin.freezeDigest,epoch:3});
 let mutations=0,pending=null;
 const transact=batch=>{
  db.exec('BEGIN IMMEDIATE');
  try{const r=batch.map(q=>({success:true,results:db.prepare(q.sql).all(...q.params)}));db.exec('COMMIT');return r;}
  finally{if(db.isTransaction)db.exec('ROLLBACK');}
 };
 const fetchFn=async (url,opt)=>{
  const path=new URL(url).pathname;
  assert.ok(path.includes(target.uuid));assert.equal(opt.redirect,'error');
  if(opt.method==='GET')return {ok:true,json:async()=>({success:true,result:target})};
  const batch=JSON.parse(opt.body).batch, write=batch.some(q=>q.sql.startsWith('INSERT'));
  if(write){
   mutations++;
   assert.equal(journal.has(candidate.identity+':'+candidate.batches.find(b=>b.write.find(q=>q.sql===batch.find(r=>r.sql.startsWith('INSERT')).sql&&JSON.stringify(q.params)===JSON.stringify(batch.find(r=>r.sql.startsWith('INSERT')).params)))?.id),true);
   if(lose&&mutations===1){pending=batch;throw Error('provider left mutation running');}
  }
  const result=transact(batch);
  return {ok:true,json:async()=>({success:true,result})};
 };
 const run=()=>runFormalLoad({prepared:{status:'FORMAL_CANDIDATE_ASSEMBLED_OFFLINE',pin,candidate},approval,
  journal:openFormalAttemptJournal(sealDir),token:'fake-fixture-only',verifyBwhRestored,fetchFn,clock});
 const observe=()=>observeFormalBatch(candidate,candidate.batches[0],{witness:async()=>target,read:async qs=>qs.map(q=>db.prepare(q.sql).all(...q.params))});
 return {run,observe,commit:()=>transact(pending),mutations:()=>mutations,batches:candidate.batches.length};
}
test('formal execution entry runs the pinned 30-table fixture to completion but does not claim V-03 or authorize cutover',async t=>{
 const x=model(t),r=await x.run();
 assert.deepEqual(r,{status:'LOAD_VERIFIED_V03_REQUIRED',batches:x.batches,rows:36,productionGo:false,v03Complete:false});
 assert.equal(x.mutations(),x.batches);
});
test('timeout then initially empty read stops; late commit is found without blind retry or another batch',async t=>{
 const x=model(t,{lose:true});
 const first=await x.run();assert.equal(first.result.length,1);assert.equal(first.result[0].state,'ABSENT_REQUIRES_EXPLICIT_DECISION');
 assert.equal((await x.run()).result.length,1);
 x.commit();
 assert.equal(await x.observe(),'COMMITTED_DO_NOT_RETRY');
 assert.equal(x.mutations(),1);
});
test('host condition requires a durable explicit idle marker or exact thaw, not missing/malformed/changed state',()=>{
 const none=()=>({authority:'BWH',phase:'BWH_ACTIVE',identityPinned:true,chainValid:true});
 const base={state:null,dbIdentity:'1:2',idleAuthority:none,observe:none};
 const s={kind:'l1-restart-control-v1',mode:'idle',dbIdentity:'1:2'};
 assert.equal(decideHostStart(base),'HOLD_INVALID_STATE');
 assert.equal(decideHostStart({...base,state:{...s,dbIdentity:'2:2'}}),'HOLD_INVALID_STATE');
 assert.equal(decideHostStart({...base,state:s}),'ALLOW_NORMAL');
 assert.equal(decideHostStart({...base,state:s,idleAuthority:()=>({...none(),phase:'FROZEN'})}),'HOLD_UNVERIFIED');
 assert.equal(decideHostStart({...base,state:{...s,mode:'arming'}}),'HOLD_PENDING_T1');
 assert.equal(decideHostStart({...base,state:{...s,mode:'armed',round:{}}}),'HOLD_INVALID_ARM');
});
