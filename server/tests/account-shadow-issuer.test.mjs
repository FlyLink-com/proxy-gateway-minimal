import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync, verify } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { issueAccountShadowReceipts } from "../services/platform/account-shadow-issuer.mjs";
import { createAccountShadowSampler } from "../services/platform/account-shadow-sampler.mjs";
import { accountShadowPageProof,accountShadowReceiptBytes } from "../services/platform/account-directory-shadow-protected.mjs";

const ts="2026-11-29T08:00:00.000Z";
function fixture(t) {
 const dir=mkdtempSync(join(tmpdir(),"flylink-shadow-"));
 const databasePath=join(dir,"fixture.sqlite");
 const db=new DatabaseSync(databasePath);
 t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
 db.exec("PRAGMA journal_mode=WAL; CREATE TABLE platform_writer_authority(authority, phase); INSERT INTO platform_writer_authority VALUES('BWH','BWH_ACTIVE'); CREATE TABLE platform_accounts(id PRIMARY KEY,status,created_at)");
 const rows=Array.from({length:21},(_,i)=>({id:"test-"+String(21-i).padStart(2,"0"),status:i===20?"disabled":"active",createdAt:ts}));
 const stmt=db.prepare("INSERT INTO platform_accounts VALUES(?,?,?)");
 rows.forEach(r=>stmt.run(r.id,r.status,r.createdAt));
 const {publicKey,privateKey}=generateKeyPairSync("ed25519");
 const ray="a6201b3a39554311-LAX";
 const opt={databasePath,source:"fixture-sqlite",target:"fixture-d1",workerVersion:"fixture",privateKey,
    now:()=>Date.parse(ts),readTarget:async()=>({ray,page:{items:rows,nextCursor:null}})};
 return {db,rows,publicKey,opt,ray};
}
test("signs exact default and filtered first pages only after a complete stable readback",async t=>{
 const {rows,publicKey,opt}=fixture(t);
 const r=await issueAccountShadowReceipts(opt);
 assert.equal(r.count,21);
 assert.equal(Object.keys(r.receipts).length,8);
 const id=rows[19].id;
 const cursor=Buffer.from(JSON.stringify({createdAt:ts,id})).toString("base64url");
 const proof=accountShadowPageProof({}, {items:rows.slice(0,20),nextCursor:cursor});
 const receipt=r.receipts[proof.queryHash];
 assert.equal(receipt.pageHash,proof.pageHash);
 assert(verify(null,accountShadowReceiptBytes(receipt),publicKey,Buffer.from(receipt.signature,"base64url")));
});
test("mismatch, source commit during comparison, or incomplete target does not sign",async t=>{
 const {db,rows,opt,ray}=fixture(t);
 await assert.rejects(issueAccountShadowReceipts({...opt,readTarget:async()=>({ray,page:{items:rows.slice(1),nextCursor:null}})}),/incomplete_target/);
 await assert.rejects(issueAccountShadowReceipts({...opt,readTarget:async()=>({ray,page:{items:[...rows].reverse(),nextCursor:null}})}),/projection_drift/);
 await assert.rejects(issueAccountShadowReceipts({...opt,readTarget:async()=>{
  db.exec("UPDATE platform_accounts SET status='suspended' WHERE id='test-01'");
  return {ray,page:{items:rows,nextCursor:null}};
 }}),/unstable_source/);
});
test("sampling is scoped and bounded, and closes automatically at deadline",()=>{
 let time=100000;
 const seen=[];
 const fn=createAccountShadowSampler({now:()=>time,endsAtMs:time+30_000,selected:()=>true,submit:(q)=>seen.push(q)});
 fn({cursor:"x"},{});
 fn({accountId:"test-01"},{});
 fn({limit:1},{});
 fn({},{});
 fn({},{});
 time+=10_000; fn({status:"active"},{});
 time+=20_000; fn({},{});
 assert.deepEqual(seen,[{},{status:"active"}]);
});
