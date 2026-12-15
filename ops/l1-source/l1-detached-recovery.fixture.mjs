import test from 'node:test';
import assert from 'node:assert/strict';
import {evaluateRecovery as decide,watchRecovery as watch} from './l1-detached-recovery.mjs';
const round={snapshotId:'s2s-d1-freeze-20261129-scoped9',fromEpoch:13,restoreBy:20};
const base={authority:'BWH',chainValid:true,identityPinned:true};
const active={...base,phase:'BWH_ACTIVE',epoch:13};
const frozen={...base,phase:'FROZEN',epoch:14,transitionId:'T1',fromEpoch:13,
  snapshotId:round.snapshotId,freezeDigest:'a'.repeat(64)};
const restored={...frozen,phase:'BWH_ACTIVE',epoch:15,transitionId:'T5',exactT1Link:true};
test('wait for seal before deadline, resume after it',()=>{
  assert.equal(decide({round,witness:frozen,now:19}).action,'wait');
  assert.equal(decide({round,witness:frozen,now:20}).action,'recover');
  assert.equal(decide({round,witness:frozen,now:19,sourceSealed:true}).action,'recover');
});
test('active is not a terminal refusal, even after the cutoff',()=>{
  assert.equal(decide({round,witness:active,now:30}).action,'wait');
  assert.equal(decide({round,witness:{...active,afterSubmissionTerminal:true,schedulerHealthy:true},now:30}).action,'no-freeze');
});
test('never thaws the wrong round or unpinned db',()=>{
  for(const witness of [{...frozen,snapshotId:'other'},{...frozen,identityPinned:false},{...frozen,epoch:16}])
    assert.equal(decide({round,witness,now:21}).action,'stop');
});
test('recovers once after a late T1 and independently checks durable T5',async()=>{
  const samples=[active,frozen,restored];
  let tries=0;
  const result=await watch({round,claimRecovery:()=>true,hasAttempt:()=>true,observe:()=>samples.shift(),
    sealed:()=>false,recover:run=>{tries++;assert.equal(run.freezeDigest,frozen.freezeDigest);},
    clock:()=>21,sleep:async()=>{}});
  assert.equal(tries,1);
  assert.equal(result.action,'restored');
});
test('unknown T5 is not retried and a different digest cannot confirm it',async()=>{
  for(const after of [frozen,{...restored,freezeDigest:'b'.repeat(64)}]) {
    const samples=[frozen,after];
    let tries=0;
    await assert.rejects(watch({round,claimRecovery:()=>true,hasAttempt:()=>true,observe:()=>samples.shift(),sealed:()=>false,
      recover:()=>{tries++; throw Error('response_lost');},clock:()=>21,sleep:async()=>{}}),/t5_outcome_unverified/);
    assert.equal(tries,1);
  }
});
test('missing attempt marker leaves the database untouched',async()=>{
  const abort=new AbortController();
  const result=await watch({round,claimRecovery:()=>true,hasAttempt:()=>false,observe:()=>assert.fail(),sealed:()=>false,
    recover:()=>assert.fail(),clock:()=>21,sleep:async()=>abort.abort(),signal:abort.signal});
  assert.equal(result.action,'stopped-unknown');
});
test('a broken seal reader does not block recovery at the cutoff',async()=>{
  const samples=[frozen,restored];
  const result=await watch({round,claimRecovery:()=>true,hasAttempt:()=>true,observe:()=>samples.shift(),
    sealed:()=>{throw Error('unreadable_marker');},recover:()=>{},clock:()=>20,sleep:async()=>{}});
  assert.equal(result.action,'restored');
});
test('fresh watchdog does not retry a T5 already claimed by a prior process',async()=>{
  await assert.rejects(watch({round,hasAttempt:()=>true,observe:()=>frozen,sealed:()=>false,
    claimRecovery:()=>false,recover:()=>assert.fail(),clock:()=>20,sleep:async()=>{}}),/t5_already_attempted/);
});
