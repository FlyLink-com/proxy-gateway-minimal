import test from "node:test";
import assert from "node:assert/strict";
import {generateKeyPairSync} from "node:crypto";
import {DatabaseSync} from "node:sqlite";
import {Miniflare} from "miniflare";
import {createProjectionIngress,PROJECTION_PATH,PROJECTION_MARKER_SQL} from "../src/account-directory-projection-ingress.mjs";
import {ACCOUNT_PROJECTION_SCHEMA_SQL,ACCOUNT_PROJECTION_READ_SQL} from "../src/account-directory-projection-candidate.mjs";
import {createAccountProjectionTransport} from "../../../server/services/platform/account-directory-projection-transport.mjs";
import {verifyProjectionSameCutoff} from "../../../server/services/platform/account-directory-projection-audit.mjs";
import {signAccountSnapshot} from "../../../server/services/platform/account-directory-serving-candidate.mjs";

test("dedicated authenticated projection transport and isolated D1 same-cutoff verification",async t=>{
  const target="isolated-projection",source="isolated-bwh",origin="https://projection.invalid";
  const mf=new Miniflare({host:"127.0.0.1",modules:true,script:"export default {}",
     d1Databases:{ACCOUNT_PROJECTION_DB:target},d1Persist:false});
  const bwh=new DatabaseSync(":memory:");
  t.after(async()=>{bwh.close();await mf.dispose();});
  const db=await mf.getD1Database("ACCOUNT_PROJECTION_DB");
  await db.prepare(ACCOUNT_PROJECTION_SCHEMA_SQL).run();
  await db.prepare("CREATE TABLE account_directory_projection_binding_v1 (singleton INTEGER PRIMARY KEY CHECK(singleton=1),target TEXT NOT NULL)").run();
  await db.prepare("INSERT INTO account_directory_projection_binding_v1 VALUES(1,?)").bind(target).run();
  assert.equal((await db.prepare(PROJECTION_MARKER_SQL).first()).target,target);
  bwh.exec("CREATE TABLE platform_accounts(id TEXT PRIMARY KEY,status TEXT,created_at TEXT,metadata_json TEXT)");
  const ins=bwh.prepare("INSERT INTO platform_accounts VALUES(?,?,?,?)");
  for(let i=0;i<78;i++)ins.run("fixture-"+String(i).padStart(2,"0"),"active","2026-11-29T00:00:00.000Z",
    JSON.stringify({registrationSource:i<50?"self_service_portal":"other",notExported:"synthetic-marker"}));
  const {privateKey,publicKey}=generateKeyPairSync("ed25519");
  const pub={id:"publisher-fixture",secret:"pub-fixture"},read={id:"reader-fixture",secret:"read-fixture"};
  const auth=creds=>r=>r.headers.get("CF-Access-Client-Id")===creds.id&&r.headers.get("CF-Access-Client-Secret")===creds.secret;
  const run=createProjectionIngress({origin,source,target,publicKey,db,authorizePublish:auth(pub),authorizeRead:auth(read)});
  let lose=false,nputs=0;
  const fetcher=async(u,init)=>{
    assert.equal(init.redirect,"error");
    const res=await run(new Request(u,init));
    if(init.method==="PUT"){nputs++;if(lose){lose=false;throw Error("test discards successful response");}}
    return res;
  };
  const transport=createAccountProjectionTransport({origin,source,target,publicKey,publishCredentials:pub,readCredentials:read,fetcher});
  const url=origin+PROJECTION_PATH;
  const headers=c=>({"CF-Access-Client-Id":c.id,"CF-Access-Client-Secret":c.secret,"content-type":"application/json"});
  assert.equal((await run(new Request(url))).status,403);
  assert.equal((await run(new Request(url,{headers:headers(pub)}))).status,403);
  assert.equal((await run(new Request(url,{method:"PUT",headers:headers(read),body:"{}"}))).status,403);
  assert.equal((await run(new Request(url,{method:"PUT",headers:headers(pub),body:"x".repeat(48001)}))).status,400);
  assert.equal(await db.prepare(ACCOUNT_PROJECTION_READ_SQL).first(),null);
  lose=true;
  const proof=await verifyProjectionSameCutoff({db:bwh,transport,source,target,privateKey});
  assert.deepEqual([proof.rows,proof.selfService,nputs],[78,50,1]);
  assert.match(proof.digest,/^[a-f0-9]{64}$/);
  const row=await db.prepare(ACCOUNT_PROJECTION_READ_SQL).first();
  assert.doesNotMatch(row.payload,/notExported|synthetic-marker/);
  assert.equal((await run(new Request(url,{method:"PUT",headers:headers(pub),body:row.payload.replace("self_service_portal","other")}))).status,400);
  const now=Date.now();
  const signed=signAccountSnapshot({source,target,privateKey,rows:[],capturedAt:new Date(now).toISOString(),expiresAt:new Date(now+50000).toISOString()});
  await db.prepare("UPDATE account_directory_projection_binding_v1 SET target='wrong' WHERE singleton=1").run();
  assert.equal((await run(new Request(url,{method:"PUT",headers:headers(pub),body:JSON.stringify(signed)}))).status,503);
  assert.equal((await run(new Request(url,{headers:headers(read)}))).status,503);
  assert.equal((await db.prepare(ACCOUNT_PROJECTION_READ_SQL).first()).payload,row.payload);
});
