import {createDrainBoundC1Handoff,requireC1Drain} from '../services/platform/c1/c1-drain-bound-handoff.mjs';
import {collectDrainEvidence,createEd25519Signer,DRAIN_HWM_INTERVAL_MS} from '../services/platform/c1/c1-drain-collector.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createC1HostLock,createC1SignedStage} from '../services/platform/c1/c1-async-signed-stage.mjs';
import {createC1ScopedHandoff} from '../services/platform/c1/c1-scoped-handoff.mjs';
import {createC1BoundD1Port} from '../services/platform/c1/c1-bound-d1-port.mjs';
import {runLocalFinalDelta,localProjectionDigest} from '../services/platform/c1/c1-final-delta-local.mjs';
import {createC1Operator} from '../services/platform/c1/c1-cutover-operator.mjs';

import {applyTargetReceipt,encode} from '../services/platform/c1/c1-target-offline.mjs';
import {generateKeyPairSync,createHash} from 'node:crypto';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {join} from 'node:path';
import {openScopedCard9Candidate,installLocalCard9AgentScope} from '../services/platform/c1/c1-scoped-card9-local.mjs';
import * as c from '../services/platform/c1/d1-card9-freeze-drain-coordinator.mjs';
import * as f from '../services/platform/d1-stage2-freeze-drain.mjs';
import { buildFreezeReceipt as buildAgentFreezeReceipt, readHighWaterMark as readAgentHighWaterMark, verifyV5FreezeHwm as verifyV5FreezeHwmAgent } from '../services/platform/c1/writer-freeze-receipt.mjs';
import { ensureDeltaJournal } from '../services/platform/d1-card8-delta-journal.mjs';
import {wireLegacyAgentFence} from '../services/platform/c1-agent-startup.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url));
const get=p=>import(pathToFileURL(join(root,'server/services',p)));
const DB=createRequire(pathToFileURL(join(root,'package.json')))('better-sqlite3');
const [creds,fixtures,authority,ctrl,orders,legacy]=await Promise.all([
 'platform/d1-stage2-credential-reconciliation.mjs','platform/d1-stage2-source-manifest.mjs','platform/single-writer-authority.mjs','platform/subscription-control-db.mjs','edge/order-credential-lifecycle.mjs','edge/data-plane-agent-service.mjs'
].map(get));
const {privateKey,publicKey}=generateKeyPairSync('ed25519');
const iso='2026-11-29T04:00:00.000Z',end='2026-11-29T04:15:00.000Z',expiresAt=Date.parse(end);
const pinned={source:'bwh-synthetic',target:'d1-synthetic',scope:'agent-only',version:'worker-fixture'};
const snapshot='s2s-card9-offline',checkpoint='s2s-checkpoint';
const base={...pinned,intent:'first',snapshot,checkpoint,initialEpoch:1,frozenEpoch:2,expiresAt};
function target(t,filename=':memory:'){
 const db=new DB(filename); t.after(()=>{if(db.open)db.close();});
 for(const name of ['0005_writer_authority_guard_slice.sql','0006_writer_authority_insert_guard_slice.sql'])
   db.exec(readFileSync(join(root,'workers/control-plane/migrations',name),'utf8'));
 db.exec(readFileSync(new URL('../services/platform/c1/c1-target-candidate.sql',import.meta.url),'utf8'));
 return db;
}
function transfer(db,{record,signature}) { return applyTargetReceipt(db,record,signature,{publicKey,pinned,now:()=>Date.parse(iso)}); }
const mk=(t,filename=':memory:')=>{const db=new DB(filename);t.after(()=>{if(db.open)db.close();});authority.ensureWriterAuthority(db);installLocalCard9AgentScope(db);return db;};
function sourceFixture(t,d=null,targetObservation,filename){
 const db=mk(t,filename);
 db.exec(fixtures.SNAPSHOT_FIXTURE_DDL.platform_portal_edge_credentials);
 creds.ensureCredentialVersionTracking(db);

 let reports;
 const open=({readPreparedTarget,readT6Target,sourceDb=db,clock=()=>new Date(iso)})=>openScopedCard9Candidate(sourceDb,{
   snapshotId:snapshot,now:clock,privateKey,pinned:{...pinned,intent:base.intent},readReports:()=>reports,readPreparedTarget,readT6Target,
 });
 const scope=open({readPreparedTarget:targetObservation??((basis)=>{
  if(!d)return null;
  const row=d.prepare('SELECT phase,epoch FROM platform_writer_authority').get();
  const receipt=d.prepare("SELECT intent,proof FROM c1_target_event WHERE intent=? AND kind='prepare'").get(basis.intent);
  return {...row,...receipt,target:pinned.target};
 })});
 const co=scope.coordinator;
 const schedulerQuiescence=f.buildSchedulerQuiescenceReceipt({snapshotId:snapshot,evidence:Object.fromEntries(f.SCHEDULER_JOBS.map(j=>[j.id,true]))});
 const callbackDrain=f.buildCallbackDrainReceipt({snapshotId:snapshot,callbacks:[]});
 const hwm=f.buildHwmCompletenessReceipt({snapshotId:snapshot,highWaterMark:{seq:7,snapshotId:snapshot},manifestSeq:7,rowCounts:{s2s_items:2}});
 // Use the Agent-scoped receipt builder exercised by the C1 coordinator.
 // Both source builders now use the same HWM definition.
 // A2 step (production executor d1-freeze-executor.mjs:830): the
 // journal tables must exist before the bundle's write-lock receipt
 // scans the table set — the reverse-direction gap (D-3 §4.1), which
 // only the bundle side can guarantee.
 ensureDeltaJournal(db);
 const agentWriteLock={kind:'write-lock',snapshotId:snapshot,
  receipt:buildAgentFreezeReceipt(db,{snapshotId:snapshot,checkpointId:checkpoint,outstandingJobs:[]}),
  doesNotProve:['scheduler quiescence','completed async callbacks','durable high-water mark completeness','safe cross-system freeze']};
 const readinessBundle=f.buildFreezeReadinessBundle({snapshotId:snapshot,schedulerQuiescence,callbackDrain,hwmCompleteness:hwm,
   writeLock:agentWriteLock,
   credentialManifestHash:creds.buildCredentialVersionManifest(db,{snapshotId:snapshot}).manifestHash});
 const coverageMatrix=c.buildWriterCoverageMatrix({fenced:Object.fromEntries(f.UNFENCED_WRITER_BASELINE.filter(x=>x.id!=='U-F17').map(x=>[x.id,'fixture']))});
 const drainTracker=c.createDrainTracker({timeoutMs:60000,now:()=>new Date(iso)});
 drainTracker.markSchedulerQuiesced();
 for(let i=0;i<2;i++)drainTracker.recordHwmObservation({rowCounts:{s2s_items:2},maxUpdatedAt:{s2s_items:iso}});
 const {freezeReceipt}=co.freeze({readinessBundle,coverageMatrix,drainTracker,checkpointId:checkpoint});
 const t1=freezeReceipt.receiptDigest;
 const instruction=co.issueSnapshotGateInstruction({freezeReceipt,schedulerQuiescence,callbackDrain,operator:'s2s-fixture',windowStart:iso,windowEnd:end});
 const manifest=c.buildSnapshotGateManifest({snapshotId:snapshot,checkpointId:checkpoint,freezeReceiptDigest:t1,basename:'s2s.sqlite',sha256:'a'.repeat(64),byteCount:4096,createdAt:iso,quickCheck:true,foreignKeys:true,schemaVersion:1,journalMode:'delete'});
 const bind=()=>co.bindSnapshotManifest({instruction,manifest,acceptance:{quickCheck:true,foreignKeys:true}});
 const ctx={snapshotId:snapshot,freezeReceiptDigest:t1,manifestDigest:manifest.manifestDigest};
 // V-5 de-presetting (G2 §5 / PR-5): the V-5 item is no longer a
 // pre-set pass. It is the real conclusion of the shared
 // verifyV5FreezeHwm over this fixture's frozen source db, and its
 // detail cites the evidence digest (v5:<evidenceDigest>) that
 // switchToD1 cross-checks in check #2. The same evidence object is
 // passed to switchToD1 as v5PrepareEvidence — this models the
 // production flow (check #1 observation -> report builder ->
 // switchToD1 input). The drain-bound scenario uses the digest of
 // the exact collector receipt verified by createDrainBoundC1Handoff.
 // The other 14 items remain caller-asserted fixture values, and are
 // labelled as such — this fixture tests handoff mechanics, not the
 // checks themselves. Conclusion source per item:
 //   C-1..C-7, V-1..V-4, V-6..V-8: caller-asserted synthetic fixture
 //   value (detail 'fixture'); NOT a measured conclusion.
 //   V-5: measured by verifyV5FreezeHwm (real HWM re-read).
 // Any test that needs a real conclusion for one of the 14 must
 // compute it (as V-5 does here) instead of pre-setting it.
 const v5Report=(drainDigest=null)=>{
   const {evidence: v5PrepareEvidence}=verifyV5FreezeHwmAgent(db,{
     snapshotId:snapshot,freezeReceipt,frozenEpoch:base.frozenEpoch,intent:base.intent,
     drainDigest,observedBy:'v5-prepare',evidenceKind:'c1',
     now:()=>new Date(iso),expiresAt,expectedReceiptDigest:t1,
   });
   const checks=Object.fromEntries(c.VERIFICATION_CHECK_IDS.map(id=>[id,
     id==='V-5' ? {passed:true,detail:`v5:${v5PrepareEvidence.evidenceDigest}`} : {passed:true,detail:'fixture'}]));
   const verificationReport=c.buildTwoSidedVerificationReport({snapshotId:snapshot,context:{kind:'freeze-switch',...ctx},checks});
   return {verificationReport,v5PrepareEvidence};
 };
 const {v5PrepareEvidence,verificationReport}=v5Report();
 reports={deltaReport:c.buildDeltaCatchupReport({...ctx,confirmedEmpty:true}),verificationReport};
 const basis={...base,t1,manifest:manifest.manifestDigest,delta:reports.deltaReport.reportDigest,verification:reports.verificationReport.reportDigest};
 const switchReports={...reports,freezeReceipt,v5PrepareEvidence,c1ApprovalRef:'fixture-approval',handover:{verifiedBy:'fixture',verifiedAt:iso,receiptRef:'fixture'}};
 const switchD1=()=>co.switchToD1({basis,...switchReports});
 const bindDrainReport=(digest)=>{
   const bound=v5Report(digest);
   reports={...reports,verificationReport:bound.verificationReport};
   basis.verification=bound.verificationReport.reportDigest;
   Object.assign(switchReports,bound);
 };
 return {db,scope,co,basis,bind,switchD1,open,switchReports,bindDrainReport,setReports:r=>reports=r,freezeReceipt,manifest};
}
test('scoped source signs from its committed ledger and will not sign early activation',async t=>{
 const d=target(t),{scope,basis,bind,switchD1}=sourceFixture(t,d);
 bind();
 const directory=mkdtempSync(join(tmpdir(),'c1-scope-'));
 t.after(()=>rmSync(directory,{recursive:true,force:true}));
 const read=async intent=>{
  const state=d.prepare('SELECT phase,epoch FROM platform_writer_authority').get();
  const events=Object.fromEntries(d.prepare('SELECT kind,proof FROM c1_target_event WHERE intent=?').all(intent).map(e=>[e.kind,e.proof]));
  return {...state,target:pinned.target,version:pinned.version,intent,acceptedEpoch:d.prepare('SELECT accepted_epoch FROM platform_writer_gate').get().accepted_epoch,
   eventCount:d.prepare('SELECT count(*) AS n FROM c1_target_event').get().n,prepareProof:events.prepare,activationProof:events.activate,abortProof:events.abort};
 };
 const run=createC1SignedStage({pinned:{...pinned,intent:basis.intent},publicKey,signFromSource:scope.signCurrent,
   target:{read,apply:async signed=>transfer(d,signed)},withHostLock:createC1HostLock(join(directory,'cutover.lock')),now:()=>Date.parse(iso)});
 assert.equal((await run('activate',basis)).code,'c1_stage_source_unverified');
 assert.equal((await run('prepare',basis)).status,'confirmed');
 assert.equal((await run('activate',basis)).code,'c1_stage_source_unverified');
 switchD1();
 assert.equal((await run('activate',basis)).status,'confirmed');
 assert.equal((await read(basis.intent)).acceptedEpoch,0);
});
test('one scoped Card 9 T2 activates D1, blocks old Agent writes, retains real order receipt and notice on same BWH',t=>{
 const d=target(t), {scope,db,basis,bind,switchD1}=sourceFixture(t,d);
 assert.equal(authority.readWriterAuthority(db).phase,'BWH_ACTIVE');
 assert.equal(scope.state().phase,'FROZEN');
 assert.throws(()=>scope.signCurrent('prepare',basis),{code:'c1_coordinator_snapshot_unbound'});
 bind();
 scope.signCurrent('prepare',basis);
 assert.throws(switchD1,{code:'c1_target_prepare_unverified'});
 assert.equal(scope.state().phase,'FROZEN');
 assert.equal(transfer(d,scope.signCurrent('prepare',basis)).state.phase,'FROZEN');
 assert.throws(()=>scope.signCurrent('prepare',{...basis,intent:'different'}),{code:'c1_scope_basis_mismatch'});
 assert.throws(()=>scope.signCurrent('activate',basis),{code:'c1_receipt_not_current'});
 const result=switchD1();
 const signed=scope.signCurrent('activate',basis);
 assert.equal(signed.record.sourceProof,result.coordinatorReceipt.receiptDigest);
 assert.equal(transfer(d,signed).state.epoch,3);
 assert.equal(transfer(d,signed).replayed,true);
 d.exec('CREATE TABLE test_business(id TEXT PRIMARY KEY)');
 assert.throws(()=>d.exec('UPDATE platform_writer_gate SET accepted_epoch=2'),/authority_denied/);
 d.exec("BEGIN; UPDATE platform_writer_gate SET accepted_epoch=3; INSERT INTO test_business VALUES('synthetic'); COMMIT;");
 assert.equal(d.prepare('SELECT count(*) AS n FROM test_business').get().n,1);
 assert.equal(scope.state().phase,'D1_ACTIVE');
 assert.equal(authority.readWriterAuthority(db).phase,'BWH_ACTIVE');
 assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='d1_freeze_drain_coordinator_log'").get().n,0);
 const control=ctrl.createSqliteSubscriptionControlStore({database:db});
 const channel='synthetic-channel',desired='desired-synth';
 const old=wireLegacyAgentFence(legacy.createDataPlaneAgentService({controlStore:control}),control,'scoped');
 for(const method of ['recordLease','recordReceipt','getDesiredState','getCredentialMaterials'])
   assert.throws(()=>old[method]({nodeRef:'node-1'},{}),{code:'agent_write_authority_not_bwh'});
 assert.equal(db.prepare('SELECT count(*) AS n FROM platform_edge_apply_receipts').get().n,0);
 control.recordEdgeDesiredStateNotification({id:'notification-1',nodeRef:'node-1',channelRef:channel,desiredStateRef:desired,generation:'gen_0123456789abcdef01234567',reason:'order',createdAt:iso});
 const order={id:'order-1',portalUserRef:'user-1',status:'delivered',expiresAt:'2099-01-01T00:00:00.000Z',edgeCredentialRef:'edgecred_order_1',edgeMaterialDigest:'digest_order_1',edgeChannelRef:channel};
 const retained=orders.createOrderCredentialLifecycleService({
  channelRef:channel,nowFn:()=>iso,executeProductionMutation:true,listOrders:()=>[order],listCurrentCredentials:()=>[],
  runtimeAdapter:{applyCredentialReconciliation:()=>({status:'applied',mutation:true,configTest:{exitCode:0,ok:true},service:{active:true,restarted:true},listener:{udp443:true},appliedAt:iso})},
  receiptStore:control,receiptIdFactory:()=> 'receipt-synth',desiredStateRefFactory:()=>desired
 });
 assert.equal(retained.reconcileOrderLifecycle({reason:'order_created',order}).ok,true);
 assert.equal(control.getEdgeApplyReceipt('receipt-synth').status,'applied');
 assert.equal(control.getEdgeDesiredStateNotification('notification-1').status,'applied');
});
test('scoped T5 before snapshot acceptance reopens only BWH scope; cannot forge D1 activation',t=>{
 const {scope,db,basis,co}=sourceFixture(t), d=target(t);
 co.unfreeze({reason:'snapshot did not bind',voidedFreezeReceiptRef:basis.t1});
 assert.equal(scope.state().phase,'BWH_ACTIVE');
 assert.equal(scope.state().epoch,3);
 assert.equal(scope.guarded(()=>42),42);
 assert.equal(authority.readWriterAuthority(db).epoch,1);
 assert.throws(()=>scope.signCurrent('activate',basis),{code:'c1_receipt_not_current'});
 assert.equal(d.prepare('SELECT phase FROM platform_writer_authority').get().phase,'BWH_ACTIVE');
});
test('scoped T5 after target prepare retires the exact intent on both sides',t=>{
 const d=target(t), {scope,db,basis,bind,co}=sourceFixture(t,d);
 bind();transfer(d,scope.signCurrent('prepare',basis));
 co.unfreeze({reason:'target ready but cancelled before T2',voidedFreezeReceiptRef:basis.t1});
 assert.equal(transfer(d,scope.signCurrent('abort',basis)).state.phase,'BWH_ACTIVE');
 assert.equal(scope.state().epoch,3);
 assert.equal(authority.readWriterAuthority(db).epoch,1);
 assert.throws(()=>scope.signCurrent('activate',basis),{code:'c1_receipt_not_current'});
});
function driver(t,{lose=null,readUnavailable=false,alterDelta=false,omitDelta=false,alternateCutoff=false}={}){
 const d=target(t),ctx=sourceFixture(t,d);
 let blockRead=readUnavailable, corrupt=false, calls=0;
 const repo={
  read(intent){
   if(blockRead)throw Error('unavailable simulation');
   const x=d.prepare('SELECT phase,epoch FROM platform_writer_authority').get();
   const rows=d.prepare('SELECT kind,proof FROM c1_target_event WHERE intent=?').all(intent);
   const receipts=Object.fromEntries(rows.map(r=>[r.kind,r.proof]));
   return {...x,intent:rows.length?intent:null,prepareProof:corrupt?'bad':receipts.prepare,activationProof:receipts.activate,
    ...pinned,verified:true,acceptedEpoch:d.prepare('SELECT accepted_epoch FROM platform_writer_gate').get().accepted_epoch};
  },
  apply(signed){
    calls++;
    if(lose==='before'&&signed.record.kind==='activate'){lose=null;throw Error('no commit');}
    const result=transfer(d,signed);
    if(lose==='after'&&signed.record.kind==='activate'){lose=null;throw Error('ACK lost');}
    return result;
  }
 };
 const baseline=new DB(':memory:'),frozenSource=new DB(':memory:'),deltaTarget=d;
 for(const db of [baseline,frozenSource,deltaTarget]){
   if(db!==d)t.after(()=>db.close());db.exec("CREATE TABLE c1_rehearsal_rows (id TEXT PRIMARY KEY, value TEXT); INSERT INTO c1_rehearsal_rows VALUES('a','before'),('b','obsolete');");
 }
 frozenSource.exec("UPDATE c1_rehearsal_rows SET value='after' WHERE id='a'; DELETE FROM c1_rehearsal_rows WHERE id='b'; INSERT INTO c1_rehearsal_rows VALUES('c','new');");
 const mapping={c1_rehearsal_rows:{pk:['id'],columns:['value']}};
 const readFinalDelta=basis=>{
   if(omitDelta)return undefined;
   const expected={snapshotId:basis.snapshot,manifestDigest:basis.manifest,freezeDigest:basis.t1,cutoff:iso,targetUuid:basis.target,
    workerVersion:basis.version,baseExportDigest:localProjectionDigest(baseline,mapping)};
   const res=runLocalFinalDelta({baseline,frozenSource,target:deltaTarget,mapping,expected,
     readFrozenSource:()=>({...expected,phase:ctx.scope.state().phase,cutoff:alternateCutoff?end:iso}),
     readTarget:()=>({...expected,phase:repo.read(basis.intent).phase}),
     now:()=>new Date(iso),
     afterCommit:(seq)=>{if(alterDelta&&seq===3)deltaTarget.exec("UPDATE c1_rehearsal_rows SET value='unexpected' WHERE id='c'");}});
   return res.delta;
 };
 const op=createC1Operator({mode:'local-rehearsal',source:ctx.scope,target:repo,pinned,now:()=>Date.parse(iso),withOperatorLock:fn=>fn(),readFinalDelta});
 ctx.bind();
 return {...ctx,op,repo,readFinalDelta,calls:()=>calls,block:()=>{blockRead=true;},corrupt:()=>{corrupt=true;}};
}
function asyncHandoff(t,f,{beforePostRead,afterSourceCommit,sourceReply,finalTableScope=['c1_rehearsal_rows'],drain}={}){
 const directory=mkdtempSync(join(tmpdir(),'c1-handoff-'));
 t.after(()=>rmSync(directory,{recursive:true,force:true}));
 let commits=0;
 const run=(drain?createDrainBoundC1Handoff:createC1ScopedHandoff)({
  ...drain,
  // G2 check #1 (PR-5): the drain handoff's prepare-time V-5 gate is
  // bound to this fixture's real source db and real T1 receipt.
  ...(drain?{readFreezeReceipt:()=>f.freezeReceipt,readSourceHighWaterMark:()=>readAgentHighWaterMark(f.db)}:{}),
  openSource:opts=>{
   const src=f.open(opts);
   return {...src,coordinator:{...src.coordinator,switchToD1:args=>{
    commits++;
    const reply=src.coordinator.switchToD1(args);
    afterSourceCommit?.(args);
    return sourceReply?sourceReply(reply):reply;
   }}};
  },
  pinned:{...pinned,intent:f.basis.intent},publicKey,now:()=>Date.parse(iso),
  lockPath:join(directory,'cutover.lock'),readSwitchReports:()=>f.switchReports,finalTableScope,readFinalDelta:f.readFinalDelta,
  target:{read:async intent=>{
   if(f.calls()===2)await beforePostRead?.();
   const row=f.repo.read(intent);
   return {...row,intent,eventCount:row.activationProof?2:row.prepareProof?1:0};
  },apply:f.repo.apply}
 });
 return {run,commits:()=>commits};
}
test('same lock spans real scoped T2 and D1 readback; a competing operator cannot sign or commit',async t=>{
 const f=driver(t,{lose:'after'});
 let release,reached;
 const barrier=new Promise(resolve=>{release=resolve;}), arrived=new Promise(resolve=>{reached=resolve;});
 const h=asyncHandoff(t,f,{beforePostRead:async()=>{reached();await barrier;}});
 assert.equal((await h.run('prepare',f.basis)).status,'confirmed');
 const first=h.run('commit',f.basis);
 await Promise.race([arrived,first.then(()=>{throw Error('commit did not reach target readback');})]);
 try{
  assert.equal(f.scope.state().phase,'D1_ACTIVE');
  await assert.rejects(h.run('commit',f.basis),{code:'c1_lock_held'});
 }finally{release();}
 assert.equal((await first).status,'confirmed');
 assert.equal(h.commits(),1);assert.equal(f.calls(),2);
 assert.equal((await h.run('activate',f.basis)).status,'already-recorded');
});
test('source outcome unknown retains the same lock, performs no activation, and prevents blind retry',async t=>{
 const f=driver(t);
 const h=asyncHandoff(t,f,{afterSourceCommit:()=>{throw Error('source confirmation lost');}});
 assert.equal((await h.run('prepare',f.basis)).status,'confirmed');
 assert.equal((await h.run('commit',f.basis)).status,'unknown');
 await assert.rejects(h.run('activate',f.basis),{code:'c1_lock_held'});
 assert.equal(f.scope.state().phase,'D1_ACTIVE');
 assert.equal(f.repo.read(f.basis.intent).phase,'FROZEN');
 assert.equal(h.commits(),1);assert.equal(f.calls(),1);
});
test('wrong scope or cutoff does not invoke the source committer',async t=>{
 for(const options of [{cutoff:true},{cutoff:false}]){
  const f=driver(t,{alternateCutoff:options.cutoff});
  const h=asyncHandoff(t,f,options.cutoff?{}:{finalTableScope:['other_table']});
  assert.equal((await h.run('prepare',f.basis)).status,'confirmed');
  assert.equal((await h.run('commit',f.basis)).status,'stopped');
  assert.equal(h.commits(),0);assert.equal(f.calls(),1);
  assert.equal(f.scope.state().phase,'FROZEN');
 }
});
test('mismatched source commit proof never reaches the D1 activation write',async t=>{
 const f=driver(t), h=asyncHandoff(t,f,{sourceReply:()=>({coordinatorReceipt:{receiptDigest:'f'.repeat(64)}})});
 assert.equal((await h.run('prepare',f.basis)).status,'confirmed');
 assert.equal((await h.run('commit',f.basis)).status,'unknown');
 assert.equal(f.scope.state().phase,'D1_ACTIVE');
 assert.equal(f.repo.read(f.basis.intent).phase,'FROZEN');
 assert.equal(f.calls(),1);
 await assert.rejects(h.run('activate',f.basis),{code:'c1_lock_held'});
});
test('operator confirms exact durable activation when ACK is lost after commit; resume does not reapply',async t=>{
 const f=driver(t,{lose:'after'});
 assert.deepEqual(await f.op.prepare(f.basis),{status:'prepared',trafficOpened:false});
 assert.deepEqual(await f.op.commit(f.basis,f.switchReports),{status:'activated',trafficOpened:false});
 assert.deepEqual(await f.op.resume(f.basis),{status:'activated',trafficOpened:false});
 assert.equal(f.calls(),2);
});
test('operator parks partial commit, then resumes only the exact target; source T2 is not repeated',async t=>{
 const f=driver(t,{lose:'before'});
 assert.equal((await f.op.prepare(f.basis)).status,'prepared');
 assert.equal((await f.op.commit(f.basis,f.switchReports)).status,'activation_pending');
 assert.equal(f.scope.state().phase,'D1_ACTIVE');
 assert.equal((await f.op.commit(f.basis,f.switchReports)).status,'requires_resume');
 assert.equal(f.calls(),2);
 f.corrupt();assert.equal((await f.op.resume(f.basis)).status,'stop_target_mismatch');assert.equal(f.calls(),2);
});
test('operator refuses incorrect prepared readback and unknown results without source or target mutation',async t=>{
 const f=driver(t);
 assert.equal((await f.op.prepare(f.basis)).status,'prepared');
 f.corrupt();assert.equal((await f.op.commit(f.basis,f.switchReports)).status,'stop_target_mismatch');
 assert.equal(f.scope.state().phase,'FROZEN');assert.equal(f.calls(),1);
 f.block();assert.equal((await f.op.commit(f.basis,f.switchReports)).status,'stop_unknown');assert.equal(f.calls(),1);
 assert.throws(()=>createC1Operator({mode:'production'}),{code:'c1_operator_requires_local_rehearsal'});
});
test('operator can explicitly resume a matching frozen target after partial commit',async t=>{
 const f=driver(t,{lose:'before'});await f.op.prepare(f.basis);
 assert.equal((await f.op.commit(f.basis,f.switchReports)).status,'activation_pending');
 assert.equal((await f.op.resume(f.basis)).status,'activated');
 assert.equal((await f.op.resume(f.basis)).status,'activated');
 assert.equal(f.calls(),3);
});
test('D-4: signCurrent returns the same receipt for the same (kind, basis) while source state is unchanged',t=>{
 const d=target(t),{scope,basis,bind,switchD1}=sourceFixture(t,d);
 bind();
 const digest=x=>createHash('sha256').update(encode(x)).digest('hex');
 const first=scope.signCurrent('prepare',basis);
 const second=scope.signCurrent('prepare',basis);
 assert.deepEqual(second.record,first.record);
 assert.ok(Buffer.from(second.signature).equals(Buffer.from(first.signature)));
 assert.equal(first.record.sourceProof,basis.t1);
 assert.equal(digest(first.record),digest(second.record));
 transfer(d,first);
 const switched=switchD1();
 const a1=scope.signCurrent('activate',basis);
 const a2=scope.signCurrent('activate',basis);
 assert.deepEqual(a2.record,a1.record);
 assert.ok(Buffer.from(a2.signature).equals(Buffer.from(a1.signature)));
 assert.equal(a1.record.sourceProof,switched.coordinatorReceipt.receiptDigest);
 assert.equal(digest(a1.record),digest(a2.record));
});
test('C1 will not submit T2 for missing, mismatched-cutoff, or mismatched final data evidence',async t=>{
 for(const [options,code] of [[{omitDelta:true},'delta_context_mismatch'],[{alternateCutoff:true},'delta_source_cutoff_mismatch'],[{alterDelta:true},'comparison_not_complete']]){
   const f=driver(t,options);
   assert.equal((await f.op.prepare(f.basis)).status,'prepared');
   assert.deepEqual(await f.op.commit(f.basis,f.switchReports),{status:'stop_final_delta',trafficOpened:false,code});
   assert.equal(f.scope.state().phase,'FROZEN');
   assert.equal(f.calls(),1);
 }
});

