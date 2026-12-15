import test from "node:test";
import assert from "node:assert/strict";
import {bindBwhRecoveryLifetime} from "./l1-bwh-recovery-lifetime.mjs";
const before={pid:123,invocation:"a".repeat(32),startToken:"1234"};
const original={pid:123,invocation:before.invocation,active:"active",job:false};
const dead={pid:0,invocation:before.invocation,active:"failed",job:false};
const guard=(unit,token,db=true)=>bindBwhRecoveryLifetime({before,readUnit:()=>unit,readOriginalProcess:()=>token,verifyDatabase:()=>db});
test("current original and verified exit of same unit can be bound",()=>{
 assert.equal(guard(original,"1234")(),"original-running");
 assert.equal(guard(dead,null)(),"original-exited");
});
test("new PID or invocation, pending job, PID reuse and wrong SQLite all fail closed",()=>{
 for (const [u,t,d] of [[{...original,pid:456},"1234",true],[{...dead,invocation:"b".repeat(32)},null,true],
    [{...dead,job:true},null,true],[dead,"99",true],[dead,null,false]]){
  assert.throws(()=>guard(u,t,d)(),/recovery_/);
 }
});
test("metadata racing the process read fails closed",()=>{
 let reads=0;
 const bound=bindBwhRecoveryLifetime({before,readUnit:()=>reads++?dead:original,verifyDatabase:()=>true,readOriginalProcess:()=>null});
 assert.throws(bound,/recovery_unit_changing/);
});
