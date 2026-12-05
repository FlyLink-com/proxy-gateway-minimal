// S1 regression (E4 v2 §8 R-14/R-15): the operator must set `retainLock:true`
// on `stop_unknown` reports so `createC1HostLock` keeps the host lock, and
// must NOT set it on explicit terminal reports so the lock is released.
// The operator stays synchronous; `createC1HostLock` is async, so operator
// calls are awaited and the lock directory is inspected after each call.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createC1Operator} from '../services/platform/c1/c1-cutover-operator.mjs';
import {createC1HostLock} from '../services/platform/c1/c1-async-signed-stage.mjs';
import {encode} from '../services/platform/c1/c1-target-offline.mjs';

const digest=x=>createHash('sha256').update(encode(x)).digest('hex');
const pinned={source:'bwh-synthetic',target:'d1-synthetic',scope:'agent-only',version:'worker-fixture'};
const expiresAt=Date.parse('2026-11-29T04:15:00.000Z');
const basis={...pinned,intent:'first',snapshot:'s2s-card9-offline',checkpoint:'s2s-checkpoint',initialEpoch:1,frozenEpoch:2,expiresAt};
const now=()=>Date.parse('2026-11-29T04:00:00.000Z');

// Minimal fake source: frozen at epoch 2, signs a deterministic prepare record.
const source={
  coordinator:{switchToD1(){}},
  state:()=>({phase:'FROZEN',epoch:2}),
  signCurrent:(kind,b)=>({record:{kind,intent:b.intent,sourceEpoch:b.frozenEpoch},signature:Buffer.alloc(64)}),
};

// Fake target. `read` returns the current target state; `apply` moves the
// target to FROZEN with a prepareProof equal to the digest of the applied
// record — the same readback the real `repo` fixture in the integration
// test produces.
function fakeTarget({throwOnRead=false,initial=null}={}){
  let state=initial??{phase:'BWH_ACTIVE',epoch:1,acceptedEpoch:0,prepareProof:null,activationProof:null};
  return {
    read(intent){
      if(throwOnRead)throw new Error('unavailable simulation');
      return {...state,target:pinned.target,version:pinned.version,intent,verified:true};
    },
    apply(signed){
      state={phase:'FROZEN',epoch:2,acceptedEpoch:0,prepareProof:digest(signed.record),activationProof:null};
      return {status:'confirmed'};
    },
  };
}

function setup(t,target){
  const directory=mkdtempSync(join(tmpdir(),'c1-s1-'));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const lockPath=join(directory,'cutover.lock');
  const op=createC1Operator({mode:'local-rehearsal',source,target,pinned,now,withOperatorLock:createC1HostLock(lockPath)});
  return {op,lockPath,held:()=>existsSync(lockPath)};
}

test('R-14: stop_unknown report carries retainLock:true and the host lock is retained',async t=>{
  const {op,held}=setup(t,fakeTarget({throwOnRead:true}));
  const report=await op.prepare(basis);
  assert.deepEqual(report,{status:'stop_unknown',retainLock:true,trafficOpened:false});
  assert.equal(held(),true);
});

test('R-14: a throw inside the operator action also retains the host lock',async t=>{
  const {op,held}=setup(t,fakeTarget());
  await assert.rejects(op.prepare({...basis,target:'different-synthetic-target'}),{code:'c1_operator_binding_mismatch'});
  assert.equal(held(),true);
});

test('R-15: explicit committed terminal report (prepared) carries no retainLock and releases the lock',async t=>{
  const {op,held}=setup(t,fakeTarget());
  const report=await op.prepare(basis);
  assert.deepEqual(report,{status:'prepared',trafficOpened:false});
  assert.equal('retainLock' in report,false);
  assert.equal(held(),false);
});

test('R-15: explicit determined terminal report (stop_target_mismatch) carries no retainLock and releases the lock',async t=>{
  const {op,held}=setup(t,fakeTarget({initial:{phase:'FROZEN',epoch:2,acceptedEpoch:0,prepareProof:'bad',activationProof:null}}));
  const report=await op.prepare(basis);
  assert.deepEqual(report,{status:'stop_target_mismatch',trafficOpened:false});
  assert.equal('retainLock' in report,false);
  assert.equal(held(),false);
});
