import test from 'node:test';
import assert from 'node:assert/strict';
import {runBwhRoundCommand} from './bwh-source-round.mjs';

function fixture(overrides={}){
  const round={snapshotId:'s2s-d1-freeze-20261129-example',fromEpoch:5,restoreBy:1400,verifyBy:2000};
  const calls=[]; let i=0, time=1000;
  const basic={chainValid:true,identityPinned:true,authority:'BWH',snapshotId:round.snapshotId,fromEpoch:5,freezeDigest:'e'.repeat(64)};
  const first={...basic,phase:'FROZEN',transitionId:'T1',epoch:6};
  const after={...basic,phase:'BWH_ACTIVE',transitionId:'T5',epoch:7,exactT1Link:true};
  const host={preflight(){calls.push('preflight');return {ready:true,round};},status(){calls.push('status');return {state:'STATUS'};},
    claim(){calls.push('claim');},submit(){calls.push('submit');return {submitted:true};},
    observe(){return i++===0?first:after;},confirmT1(){calls.push('confirm');},
    capture(){calls.push('capture');return {status:'source_sealed',seal:{snapshotSha:'f'.repeat(64)}};},
    restoreApplication(){calls.push('restore');return {restored:true};},record(){calls.push('record');},...overrides};
  const run=(mode)=>runBwhRoundCommand([mode],host,{clock:()=>time,interval:100,sleep:async ms=>{time+=ms;}});
  return {run,calls};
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
