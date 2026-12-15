import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {target,expectedBootstrap,buildBindingStatement,makeCreateBatch,names} from './l1-d1-receipt-bootstrap.mjs';
import {transitionL1RestartState} from './l1-restart-state-control.mjs';
import {verifyNativeBinding,planRollback} from './l1-native-source-change.mjs';
import {decideHostStart} from './l1-bwh-restart-condition.mjs';
import tables from './v03-source-tables.json' with {type:'json'};
const ddl=readFileSync(process.argv[2],'utf8'),hex='a'.repeat(64);
const stub={target,authority:'BWH',phase:'BWH_ACTIVE',epoch:1,gate:0,counts:Object.fromEntries(tables.map(k=>[k,0])),guardTables:[],workerBoundToTarget:false};
function tx(db,b){
 db.exec('BEGIN IMMEDIATE');
 try{for(const q of b)db.prepare(q.sql).run(...q.params??[]);db.exec('COMMIT');}
 finally{if(db.isTransaction)db.exec('ROLLBACK');}
}
function dbFor(t){const d=new DatabaseSync(':memory:');t.after(()=>d.close());d.exec(ddl);return d;}
test('exact empty D1 batch creates only three receipt structures; binding starts empty',t=>{
 const d=dbFor(t), p=expectedBootstrap(stub);
 assert.equal(p.mutationAuthorized,false);tx(d,p.batch);
 const q=d.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'l1_load_%' ORDER BY name");
 assert.deepEqual(q.all().map(x=>x.name),[...names].sort());
 assert.equal(d.prepare('SELECT count(*) n FROM l1_load_binding').get().n,0);
 tx(d,[buildBindingStatement({target,identity:hex})]);
 assert.equal(d.prepare('SELECT identity FROM l1_load_binding').get().identity,hex);
 assert.throws(()=>tx(d,[buildBindingStatement({target,identity:'f'.repeat(64)})]),/constraint/i);
 assert.equal(d.prepare('SELECT count(*) AS n FROM l1_load_binding').get().n,1);
});
test('wrong UUID, binding or count preflight stops and SQLite transaction nonempty check rolls back schema',t=>{
 for(const s of [{...stub,target:{...target,uuid:'other'}},{...stub,epoch:2},{...stub,workerBoundToTarget:true},{...stub,guardTables:['l1_load_receipt']}])
  assert.throws(()=>expectedBootstrap(s),/not_verified_empty/);
 const d=dbFor(t);
 d.exec("INSERT INTO platform_accounts (id,owner_ref,status,created_at,updated_at) VALUES ('test','owner','active','2026-09-01','2026-09-01')");
 assert.throws(()=>tx(d,makeCreateBatch()),/check constraint/i);
 assert.equal(d.prepare("SELECT count(*) n FROM sqlite_schema WHERE name LIKE 'l1_load_%'").get().n,0);
});
const dbIdentity='20:42', round={snapshotId:'s2s-d1-freeze-20261129-synthetic',fromEpoch:3,restoreBy:100,verifyBy:200};
const idle={kind:'l1-restart-control-v1',dbIdentity,mode:'idle'};
const live={authority:'BWH',phase:'BWH_ACTIVE',epoch:3,identityPinned:true,chainValid:true};
const frozen={...live,phase:'FROZEN',epoch:4,transitionId:'T1',snapshotId:round.snapshotId,freezeDigest:hex};
const thaw={...live,epoch:5,transitionId:'T5',snapshotId:round.snapshotId,freezeDigest:hex,exactT1Link:true,applicationRestored:true};
const move=(state,action,witness,attempted)=>transitionL1RestartState({state,dbIdentity,action,round,witness,attempted});
test('restart hold before T1 can clear only on known absence or protected same-round T5 after app health',()=>{
 const arming=move(idle,'arm',live,false);
 assert.equal(decideHostStart({state:arming,dbIdentity}),'HOLD_PENDING_T1');
 assert.throws(()=>move(arming,'cancel-never-submitted',live,null),/uncertain/);
 assert.throws(()=>move(arming,'cancel-never-submitted',live,true),/uncertain/);
 assert.deepEqual(move(arming,'cancel-never-submitted',live,false),idle);
 const armed=move(arming,'confirm-t1',frozen,true);
 assert.equal(decideHostStart({state:armed,dbIdentity,observe:()=>thaw}),'ALLOW_EXACT_T5');
 assert.throws(()=>move(armed,'finish-after-recovery',{...thaw,freezeDigest:'b'.repeat(64)},true),/durable_t5/);
 assert.throws(()=>move(armed,'finish-after-recovery',{...thaw,applicationRestored:false},true),/durable_t5/);
 assert.deepEqual(move(armed,'finish-after-recovery',thaw,true),idle);
 const plan=planRollback({state:armed,dbIdentity,round,witness:thaw,attempted:true,oldRelease:'/opt/proxy-gateway-minimal-candidate/releases/old',oldUnitSha:hex});
 assert.equal(plan.overwriteDatabase,false);assert.equal(plan.mutationAuthorized,false);
});
test('private source binding readiness needs truly independent exact recovery and persistent hold',()=>{
 const policy={kind:'l1-source-window-v1',enableNativeSource:true,releaseSha:hex,unit:'proxy-gateway-candidate.service',serviceUser:'proxy-gateway',socketPath:'/run/flylink-d1-source/ops.sock',
 dbIdentity,expectedUnitSha:hex,round};
 const active={unit:policy.unit,user:policy.serviceUser,active:true,releaseSha:hex,systemdSha:hex,dbIdentity,pid:10};
 const ready={alive:true,writeRecoveryArmed:true,releasePinned:true,databasePinned:true,safeUntil:'until_outcome_known',independent:true,snapshotId:round.snapshotId,epoch:round.fromEpoch,restoreBy:100,verifyBy:200,dbIdentity,pid:11};
 const p={policy,active,guardState:move(idle,'arm',live,false),ready,clock:()=>10};
 assert.equal(verifyNativeBinding(p).ready,true);
 assert.throws(()=>verifyNativeBinding({...p,ready:{...ready,pid:10}}),/recovery/);
 assert.throws(()=>verifyNativeBinding({...p,active:{...active,releaseSha:'b'.repeat(64)}}),/host_mismatch/);
 assert.throws(()=>verifyNativeBinding({...p,guardState:idle}),/hold_not_armed/);
 assert.throws(()=>verifyNativeBinding({...p,clock:()=>100}),/policy_not_ready/);
});