const collector=generateKeyPairSync('ed25519');
function drainFixture(f,{unresolved=false,key=collector.privateKey,target=f.basis.target,nodeInventory='2'.repeat(64)}={}){
 const pollIntervalMs=1000;
 let collectorNow=Date.parse(iso)-DRAIN_HWM_INTERVAL_MS-(unresolved?pollIntervalMs:0);
 const writes=unresolved?[{id:'fixture-pending',kind:'fixture-write',state:'inflight'}]:[];
 return collectDrainEvidence({
  basis:{...f.basis,target},db:f.db,
  getInFlightStatus:()=>({inFlightObservations:writes.length,inFlightDeltaSampleWrites:0,inFlightCumulativeSampleWrites:0,quiesced:!unresolved,writes}),
  readSchedulerStates:()=>Object.fromEntries(freezeSchedulerStates),
  readOutstandingJobs:()=>[],
  readDrainScope:()=>({tables:['c1_rehearsal_rows'],keyRanges:[]}),
  readInventoryDigests:()=>({sourceInventory:'1'.repeat(64),nodeInventory}),
  sign:createEd25519Signer(key),nowMs:()=>collectorNow,
  sleep:async ms=>{collectorNow+=ms;},inflightPollIntervalMs:pollIntervalMs,inflightTimeoutMs:pollIntervalMs,
 });
}
const freezeSchedulerStates=f.SCHEDULER_JOBS.map(({id})=>[id,{stopped:true,evidence:'fixture scheduler stopped'}]);
test('drain gate: exact trusted proof completes real local signed source-to-target handoff with writes closed',async t=>{
 const f=driver(t);
 const evidence=await drainFixture(f);
 f.bindDrainReport(evidence.digest);
 const h=asyncHandoff(t,f,{drain:{readDrain:()=>evidence,collectorKey:collector.publicKey,expectedDrainDigest:evidence.digest},
  afterSourceCommit:args=>assert.match(args.handover.receiptRef,new RegExp('#drain-sha256:'+evidence.digest))});
 assert.equal((await h.run('prepare',f.basis)).status,'confirmed');
 assert.equal((await h.run('commit',f.basis)).status,'confirmed');
 assert.equal(f.scope.state().phase,'D1_ACTIVE');
 assert.equal(f.repo.read(f.basis.intent).phase,'D1_ACTIVE');
 assert.equal(f.repo.read(f.basis.intent).acceptedEpoch,0);
});
for(const [label,code,get] of [
 ['unresolved','c1_drain_incomplete',f=>drainFixture(f,{unresolved:true})],
 ['bad signature','c1_drain_signature_invalid',f=>drainFixture(f,{key:privateKey})],
 ['wrong target','c1_drain_context_mismatch',f=>drainFixture(f,{target:'wrong-d1'})],
 ['missing','c1_drain_evidence_unavailable',()=>null]
]){
 test('drain gate: '+label+' cannot sign prepare or write target',async t=>{
  const f=driver(t);
  const evidence=await get(f);
  const expectedDigest=evidence?.digest??'0'.repeat(64);
  assert.throws(()=>requireC1Drain({evidence,basis:f.basis,collectorKey:collector.publicKey,expectedDigest,now:Date.parse(iso)}),{code});
  const h=asyncHandoff(t,f,{drain:{readDrain:()=>evidence,collectorKey:collector.publicKey,
    expectedDrainDigest:expectedDigest}});
  assert.equal((await h.run('prepare',f.basis)).status,'stopped');
  assert.equal(f.scope.state().phase,'FROZEN');assert.equal(f.calls(),0);
 });
}
test('drain gate: the V-5 report must bind the verified drain receipt before T2',async t=>{
 const f=driver(t);
 const evidence=await drainFixture(f);
 const h=asyncHandoff(t,f,{drain:{readDrain:()=>evidence,collectorKey:collector.publicKey,expectedDrainDigest:evidence.digest}});
 assert.equal((await h.run('prepare',f.basis)).status,'confirmed');
 assert.deepEqual(await h.run('commit',f.basis),{status:'unknown',retainLock:true,trafficOpened:false});
 assert.equal(f.scope.state().phase,'FROZEN');
 assert.equal(h.commits(),0);
});

