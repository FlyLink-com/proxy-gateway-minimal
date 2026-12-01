import test from 'node:test';
import assert from 'node:assert/strict';
import {createBwhHealthProbe} from './l1-bwh-recovery-health.mjs';
const before={active:true,pid:10,invocation:'a'.repeat(32)},after={active:true,pid:11,invocation:'b'.repeat(32)};
function mk({readInstance=()=>after,log='Proxy Gateway Console',portText='pid=11,',healthy=200,release=true}={}){
 let now=0;
 return createBwhHealthProbe({releaseRoot:'/fixture',startSha:'e'.repeat(64),before,readInstance,
   checkRelease:()=>release,run:(cmd,args)=>{if(cmd.endsWith('/ss'))return portText;
     assert.ok(args.includes('_SYSTEMD_INVOCATION_ID='+after.invocation));assert.ok(args.includes('_PID=11'));return log;},
   fetchFn:async()=>({status:healthy}),clock:()=>now,wait:async ms=>{now+=ms;}});
}
test('requires new invocation, both owned ports, healthy HTTP and actual coordinator startup marker',async()=>{
 const p=await mk()({deadline:1000});
 assert.equal(p.schedulerEvidence,'configured_start_completed');
});
test('health 200 alone, unrelated owner and stale service instance cannot pass',async()=>{
 for(const opts of [{log:''},{portText:'pid=95,'},{readInstance:()=>before},{release:false},{healthy:503}])
  await assert.rejects(mk(opts)({deadline:1000}),/not_witnessed/);
});
test('replacement between health and final check cannot pass',async()=>{
 let n=0;
 await assert.rejects(mk({readInstance:()=>n++%2===0?after:before})({deadline:1000}),/not_witnessed/);
});
