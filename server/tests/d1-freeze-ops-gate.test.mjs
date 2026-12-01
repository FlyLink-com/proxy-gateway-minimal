import test from "node:test";
import assert from "node:assert/strict";
import { claimD1FreezeOpsRound, getD1FreezeOpsStatus } from "../services/platform/d1-freeze-ops-gate.mjs";

const snapshotId="s2s-d1-freeze-20261129-fixture";
const principal={sessionRef:"fixture-session",operatorRef:"fixture-admin",expiresAt:new Date(9000).toISOString()};
const authority={authority:"BWH",phase:"BWH_ACTIVE",epoch:13};
const ready={alive:true,releasePinned:true,databasePinned:true,writeRecoveryArmed:true,epoch:13,
  sessionRef:principal.sessionRef,operatorRef:principal.operatorRef,snapshotId,restoreBy:5000,verifyBy:6000,safeUntil:"until_outcome_known"};
const clock=()=>3000;
const args={principal,authority,clock};
const input={principal,readAuthority:()=>authority,snapshotId,clock};
function driver(overrides={}) {
  let consumed=false;
  return {peek:()=>consumed?null:ready,claim:()=>{if(consumed)return null;consumed=true;return {...ready,attemptRecorded:true};},
    archive:()=>({archived:true}),...overrides};
}
test("without a host driver no READY and no claim",async()=>{
  assert.deepEqual(await getD1FreezeOpsStatus(args),{ready:false});
  await assert.rejects(claimD1FreezeOpsRound(input),/freeze_recovery_not_ready/);
});
test("unsafe or stale readiness remains blocked",async()=>{
  for(const overrides of [{alive:false},{writeRecoveryArmed:false},{sessionRef:"another-session"},{operatorRef:"another-admin"},
    {epoch:12},{restoreBy:2999},{verifyBy:9100},{safeUntil:5500},{releasePinned:false},{databasePinned:false}]){
    const d=driver({peek:()=>({...ready,...overrides}),claim:()=>assert.fail("should not claim")});
    assert.deepEqual(await getD1FreezeOpsStatus({...args,driver:d}),{ready:false});
    await assert.rejects(claimD1FreezeOpsRound({...input,driver:d}),/freeze_recovery_not_ready/);
  }
});
test("browser may select only the server-owned snapshot",async()=>{
  const d=driver({claim:()=>assert.fail("should not claim another round")});
  await assert.rejects(claimD1FreezeOpsRound({...input,driver:d,snapshotId:"s2s-d1-freeze-20261129-different"}),/freeze_recovery_not_ready/);
});
test("the same host ticket cannot be consumed twice",async()=>{
  const d=driver();
  assert.deepEqual(await getD1FreezeOpsStatus({...args,driver:d}),{ready:true,snapshotId,epoch:13});
  await claimD1FreezeOpsRound({...input,driver:d});
  await assert.rejects(claimD1FreezeOpsRound({...input,driver:d}),/freeze_recovery_not_ready/);
});
test("no execution permit without an archived-attempt marker or after epoch drift",async()=>{
  await assert.rejects(claimD1FreezeOpsRound({...input,driver:driver({claim:()=>ready})}),/freeze_recovery_not_ready/);
  let n=0;
  await assert.rejects(claimD1FreezeOpsRound({...input,driver:driver(),
    readAuthority:()=>({...authority,epoch:++n===1?13:14})}),/freeze_recovery_not_ready/);
});
