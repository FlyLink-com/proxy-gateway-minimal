import assert from "node:assert/strict";
import test from "node:test";
import {generateKeyPairSync} from "node:crypto";
import {DatabaseSync} from "node:sqlite";
import {Miniflare} from "miniflare";
import {createAdminUserMonitorService} from "../../../server/services/platform/admin-user-monitor.mjs";
import {ACCOUNT_LIST_BWH_PROJECTION_SQL,signAccountSnapshot,makeAccountListCandidate} from "../../../server/services/platform/account-directory-serving-candidate.mjs";

const origin="https://account-list-isolated.invalid";
const path="/v1/internal/account-directory-snapshot";
const source="bwh-synthetic",target="d1-synthetic-account-list";
const worker=`
export default {async fetch(req,env){
  const u=new URL(req.url);
  if(req.method!=="GET"||u.pathname!=="/v1/internal/account-directory-snapshot"||u.search)
    return new Response(null,{status:404});
  const row=await env.CONTROL_DB.prepare("SELECT payload FROM narrow_snapshot WHERE singleton=1").first();
  if(!row)return new Response(null,{status:503});
  return new Response(row.payload,{headers:{"content-type":"application/json","cache-control":"no-store"}});
}};
`;

test("synthetic signed account projection through SQLite, workerd Worker, isolated D1 and BWH fallback",async t=>{
 const b=new DatabaseSync(":memory:");
 t.after(()=>b.close());
 const mf=new Miniflare({host:"127.0.0.1",modules:true,script:worker,d1Databases:{CONTROL_DB:target},d1Persist:false});
 let disposed=false;
 t.after(async()=>{ if(!disposed)await mf.dispose(); });
 const d=await mf.getD1Database("CONTROL_DB");
 await d.prepare("CREATE TABLE narrow_snapshot (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), payload TEXT NOT NULL)").run();
 b.exec("CREATE TABLE platform_accounts(id TEXT PRIMARY KEY,status TEXT,created_at TEXT,metadata_json TEXT);");
 const put=b.prepare("INSERT INTO platform_accounts VALUES(?,?,?,?)");
 const start=Date.parse("2026-11-29T10:00:00.000Z");
 const stamp=n=>new Date(start+n).toISOString();
 for(let i=0;i<78;i++)
  put.run("synthetic-"+String(i).padStart(3,"0"),["active","suspended","disabled"][i%3],stamp(Math.floor(i/4)*1000),
    i<50?'{"registrationSource":"self_service_portal","privateField":"never-export-this"}':i===77?"{broken":'{"registrationSource":"other"}');
 const rows=b.prepare(ACCOUNT_LIST_BWH_PROJECTION_SQL).all();
 assert.deepEqual([rows.length,rows.filter(r=>r.registrationSource==="self_service_portal").length],[78,50]);
 const bwh=createAdminUserMonitorService({controlStore:{listUserMonitorAccountDirectory({accountId,status,afterCreatedAt,afterId,limit}) {
  return b.prepare("SELECT id,status,created_at AS createdAt,metadata_json FROM platform_accounts ORDER BY created_at DESC,id DESC").all().map(({metadata_json,...r})=>{let registrationSource="other"; try{if(JSON.parse(metadata_json)?.registrationSource==="self_service_portal")registrationSource="self_service_portal";}catch{} return {...r,registrationSource};}).filter(r=>(!accountId||r.id===accountId)&&(!status||r.status===status)&&
   (!afterCreatedAt||r.createdAt<afterCreatedAt||(r.createdAt===afterCreatedAt&&r.id<afterId))).slice(0,limit);
 }}});
 const {publicKey,privateKey}=generateKeyPairSync("ed25519");
 const snapshot=(captured=30_000,tgt=target)=>signAccountSnapshot({source,target:tgt,capturedAt:stamp(captured),expiresAt:stamp(captured+60_000),rows,privateKey});
 const write=s=>d.prepare("INSERT INTO narrow_snapshot VALUES(1,?) ON CONFLICT(singleton) DO UPDATE SET payload=excluded.payload").bind(typeof s==="string"?s:JSON.stringify(s)).run();
 const expected=snapshot();
 await write(expected);
 const req=(suffix=path,method="GET",signal)=>mf.dispatchFetch(origin+suffix,{method,signal});
 const raw=await req();
 assert.equal(raw.status,200);
 assert.equal(raw.headers.get("cache-control"),"no-store");
 const payload=await raw.text();
 assert.equal(payload,JSON.stringify(expected));
 assert.equal((await d.prepare("SELECT payload FROM narrow_snapshot WHERE singleton=1").first()).payload,payload);
 assert.doesNotMatch(payload,/metadata_json|privateField|never-export-this/);
 for(const [method,suffix] of [["POST",path],["PUT",path],["HEAD",path],["GET",path+"?cursor=x"],["GET","/v1/accounts"]]){
  const r=await req(suffix,method);
  assert.equal(r.status,404);
  await r.body?.cancel();
 }
 let now=start+31_000, fallback=0, reads=0;
 const read=makeAccountListCandidate({enabled:true,source,target,publicKey,timeoutMs:500,now:()=>now,
  async readTarget({signal}){ reads++; const r=await req(path,"GET",signal); if(!r.ok)throw Error("target_unavailable"); return r.json(); },
  readBwh:q=>{fallback++;return bwh.readAccounts(q);}
 });
 const strip=({generatedAt,...result})=>result;
 for(const q of [{limit:"20"},{limit:"7",status:"active"},{limit:"9",status:"suspended"},{limit:"11",status:"disabled"}]){
  let cursor,seen=[];
  do{
   const args=cursor?{...q,cursor}:q;
   const r=await read(args);
   assert.deepEqual(strip(r),strip(bwh.readAccounts(args)));
   seen.push(...r.items.map(x=>x.id));
   cursor=r.nextCursor;
   assert.ok(seen.length<=78);
  }while(cursor);
  assert.equal(seen.length,q.status?26:78);
  assert.equal(new Set(seen).size,seen.length);
 }
 assert.equal(reads,14);
 assert.equal(fallback,0);
 for(const [bad,time] of [
  [snapshot(29_000),31_000],
  [snapshot(30_000,"other-synthetic-d1"),31_000],
  [{...expected,rows:expected.rows.map((r,i)=>i? r:{...r,registrationSource:"self_service_portal"})},31_000],
  ["not-json",31_000],
  [expected,90_000],
 ]){
  now=start+time;
  await write(bad);
  const before=fallback;
  assert.deepEqual(strip(await read({limit:"20"})),strip(bwh.readAccounts({limit:"20"})));
  assert.equal(fallback,before+1);
  const persisted=await d.prepare("SELECT payload FROM narrow_snapshot WHERE singleton=1").first();
  assert.equal(persisted.payload,typeof bad==="string"?bad:JSON.stringify(bad));
 }
 now=start+90_000;
 await write(snapshot(89_000));
 assert.deepEqual(strip(await read({limit:"20"})),strip(bwh.readAccounts({limit:"20"})));
 assert.equal(fallback,5);
 await d.prepare("DELETE FROM narrow_snapshot WHERE singleton=1").run();
 const missing=await req();
 assert.equal(missing.status,503);
 assert.deepEqual(strip(await read({})),strip(bwh.readAccounts({})));
 assert.equal(fallback,6);
 await mf.dispose();
 disposed=true;
 assert.deepEqual(strip(await read({})),strip(bwh.readAccounts({})));
 assert.equal(fallback,7);
});