test('drain gate: changed proof between prepare and commit stops before source commit',async t=>{
 const f=driver(t);
 let evidence=await drainFixture(f);
 const expectedDigest=evidence.digest;
 f.bindDrainReport(expectedDigest);
 const h=asyncHandoff(t,f,{drain:{readDrain:()=>evidence,collectorKey:collector.publicKey,expectedDrainDigest:expectedDigest}});
 assert.equal((await h.run('prepare',f.basis)).status,'confirmed');
 evidence=await drainFixture(f,{nodeInventory:'f'.repeat(64)});
 assert.equal((await h.run('commit',f.basis)).status,'stopped');
 assert.equal(h.commits(),0);assert.equal(f.calls(),1);
});

test('G2 check #1: a business write after T1 stops prepare before the source signer runs',async t=>{
 const f=driver(t);
 const evidence=await drainFixture(f);
 const h=asyncHandoff(t,f,{drain:{readDrain:()=>evidence,collectorKey:collector.publicKey,expectedDrainDigest:evidence.digest}});
 // The drain evidence still verifies — it was collected against the
 // frozen HWM — but a business write into a non-excluded source table
 // moves the live HWM, so check #1 refuses prepare before the source
 // signer runs. The exact freeze_v5_* code is asserted at the
 // verifyV5FreezeHwm unit level (the stage masks sign errors as
 // c1_stage_source_unverified); here the stopped status, the FROZEN
 // phase, and the zero signer calls are the integration assertions.
 f.db.prepare("INSERT INTO platform_portal_edge_credentials (request_id, edge_channel_ref, edge_credential_ref, edge_material_digest, ordinal) VALUES ('s2s-drift-001', 's2s-channel-a', 's2s-cred-drift', 'sha256:s2s-synthetic-material', 0)").run();
 assert.equal((await h.run('prepare',f.basis)).status,'stopped');
 assert.equal(f.scope.state().phase,'FROZEN');assert.equal(f.calls(),0);
});

