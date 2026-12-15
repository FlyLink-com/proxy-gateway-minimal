import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createD1FreezeHostHandoff } from "../services/platform/d1-freeze-host-handoff.mjs";

const snapshotId="s2s-d1-freeze-20261129-fixture";
const principal={operatorRef:"fixture-operator",sessionRef:"fixture-session",expiresAt:new Date(9000).toISOString()};
const authority={authority:"BWH",phase:"BWH_ACTIVE",epoch:13};
const ticket={snapshotId,epoch:13,restoreBy:5000,verifyBy:6000,...principal};
const digest="a".repeat(64);
const ready={snapshotId,epoch:13,restoreBy:5000,verifyBy:6000,alive:true,releasePinned:true,databasePinned:true,
 writeRecoveryArmed:true,safeUntil:"until_outcome_known"};
const frozen={chainValid:true,identityPinned:true,transitionId:"T1",phase:"FROZEN",snapshotId,epoch:14,freezeDigest:digest};
const bytes=Buffer.from(JSON.stringify({schemaVersion:"d1-freeze-execution/v1",transitionId:"T1",snapshotId,
 authority:{authority:"BWH",phase:"FROZEN",epoch:14},coordinatorReceipt:{snapshotId,fromEpoch:13,toEpoch:14},
 freezeReceipt:{receiptDigest:digest}}));
const input={snapshotId,principal,authority};
function fixture(t,overrides={}){
 const runDir=mkdtempSync(join(tmpdir(),"d1-ops-handoff-"));
 t.after(()=>rmSync(runDir,{recursive:true,force:true}));
 const driver=createD1FreezeHostHandoff({runDir,ticket,clock:()=>3000,inspectRecovery:()=>ready,
  inspectFrozen:()=>frozen,...overrides});
 return {driver,runDir};
}
test("only the exact administrator and writable watcher can claim",async t=>{
 for(const p of [{...principal,sessionRef:"other"},principal]){
  const {driver,runDir}=fixture(t,{inspectRecovery:()=>p===principal?{...ready,writeRecoveryArmed:false}:ready});
  assert.equal(await driver.claim({...input,principal:p}),null);
  assert.equal(existsSync(join(runDir,snapshotId+".t1.attempt")),false);
 }
});
test("concurrent callers can durably record one intent only",async t=>{
 const {driver,runDir}=fixture(t);
 const values=await Promise.allSettled([driver.claim(input),driver.claim(input)]);
 assert.equal(values.filter(v=>v.status==="fulfilled"&&v.value?.attemptRecorded).length,1);
 const raw=readFileSync(join(runDir,snapshotId+".t1.attempt"),"utf8");
 assert.equal(JSON.parse(raw).fromEpoch,13);
 assert.ok(!raw.includes("fixture-session")); assert.equal(await driver.peek(input),null);
});
test("wrong epoch or mismatching fingerprint cannot release capture",async t=>{
 const {driver,runDir}=fixture(t,{inspectFrozen:()=>({...frozen,freezeDigest:"b".repeat(64)})});
 await driver.claim(input);
 await assert.rejects(driver.archive({...input,bytes}),/handoff_unavailable/);
 assert.equal(existsSync(join(runDir,snapshotId+".t1.raw.json")),false);
});
test("receipt retained byte for byte, cannot be overwritten",async t=>{
 const {driver,runDir}=fixture(t);
 await assert.rejects(driver.archive({...input,bytes}),/handoff_unavailable/);
 await driver.claim(input);
 assert.deepEqual(await driver.archive({...input,bytes}),{archived:true});
 await assert.rejects(driver.archive({...input,bytes}),{code:"EEXIST"});
 assert.deepEqual(readFileSync(join(runDir,snapshotId+".t1.raw.json")),bytes);
});
