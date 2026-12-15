import test from "node:test";
import assert from "node:assert/strict";
import { runD1SourceCli } from "../../ops/d1-source-cli.mjs";
const snapshotId="s2s-d1-freeze-20261129-cliisolated";
const argv=["start","--snapshot-id",snapshotId,"--epoch","13"];
const ok={status:200,body:{ready:true,snapshotId,epoch:13}};
test("not ready or different epoch never submits",async()=>{
 for(const ready of [{status:200,body:{ready:false}},{...ok,body:{...ok.body,epoch:14}}]){
  let called=0;
  const result=await runD1SourceCli(argv, async method => {called++;assert.equal(method,"GET");return ready;});
  assert.deepEqual(result,{started:false,reason:"source_round_not_ready"});
  assert.equal(called,1);
 }
});
test("lost reply is unknown and must not be retried",async()=>{
 const calls=[];
 const result=await runD1SourceCli(argv, async (method,payload) => {
  calls.push([method,payload]);if(method==="POST")throw new Error("socket_lost");return ok;
 });
 assert.deepEqual(result,{status:"outcome_unknown",retry:false});
 assert.deepEqual(calls,[["GET",undefined],["POST",{snapshotId,epoch:13}]]);
});
test("acknowledgement is not proof of recovery",async()=>{
 assert.deepEqual(await runD1SourceCli(argv,async m=>m==="GET"?ok:{status:202,body:{submitted:true}}),
   {submitted:true,recoveryVerified:false,retry:false});
});