// --- G1 hwm-v2 (PR-4): T2 / T3 / T4 / T10 / T11 / T12 ----------------------

test('G1-T2 v2 exclusion holds: after freeze + instruction + binding, two fresh HWM observations each equal the T1 receipt HWM',t=>{
 const {db,bind,freezeReceipt}=sourceFixture(t);
 bind();
 // The two fresh reads model the two drain observations (60 s apart in
 // production): the instruction row (+1) and the binding row (+1) are
 // both in excluded tables, so neither moves the HWM.
 assert.deepEqual(readAgentHighWaterMark(db),freezeReceipt.highWaterMark);
 assert.deepEqual(readAgentHighWaterMark(db),freezeReceipt.highWaterMark);
});

test('G1-T3 prepare still equals: after signCurrent(\'prepare\'), a fresh HWM still equals the T1 receipt HWM',t=>{
 const {db,scope,basis,bind,freezeReceipt}=sourceFixture(t);
 bind();
 scope.signCurrent('prepare',basis);
 // The prepare signature writes one row to c1_scoped_signed_basis —
 // excluded — so the HWM does not move.
 assert.deepEqual(readAgentHighWaterMark(db),freezeReceipt.highWaterMark);
});

test('G1-T4 T2 still equals: after switchToD1, a fresh HWM still equals the T1 receipt HWM',t=>{
 const d=target(t),{db,scope,basis,bind,switchD1,freezeReceipt}=sourceFixture(t,d);
 bind();
 transfer(d,scope.signCurrent('prepare',basis));
 switchD1();
 assert.equal(scope.state().phase,'D1_ACTIVE');
 // The T2 transition writes one coordinator-log row — excluded — so
 // the HWM does not move.
 assert.deepEqual(readAgentHighWaterMark(db),freezeReceipt.highWaterMark);
});

