import assert from "node:assert/strict";
import test from "node:test";
import {generateKeyPairSync} from "node:crypto";
import {DatabaseSync} from "node:sqlite";
import {Miniflare} from "miniflare";
import {createAdminUserMonitorService} from "../../../server/services/platform/admin-user-monitor.mjs";
import {makeAccountListCandidate} from "../../../server/services/platform/account-directory-serving-candidate.mjs";
import {createAccountProjectionPublisher,sqliteAccountProjectionSource,runAccountProjectionPublisher} from "../../../server/services/platform/account-directory-publisher-candidate.mjs";
import {ACCOUNT_PROJECTION_SCHEMA_SQL,ACCOUNT_PROJECTION_READ_SQL,createAccountProjectionD1Writer} from "../src/account-directory-projection-candidate.mjs";

test("projection refresh reaches the isolated Worker and preserves continuation on refresh and expiry",async t=>{
  const bwh=new DatabaseSync(":memory:");
  t.after(()=>bwh.close());
  const source="bwh-fixture",target="d1-projection-fixture";
  let time=Date.parse("2026-11-29T10:00:00.000Z");
  const now=()=>time;
  const iso=(delta=0)=>new Date(time+delta).toISOString();
  bwh.exec("CREATE TABLE platform_accounts(id TEXT PRIMARY KEY,status TEXT,created_at TEXT,metadata_json TEXT)");
  const ins=bwh.prepare("INSERT INTO platform_accounts VALUES(?,?,?,?)");
  ins.run("row-c","active",iso(),'{"registrationSource":"self_service_portal","notExported":"fixture-value"}');
  ins.run("row-b","active",iso(-1000),"{}");
  ins.run("row-a","disabled",iso(-2000),"{}");
  const mf=new Miniflare({host:"127.0.0.1",modules:true,d1Databases:{CONTROL_DB:target},d1Persist:false,
    script:'export default {async fetch(r,e){if(r.method!=="GET"||new URL(r.url).pathname!=="/snapshot")return new Response(null,{status:404});const x=await e.CONTROL_DB.prepare('+JSON.stringify(ACCOUNT_PROJECTION_READ_SQL)+').first();return x?new Response(x.payload,{headers:{"cache-control":"no-store"}}):new Response(null,{status:503});}}'});
  t.after(()=>mf.dispose());
  const db=await mf.getD1Database("CONTROL_DB");
  await db.prepare(ACCOUNT_PROJECTION_SCHEMA_SQL).run();
  const write=createAccountProjectionD1Writer({db,expectedTarget:target,verifiedBinding:()=>target,now});
  const {publicKey,privateKey}=generateKeyPairSync("ed25519");
  const readSource=sqliteAccountProjectionSource(bwh);
  let original,newest,writes=0;
  const publish=createAccountProjectionPublisher({enabled:true,source,target,privateKey,readSource,now,writeSnapshot:async snap=>{
    original??=snap;
    newest=snap;
    writes++;
    return write(snap);
  }});
  const svc=createAdminUserMonitorService({controlStore:{listUserMonitorAccountDirectory(q){
    return bwh.prepare("SELECT id,status,created_at AS createdAt,metadata_json FROM platform_accounts ORDER BY created_at DESC,id DESC").all().map(({metadata_json,...r})=>({...r,
      registrationSource:JSON.parse(metadata_json).registrationSource==="self_service_portal"?"self_service_portal":"other"}))
      .filter(r=>(!q.status||r.status===q.status)&&(!q.afterCreatedAt||r.createdAt<q.afterCreatedAt||(r.createdAt===q.afterCreatedAt&&r.id<q.afterId))).slice(0,q.limit);
  }}});
  let fallback=0;
  const read=makeAccountListCandidate({enabled:true,source,target,publicKey,now,timeoutMs:500,
    readTarget:async({signal})=>(await mf.dispatchFetch("http://projection.invalid/snapshot",{signal})).json(),
    readBwh:q=>{fallback++;return svc.readAccounts(q);}
  });
  assert.equal(await publish(),"published");
  assert.equal(await publish(),"unchanged");
  assert.doesNotMatch((await db.prepare(ACCOUNT_PROJECTION_READ_SQL).first()).payload,/notExported|fixture-value/);
  const first=await read({limit:"1"});
  assert.deepEqual(first.items.map(x=>[x.id,x.registrationSource]),[["row-c","self_service_portal"]]);
  assert.ok(first.nextCursor);
  time+=15_000;
  bwh.prepare("UPDATE platform_accounts SET metadata_json=? WHERE id=?").run('{"registrationSource":"self_service_portal"}',"row-b");
  ins.run("row-d","active",iso(),"{}");
  assert.equal(await publish(),"published");
  assert.equal(await write(original),"superseded");
  await assert.rejects(write({...newest,payload:"different"}),/account_projection_conflict/);
  await assert.rejects(createAccountProjectionD1Writer({db,expectedTarget:target,verifiedBinding:()=>"wrong",now})(newest),/account_projection_binding/);
  assert.equal((await db.prepare(ACCOUNT_PROJECTION_READ_SQL).first()).payload,newest.payload);
  const second=await read({limit:"1",cursor:first.nextCursor});
  assert.deepEqual(second.items.map(x=>[x.id,x.registrationSource]),[["row-b","self_service_portal"]]);
  assert.equal(fallback,0);
  time+=60_000;
  const third=await read({limit:"1",cursor:second.nextCursor});
  assert.deepEqual(third.items.map(x=>x.id),["row-a"]);
  assert.equal(third.nextCursor,null);
  assert.equal(fallback,1);
  // Drop the response after a real isolated D1 commit and verify single-submit readback.
  time+=1;
  const realWrite=db.prepare.bind(db);
  let sent=0;
  const uncertain={prepare(sql){const stmt=realWrite(sql);if(!sql.startsWith("INSERT"))return stmt;return {bind(...args){const bound=stmt.bind(...args);return {async run(){sent++;await bound.run();throw Error("fixture response lost");}};}};}};
  const retryProbe=createAccountProjectionPublisher({enabled:true,source,target,privateKey,readSource,now,
    writeSnapshot:createAccountProjectionD1Writer({db:uncertain,expectedTarget:target,verifiedBinding:()=>target,now})});
  assert.equal(await retryProbe(),"confirmed_after_unknown");
  assert.equal(sent,1);
  const ackRow=await db.prepare(ACCOUNT_PROJECTION_READ_SQL).first();
  assert.equal(ackRow.captured_ms,time);
  for(let i=0;i<97;i++)ins.run("overflow-"+i,"active",iso(),"{}");
  await assert.rejects(publish(),/account_snapshot_scope/);
  assert.equal(writes,3);
  assert.equal((await db.prepare(ACCOUNT_PROJECTION_READ_SQL).first()).payload,ackRow.payload);
});
test("publisher is disabled by default and does not overlap or start another cycle after stop",async()=>{
  assert.equal(await createAccountProjectionPublisher()(),"disabled");
  const {privateKey}=generateKeyPairSync("ed25519");
  let resolve;
  const publish=createAccountProjectionPublisher({enabled:true,source:"s",target:"t",privateKey,readSource:()=>[],writeSnapshot:()=>new Promise(r=>{resolve=r;})});
  const pending=publish();
  assert.equal(await publish(),"busy");
  resolve("published");
  assert.equal(await pending,"published");
  const ctrl=new AbortController();
  const outcomes=[];
  await runAccountProjectionPublisher({signal:ctrl.signal,publish:async()=>{throw Error("no data");},report:x=>{outcomes.push(x);ctrl.abort();}});
  assert.deepEqual(outcomes,["failed"]);
});
