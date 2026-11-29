import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {createAdminUserMonitorService} from "../services/platform/admin-user-monitor.mjs";
import {ACCOUNT_LIST_BWH_PROJECTION_SQL,signAccountSnapshot,makeAccountListCandidate} from "../services/platform/account-directory-serving-candidate.mjs";

const capturedAt="2026-11-29T08:40:00.000Z", expiresAt="2026-11-29T08:41:00.000Z";
const source="bwh-fixture",target="d1-fixture";
const {privateKey,publicKey}=generateKeyPairSync("ed25519");
const clock=()=>Date.parse(capturedAt)+1000;

function fixture(t){
 const b=new DatabaseSync(":memory:"), d=new DatabaseSync(":memory:");
 t.after(()=>{b.close();d.close();});
 b.exec("CREATE TABLE platform_accounts(id TEXT PRIMARY KEY,status TEXT,created_at TEXT,metadata_json TEXT);");
 d.exec("CREATE TABLE narrow_snapshot(singleton INTEGER PRIMARY KEY,payload TEXT NOT NULL);");
 const insert=b.prepare("INSERT INTO platform_accounts VALUES(?,?,?,?)");
 insert.run("c","active",capturedAt,'{"registrationSource":"self_service_portal","doNotMove":"sensitive-fixture"}');
 insert.run("b","active",capturedAt,"{malformed");
 insert.run("a","disabled",capturedAt,'{"registrationSource":"something_else"}');
 const rows=b.prepare(ACCOUNT_LIST_BWH_PROJECTION_SQL).all();
 const snapshot=signAccountSnapshot({source,target,capturedAt,expiresAt,rows,privateKey});
 d.prepare("INSERT INTO narrow_snapshot VALUES(1,?)").run(JSON.stringify(snapshot));
 const fallbackQueries=[];
 const svc=createAdminUserMonitorService({controlStore:{listUserMonitorAccountDirectory({accountId,status,afterCreatedAt,afterId,limit}){
  return rows.filter(r=>(!accountId||r.id===accountId)&&(!status||r.status===status)&&
    (!afterCreatedAt||r.createdAt<afterCreatedAt||(r.createdAt===afterCreatedAt&&r.id<afterId))).slice(0,limit);
 }}});
 const opt={enabled:true,source,target,publicKey,now:clock,
  readTarget:async()=>JSON.parse(d.prepare("SELECT payload FROM narrow_snapshot").get().payload),
  readBwh:q=>{fallbackQueries.push(q);return svc.readAccounts(q);},
 };
 return {d,rows,snapshot,svc,opt,fallbackQueries};
}

test("BWH projection and a signed isolated target preserve source enum, page boundaries and order without copying raw metadata",async t=>{
 const f=fixture(t), r=makeAccountListCandidate(f.opt);
 assert.deepEqual(f.rows.map(x=>x.registrationSource),["self_service_portal","other","other"]);
 assert.doesNotMatch(f.d.prepare("SELECT payload FROM narrow_snapshot").get().payload,/metadata_json|doNotMove|sensitive-fixture/);
 const strip=({generatedAt,...page})=>page;
 for(const q of [{limit:"1"},{limit:"2",status:"active"},{status:"disabled"},{}]){
  const p=await r(q);
  assert.deepEqual(strip(p),strip(f.svc.readAccounts(q)));
  if(p.nextCursor){
   const next={...q,cursor:p.nextCursor};
   assert.deepEqual(strip(await r(next)),strip(f.svc.readAccounts(next)));
  }
 }
 assert.equal(f.fallbackQueries.length,0);
 assert.deepEqual(strip(await r({accountId:"c"})),strip(f.svc.readAccounts({accountId:"c"})));
 assert.equal(f.fallbackQueries.length,1);
});

test("unavailable, expired, tampered, wrong-target or missing registrationSource all return existing BWH results",async t=>{
 const f=fixture(t);
 for(const override of [
  {readTarget:async()=>{throw Error("offline");}},
  {readTarget:async()=>null},
  {now:()=>Date.parse(expiresAt)},
  {readTarget:async()=>({...f.snapshot,target:"other-target"})},
  {readTarget:async()=>({...f.snapshot,rows:[{...f.rows[0],registrationSource:"other"},...f.rows.slice(1)]})},
  {readTarget:async()=>({...f.snapshot,rows:[{id:"c",status:"active",createdAt:capturedAt}]})},
  {enabled:false,readTarget:async()=>assert.fail("disabled must not call the target")},
 ]){
  assert.equal((await makeAccountListCandidate({...f.opt,...override})({})).items[0].registrationSource,"self_service_portal");
 }
 assert.equal(f.fallbackQueries.length,7);
});

test("timeout aborts, routes both requests to BWH and prevents queued target reads",async t=>{
 const f=fixture(t);
 let calls=0, aborted=false, release;
 const read=makeAccountListCandidate({...f.opt,timeoutMs:5,readTarget:({signal})=>{
  calls++;
  signal.addEventListener("abort",()=>{aborted=true});
  return new Promise(r=>{release=r;});
 }});
 assert.equal((await read({limit:"1"})).items[0].registrationSource,"self_service_portal");
 assert.equal((await read({limit:"1"})).items[0].registrationSource,"self_service_portal");
 release(f.snapshot);
 assert.deepEqual([calls,aborted,f.fallbackQueries.length],[1,true,2]);
});

test("refuses repeated identifiers, unsafe fields and partial export above the bound",t=>{
 const f=fixture(t);
 const s=rows=>signAccountSnapshot({source,target,capturedAt,expiresAt,rows,privateKey});
 assert.throws(()=>s([...f.rows,f.rows[0]]),/account_snapshot_invalid/);
 assert.throws(()=>s([{...f.rows[0],metadata_json:"not allowed"}]),/account_snapshot_invalid/);
 assert.throws(()=>s(Array(101).fill(f.rows[0])),/account_snapshot_scope/);
});