test('G1-T10 gate refusal and void rows are excluded: fresh HWM still equals the T1 receipt HWM',t=>{
 const {db,co,bind,freezeReceipt,manifest}=sourceFixture(t);
 // Refusal: a scheduler receipt with one job not quiesced writes a
 // refusal row to the snapshot-gate log.
 const scheduler=f.buildSchedulerQuiescenceReceipt({snapshotId:snapshot,evidence:Object.fromEntries(f.SCHEDULER_JOBS.map(j=>[j.id,true]))});
 scheduler.jobs.find(j=>j.id==='W-116').quiesced=false;
 assert.throws(()=>co.issueSnapshotGateInstruction({freezeReceipt,schedulerQuiescence:scheduler,callbackDrain:f.buildCallbackDrainReceipt({snapshotId:snapshot,callbacks:[]}),operator:'s2s-fixture',windowStart:iso,windowEnd:end}),{code:'freeze_snapshot_gate_refused'});
 assert.deepEqual(readAgentHighWaterMark(db),freezeReceipt.highWaterMark);
 // Void: bind a manifest, then void it — the void row is excluded too.
 bind();
 co.voidSnapshotManifest({snapshotId:snapshot,manifestDigest:manifest.manifestDigest,reason:'s2s-g1-t10'});
 assert.deepEqual(readAgentHighWaterMark(db),freezeReceipt.highWaterMark);
});

