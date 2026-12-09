import test from 'node:test';
import assert from 'node:assert/strict';
import {transitionL1RestartState} from './l1-restart-state-control.mjs';
import {classifyRecoveryBoot} from './l1-bwh-host-recovery.mjs';
import {runBwhRoundCommand} from './bwh-source-round.mjs';

function fixture(overrides={}){
  const round={snapshotId:'s2s-d1-freeze-20261129-example',fromEpoch:5,restoreBy:1400,verifyBy:2000};
  const calls=[]; let i=0, time=1000;
  const basic={chainValid:true,identityPinned:true,authority:'BWH',snapshotId:round.snapshotId,fromEpoch:5,freezeDigest:'e'.repeat(64)};
  const first={...basic,phase:'FROZEN',transitionId:'T1',epoch:6};
  const after={...basic,phase:'BWH_ACTIVE',transitionId:'T5',epoch:7,exactT1Link:true};
  const host={resumePreflight(){calls.push('resume-preflight');return {ready:true,round};},
    resumeCapture(){calls.push('resume-capture');return {status:'source_sealed',seal:{snapshotSha:'f'.repeat(64)}};},
    confirmRecoveredT1(){calls.push('confirm-recovered');},
    readExistingSeal(){calls.push('existing-seal');return {status:'source_sealed',seal:{snapshotSha:'f'.repeat(64)}};},preflight(){calls.push('preflight');return {ready:true,round};},status(){calls.push('status');return {state:'STATUS'};},
    claim(){calls.push('claim');},submit(){calls.push('submit');return {submitted:true};},
    observe(){return i++===0?first:after;},confirmT1(){calls.push('confirm');},
    capture(){calls.push('capture');return {status:'source_sealed',seal:{snapshotSha:'f'.repeat(64)}};},
    restoreApplication(){calls.push('restore');return {restored:true};},record(){calls.push('record');},...overrides};
  const run=(mode)=>runBwhRoundCommand([mode],host,{clock:()=>time,interval:100,sleep:async ms=>{time+=ms;}});
  return {run,calls,first,after};
}

test('standalone preflight and status do not initiate a round',async()=>{
  const f=fixture(); assert.equal((await f.run('preflight')).ready,true);
  assert.equal((await f.run('status')).state,'STATUS'); assert.deepEqual(f.calls,['preflight','status']);
});
test('same round: durable claim, one submission, seal, T5 then app restore and receipt',async()=>{
  const f=fixture();
  const r=await f.run('run');
  assert.equal(r.state,'SOURCE_COMPLETE'); assert.equal(r.receiptPersisted,true); assert.equal(r.loadAuthorized,false);
  assert.equal(r.epoch,7);
  assert.deepEqual(f.calls,['preflight','claim','submit','confirm','capture','restore','record']);
});
test('failed preflight and duplicate claim never submit',async()=>{
  const a=fixture({preflight:()=>({state:'STOP',reason:'executor_lacks_verified_native_seal_evidence'})});
  assert.equal((await a.run('run')).state,'STOP');assert.deepEqual(a.calls,[]);
  const b=fixture({claim(){throw Error('already claimed');}});
  assert.equal((await b.run('run')).state,'STOP');assert.deepEqual(b.calls,['preflight']);
});
test('failed capture does not prevent exact T5 and app restoration',async()=>{
  const f=fixture({capture(){throw Error('seal rejected');}});
  const r=await f.run('run');assert.equal(r.state,'RESTORED_WITHOUT_SNAPSHOT');assert.equal(r.sourceSealed,false);
  assert.ok(f.calls.includes('restore'));
});
test('socket disconnect, then no durable transition: outcome unknown and no replay',async()=>{
  let posts=0;
  const f=fixture({observe:()=>({phase:'BWH_ACTIVE',epoch:5}),submit(){posts++;throw Error('lost status');}});
  const r=await f.run('run');
  assert.equal(r.state,'OUTCOME_UNKNOWN');assert.equal(r.retry,false);assert.equal(posts,1);
  assert.ok(!f.calls.includes('restore'));
});
test('T5 proved but restart hold failed: do not restart',async()=>{
  const f=fixture({confirmT1(){throw Error('hold write failed');}});
  assert.equal((await f.run('run')).state,'T5_VERIFIED_RESTART_HELD');
  assert.ok(!f.calls.includes('restore'));
});

