import assert from "node:assert/strict";
import {createHmac,randomBytes,randomUUID} from "node:crypto";
import {Miniflare} from "miniflare";
const binding=randomBytes(32).toString("hex");
const sandbox=new Miniflare({host:"127.0.0.1",modules:true,scriptPath:"build/plan50-permit-worker.mjs",
  compatibilityDate:"2025-04-01",compatibilityFlags:["nodejs_compat"],
  bindings:{PLAN50_ISOLATION_MODE:"synthetic_only",PLAN50_PERMIT_HMAC_HEX:binding},
  d1Databases:{CONTROL_DB:"plan50-permit-smoke"},d1Persist:false});
try{
  const db=await sandbox.getD1Database("CONTROL_DB");
  await db.prepare("CREATE TABLE checkout_plan50_permits(request_id TEXT, envelope_digest TEXT, consumed_at TEXT, expires_at TEXT, epoch INTEGER)").run();
  const path="/isolated/plan50/check-lease",url="http://localhost"+path;
  const body=JSON.stringify({id:randomUUID(),requestId:randomUUID(),mac:"0".repeat(64)});
  const init={method:"POST",body,headers:{"content-type":"application/json"}};
  assert.equal((await sandbox.dispatchFetch(url,init)).status,401);
  const mac=createHmac("sha256",Buffer.from(binding,"hex"))
    .update("plan50:isolated:permit-request:v1:POST:"+path+"\0"+body).digest("hex");
  init.headers["x-plan50-signature"]=mac;
  const result=await sandbox.dispatchFetch(url,init);
  assert.equal(result.status,200);
  assert.deepEqual(await result.json(),{ok:false});
  console.log("workerd Worker entry: unsigned and unknown permits denied");
}finally{await sandbox.dispose();}