test('G1-T11 tampering with the signed-basis row still refuses switchToD1 with c1_scope_basis_mismatch',t=>{
 const d=target(t),{db,scope,basis,bind,switchD1}=sourceFixture(t,d);
 bind();
 transfer(d,scope.signCurrent('prepare',basis));
 // Simulate tampering: the basis table's immutability triggers must be
 // dropped first — in production no code path can UPDATE the row, so
 // dropping the trigger models an attacker bypassing the trigger.
 db.exec('drop trigger if exists c1_scoped_basis_no_update');
 db.prepare('update c1_scoped_signed_basis set basis_text = ? where freeze_digest = ?').run('tampered',basis.t1);
 assert.throws(switchD1,{code:'c1_scope_basis_mismatch'});
 assert.equal(scope.state().phase,'FROZEN');
});

test('G1-T12 deleting a middle snapshot-gate log row still refuses verification',t=>{
 const {db,bind}=sourceFixture(t);
 bind();
 // The log now holds the instruction row (seq 1) and the binding row
 // (seq 2). Deleting the middle (first) row breaks the hash chain.
 const before=c.readSnapshotGateLog(db);
 assert.equal(before.length,2);
 db.prepare('delete from d1_agent_snapshot_gate_log where seq = 1').run();
 assert.throws(()=>c.verifySnapshotGateLog(db),{code:'freeze_snapshot_gate_log_broken'});
});

