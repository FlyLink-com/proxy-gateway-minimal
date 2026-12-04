import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync,sign } from "node:crypto";
import { loadAccountShadowTrial } from "../services/platform/account-shadow-runtime.mjs";
import { accountShadowPageProof,accountShadowReceiptBytes } from "../services/platform/account-directory-shadow-protected.mjs";
const now0=Date.parse("2026-11-29T08:00:00.000Z");
test("runtime is off by default and refuses bad activation windows or missing credentials",()=>{
 const no=()=>{assert.fail("must not read files for disabled trial");};
 assert.equal(loadAccountShadowTrial({}, {readConfig:no}),null);
 assert.equal(loadAccountShadowTrial({FLYLINK_ACCOUNT_SHADOW_TRIAL:"1",FLYLINK_ACCOUNT_SHADOW_END_UTC:new Date(now0+900001).toISOString()}, {now:()=>now0,readConfig:no}),null);
 assert.equal(loadAccountShadowTrial({FLYLINK_ACCOUNT_SHADOW_TRIAL:"1",FLYLINK_ACCOUNT_SHADOW_END_UTC:new Date(now0+1000).toISOString()}, {now:()=>now0,log:()=>{}}),null);
});
test("explicit short runtime uses signed receipts and stops sampling after deadline",async()=>{
 const {privateKey,publicKey}=generateKeyPairSync("ed25519");
 const page={items:[{id:"fixture",status:"active",createdAt:"2026-11-29T08:00:00.000Z"}],nextCursor:null};
 const r={source:"bwh-us",target:"7b8837ff-3770-46c6-817d-5f2a510134cd",checkpoint:"d".repeat(64),
   sourceAsOfMs:now0,expiresAtMs:now0+60_000,...accountShadowPageProof({},page)};
 r.signature=sign(null,accountShadowReceiptBytes(r),privateKey).toString("base64url");
 let time=now0;
 let calls=0;
 const logs=[];
 const sampler=loadAccountShadowTrial({
   FLYLINK_ACCOUNT_SHADOW_TRIAL:"1",FLYLINK_ACCOUNT_SHADOW_END_UTC:new Date(now0+15_000).toISOString(),
   CREDENTIALS_DIRECTORY:"test",
 },{
   now:()=>time,selected:()=>true,log:v=>logs.push(v),
   readConfig:p=>p.endsWith(".pem")?publicKey.export({type:"spki",format:"pem"}):JSON.stringify({clientId:"123abc.access",clientSecret:"fixture-only-secret"}),
   receiptReader:async key=>key===r.queryHash?r:null,
   fetchImpl:async (url,init)=>{
     calls++;
     assert.equal(url.pathname,"/v1/accounts");
     assert.equal(init.method,"GET");
     return Response.json(page);
   },
 });
 await sampler({},page);
 time+=15_000;
 await sampler({},page);
 assert.equal(calls,1);
 assert.deepEqual(logs,[{event:"account_shadow_trial",outcome:"match"}]);
});