import {mountNativeSourceWindow} from './l1-native-source-change.mjs';
test('wired native hook installs only for this PID and stops on changed release or recovery loss',async()=>{
 const policy={kind:'l1-source-window-v1',enableNativeSource:true,releaseSha:hex,unit:'proxy-gateway-candidate.service',serviceUser:'proxy-gateway',socketPath:'/run/flylink-d1-source/ops.sock',dbIdentity,expectedUnitSha:hex,round};
 let active={unit:policy.unit,user:policy.serviceUser,active:true,releaseSha:hex,systemdSha:hex,dbIdentity,pid:process.pid};
 let ready={alive:true,writeRecoveryArmed:true,releasePinned:true,databasePinned:true,safeUntil:'until_outcome_known',independent:true,snapshotId:round.snapshotId,epoch:round.fromEpoch,restoreBy:100,verifyBy:200,dbIdentity,pid:process.pid+1};
 const arming=move(idle,'arm',live,false);let n=0, arg;
 const opts={expectedIdentity:{dev:20n,ino:42n},readPolicy:()=>policy,readActive:()=>active,readGuard:()=>arming,
  readRecovery:async()=>ready,clock:()=>10,install:x=>{n++;arg=x;return 'mounted';}};
 assert.equal(await mountNativeSourceWindow(opts),'mounted');
 assert.equal(arg.verifyLiveBinding(),true);
 ready={...ready,alive:false};
 await assert.rejects(arg.inspectRecovery(),/recovery_not_verified/);
 await assert.rejects(mountNativeSourceWindow(opts),/recovery_not_verified/);
 active={...active,pid:process.pid+10};
 assert.equal(arg.verifyLiveBinding(),false);
 assert.equal(n,1);
});

import {persistT1BeforeRecovery} from './l1-native-source-change.mjs';
import {digest} from './l1-restart-state-control.mjs';
test('exact T5 can recover even if restart state cannot be written, but does not authorize restart',async()=>{
 let current=move(idle,'arm',live,false),count=0;
 const g={read:()=>current,apply:({expectedDigest,inputs})=>{
  assert.equal(expectedDigest,digest(current));
  current=transitionL1RestartState({...inputs,state:current});return {state:current};
 }};
 const opts={guard:g,dbIdentity,round,readFrozen:()=>frozen,hasAttempt:()=>true,recover:r=>{
  assert.equal(r.freezeDigest,frozen.freezeDigest);count++;return 'same_round_recovery_started';
 }};
 await assert.rejects(persistT1BeforeRecovery({...opts,hasAttempt:()=>false}),/not_durably_claimed/);
 assert.equal(count,0);
 const hold=await persistT1BeforeRecovery({...opts,guard:{...g,apply:()=>{throw Error('sync_failed');}}});
 assert.equal(hold.restartHoldVerified,false);assert.equal(current.mode,'arming');assert.equal(count,1);
 const ok=await persistT1BeforeRecovery(opts);
 assert.equal(ok.restartHoldVerified,true);assert.equal(current.round.freezeDigest,frozen.freezeDigest);assert.equal(count,2);
});