function t6Fixture(t,{withD1Writes=false,beforeTargetReturn,afterTargetReturn}={}){
 const directory=mkdtempSync(join(tmpdir(),'c1-t6-'));
 const sourcePath=join(directory,'source.sqlite'),targetPath=join(directory,'target.sqlite');
 let dst=target(t,targetPath);
 const f=sourceFixture(t,dst,undefined,sourcePath);
 f.bind();
 transfer(dst,f.scope.signCurrent('prepare',f.basis));
 f.switchD1();
 transfer(dst,f.scope.signCurrent('activate',f.basis));
 if(withD1Writes)dst.prepare('UPDATE platform_writer_gate SET accepted_epoch=3 WHERE singleton=1').run();
 const recovery=f.co.enterRecovery({trigger:'post-switch-mismatch'});
 dst.prepare("UPDATE platform_writer_authority SET phase='RECOVERY', epoch=4 WHERE singleton=1").run();
 const now=Date.now();
 const pins={...pinned,intent:f.basis.intent};
 const returnWindow={intent:pins.intent,target:pins.target,version:pins.version,scope:pins.scope,notBefore:now-1000,expiresAt:now+300000};
 const approval={
   yiApprovalRef:'s2s-t6-approval',
   approvedRecoveryProof:recovery.coordinatorReceipt.receiptDigest,
   rejectionReceiptDigest:'2'.repeat(64),
   differenceExplanationsDigest:'3'.repeat(64),
   d1Disposition:'flip-to-bwh',
   credentialManifestDispositionRef:'s2s-t6-manifest',
 };
 let interrupted=false,attempts=0;
 const reopened=[];
 function mount(sourceDb,targetDb,{readReturnApproval=()=>approval}={}){
   const port=createC1BoundD1Port({
     pinned:pins,publicKey,returnWindow,now:()=>now,
     binding:{withSession(mode){
       assert.equal(mode,'first-primary');
       return {prepare(sql){
         const statement=targetDb.prepare(sql);
         return {bind(...params){return {async run(){
           if(statement.reader){
             if(interrupted)throw Error('independent primary read unavailable');
             return {success:true,meta:{changes:0},results:statement.all(...params)};
           }
           attempts++;
           beforeTargetReturn?.(params);
           const {changes}=statement.run(...params);
           afterTargetReturn?.(sourceDb,targetDb);
           if(interrupted)throw Error('transport interrupted after commit');
           return {success:true,meta:{changes},results:[]};
         }}}};
       }};
     }},
   });
   return {
     run:createC1ScopedHandoff({
       pinned:pins,publicKey,target:port,returnWindow,readReturnApproval,now:()=>now,
       openSource:args=>f.open({...args,sourceDb,clock:()=>new Date(now)}),
       lockPath:join(directory,'operator.lock'),
       readSwitchReports:()=>f.switchReports,
       finalTableScope:['c1_rehearsal_rows'],
       readFinalDelta:()=>{throw Error('forward-only callback');},
     }),
     port,
   };
 }
 t.after(()=>{
   for(const db of reopened)db.close();
   rmSync(directory,{recursive:true,force:true});
 });
 return {
   ...f,dst,pins,approval,mount,
   reopen(){
     const source=new DB(sourcePath),targetDb=new DB(targetPath);
     reopened.push(source,targetDb);
     return {source,targetDb};
   },
   attempts:()=>attempts,
   setInterrupted:value=>{interrupted=value;},
 };
}

