import test from "node:test";
import assert from "node:assert/strict";
import {runBwhSourceHost} from "./d1-source-host-binding.mjs";
test("unbound host cannot capture, thaw or request restart", async () => {
 let calls=0;
 await assert.rejects(runBwhSourceHost({requestRestart(){calls++},record(){calls++}}),/source_host_release_binding_missing/);
 assert.equal(calls,0);
});
test("expired and malformed rounds do not run any host callback", async () => {
 let calls=0;
 const f=()=>{calls++;throw Error("unexpected host callback");};
 const input={verifyInstance:f,ready:f,observeBefore:f,observeAfter:f,requestRestart:f,health:f,record:f};
 for(const round of [{restoreBy:1,verifyBy:2},{restoreBy:Date.now()+60000, verifyBy:Date.now()-1}]){
  await assert.rejects(runBwhSourceHost({...input,round}),/source_host_round_invalid/);
 }
 assert.equal(calls,0);
});