test('disconnect after durable T1: resume captures and restores without claiming or submitting T1',async()=>{
  const f=fixture({claim(){assert.fail('resume claimed');},submit(){assert.fail('resume submitted');}});
  const r=await f.run('resume');
  assert.equal(r.state,'SOURCE_COMPLETE');
  assert.deepEqual(f.calls,['resume-preflight','confirm','resume-capture','restore','record']);
});
test('disconnect after durable T5: resume validates previous seal and restores without replay',async()=>{
  let after;
  const f=fixture({observe(){return after;},claim(){assert.fail('resume claimed');},submit(){assert.fail('resume submitted');}});
  after=f.after;
  const r=await f.run('resume');
  assert.equal(r.state,'SOURCE_COMPLETE');
  assert.deepEqual(f.calls,['resume-preflight','confirm-recovered','existing-seal','restore','record']);
});
test('unknown outcome stays read-only and persisted completion is returned unchanged',async()=>{
  const a=fixture({resumePreflight:()=>({state:'OUTCOME_UNKNOWN',retry:false}),submit(){assert.fail('must not submit');}});
  assert.deepEqual(await a.run('resume'),{state:'OUTCOME_UNKNOWN',retry:false});
  assert.deepEqual(a.calls,[]);
  const completed={state:'SOURCE_COMPLETE',receiptPersisted:true,resumed:true};
  const b=fixture({resumePreflight:()=>completed,submit(){assert.fail('must not submit');}});
  assert.deepEqual(await b.run('resume'),completed);
  assert.deepEqual(b.calls,[]);
});
test('incomplete prior temporary snapshot is not called complete',async()=>{
  const f=fixture({resumeCapture:()=>({status:'partial_preserved'}),readExistingSeal:()=>({status:'not_captured'})});
  const r=await f.run('resume');
  assert.equal(r.state,'RESTORED_WITHOUT_SNAPSHOT');assert.equal(r.sourceSealed,false);
});
test('arming hold can be confirmed from a durable exact T5, but not a foreign or unlinked one',()=>{
  const id='s2s-d1-freeze-20261129-example', epoch=5;
  const r={snapshotId:id,fromEpoch:epoch};
  const s={kind:'l1-restart-control-v1',mode:'arming',dbIdentity:'1:2',round:r};
  const w={snapshotId:id,fromEpoch:epoch,epoch:epoch+2,authority:'BWH',phase:'BWH_ACTIVE',transitionId:'T5',
    exactT1Link:true,chainValid:true,identityPinned:true,freezeDigest:'a'.repeat(64)};
  const x={state:s,dbIdentity:'1:2',round:r,witness:w,attempted:true,action:'confirm-recovered-t1'};
  assert.equal(transitionL1RestartState(x).mode,'armed');
  assert.throws(()=>transitionL1RestartState({...x,witness:{...w,exactT1Link:false}}),/exact_recovery_chain_required/);
  assert.throws(()=>transitionL1RestartState({...x,witness:{...w,snapshotId:id+'x'}}),/exact_recovery_chain_required/);
});

test('a new watchdog can take over exact T1 after its capture deadline without replaying T1',()=>{
  const {first}=fixture();
  const r={snapshotId:first.snapshotId,fromEpoch:first.fromEpoch,restoreBy:100};
  const x={round:r,witness:first,attemptedT1:true,attemptedT5:false,now:101};
  assert.equal(classifyRecoveryBoot(x),'takeover');
  assert.equal(classifyRecoveryBoot({...x,witness:{...first,snapshotId:'other'}}),'unknown_t1');
  assert.equal(classifyRecoveryBoot({...x,attemptedT5:true}),'unknown_t5');
});
test('watchdog finds same-round durable T5 after disconnect without another write',()=>{
  const {after}=fixture();
  const r={snapshotId:after.snapshotId,fromEpoch:after.fromEpoch,restoreBy:100};
  const x={round:r,witness:after,attemptedT1:true,attemptedT5:true,now:101};
  assert.equal(classifyRecoveryBoot(x),'restored');
  assert.equal(classifyRecoveryBoot({...x,witness:{...after,exactT1Link:false}}),'unknown_t5');
});
test('expired exact T5 resume calls only late evidence, never freeze, capture, thaw or restart',async()=>{
  let audit=0;
  const bad=()=>assert.fail('expired resume must not perform a stage mutation');
  const f=fixture({resumePreflight:()=>({ready:true,round:{restoreBy:1,verifyBy:2},lateEvidenceOnly:true}),
    completeLateEvidence(){audit++;return {state:'SOURCE_COMPLETE',lateEvidenceOnly:true};},
    claim:bad,submit:bad,confirmT1:bad,confirmRecoveredT1:bad,restoreApplication:bad,capture:bad,resumeCapture:bad});
  const out=await f.run('resume');
  assert.equal(out.lateEvidenceOnly,true);assert.equal(audit,1);
});