test('T6 reads durable receipts from both ends and resumes after target-only commit',async t=>{
 let fixture;
 fixture=t6Fixture(t,{afterTargetReturn(sourceDb){
   assert.equal(sourceDb.prepare('SELECT phase FROM platform_agent_writer_authority').get().phase,'RECOVERY');
   fixture.setInterrupted(true);
 }});
 const first=fixture.mount(fixture.db,fixture.dst);
 const pending=await first.run('return',fixture.basis);
 assert.equal(pending.status,'return_pending');
 assert.equal(fixture.scope.state().phase,'RECOVERY');
 assert.equal(fixture.attempts(),1);
 fixture.db.close();
 fixture.dst.close();

 // Reopen the actual SQLite and D1-shaped files, with no previous in-memory
 // stage, acknowledgment or source observation.
 const {source,targetDb}=fixture.reopen();
 fixture.setInterrupted(false);
 const second=fixture.mount(source,targetDb,{readReturnApproval:()=>{throw Error('second approval requested');}});
 const completed=await second.run('return',fixture.basis);
 assert.equal(completed.status,'returned');
 assert.equal(completed.operationId,pending.operationId);
 assert.equal(completed.epoch,5);
 assert.match(completed.sourceReceiptDigest,/^[a-f0-9]{64}$/);
 assert.match(completed.targetReceiptDigest,/^[a-f0-9]{64}$/);
 assert.equal(fixture.attempts(),1);
 const observed=await second.port.readReturn(fixture.basis.intent);
 assert.equal(observed.returnSourceProof,completed.operationId);
 assert.equal(observed.returnProof,completed.targetReceiptDigest);
 assert.deepEqual(source.prepare('SELECT authority,phase,epoch FROM platform_agent_writer_authority').get(),{authority:'BWH',phase:'BWH_ACTIVE',epoch:5});
 assert.equal(authority.readWriterAuthority(source).epoch,1);
 assert.deepEqual(await second.run('return',fixture.basis),completed);
 assert.equal(fixture.attempts(),1);
});

test('T6 resumes an exact attempted request when the independent primary read finds no committed return',async t=>{
 const submissions=[];
 const fixture=t6Fixture(t,{beforeTargetReturn(params){
   submissions.push(params);
   if(submissions.length===1)throw Error('transport interrupted before submission');
 }});
 const first=fixture.mount(fixture.db,fixture.dst);
 const pending=await first.run('return',fixture.basis);
 assert.equal(pending.status,'return_pending');
 assert.equal(fixture.scope.state().phase,'RECOVERY');
 assert.equal((await first.port.readReturn(fixture.basis.intent)).returnProof,null);
 const resumed=fixture.mount(fixture.db,fixture.dst);
 const completed=await resumed.run('return',fixture.basis);
 assert.equal(completed.status,'returned');
 assert.equal(completed.operationId,pending.operationId);
 assert.deepEqual(submissions[1],submissions[0]);
 assert.equal(fixture.dst.prepare('SELECT count(*) AS count FROM c1_target_return').get().count,1);
});

test('T6 keeps writes fenced for missing approval, wrong basis and D1 activity without reverse reconciliation',async t=>{
 const fixture=t6Fixture(t);
 const noApproval=fixture.mount(fixture.db,fixture.dst,{readReturnApproval:()=>null});
 assert.equal((await noApproval.run('return',fixture.basis)).code,'c1_return_approval_unavailable');
 const configured=fixture.mount(fixture.db,fixture.dst);
 assert.equal((await configured.run('return',{...fixture.basis,target:'different-synthetic-target'})).code,'c1_return_binding_mismatch');
 assert.equal(fixture.scope.state().phase,'RECOVERY');
 assert.equal(fixture.attempts(),0);

 const written=t6Fixture(t,{withD1Writes:true});
 const active=written.mount(written.db,written.dst);
 assert.equal((await active.run('return',written.basis)).code,'c1_return_reverse_reconciliation_required');
 assert.equal(written.scope.state().phase,'RECOVERY');
 assert.equal((await active.port.readReturn(written.basis.intent)).phase,'RECOVERY');
 assert.equal(written.attempts(),0);
});
