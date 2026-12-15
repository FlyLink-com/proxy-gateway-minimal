// Runs in the independent host process. The application can submit evidence
// but cannot assert that capture passed or request restart through this inbox.
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export async function consumeD1FreezeHostReceipt({runDir,round,observe,capture,clock=Date.now,sleep=delay}) {
  const dir=realpathSync(runDir), st=lstatSync(dir);
  if (!st.isDirectory() || (process.platform!=="win32"&&(st.uid!==process.geteuid()||(st.mode&0o077)!==0)) ||
      !/^s2s-d1-freeze-\d{8}-[a-z0-9]{6,30}$/.test(round?.snapshotId??"") ||
      !Number.isSafeInteger(round?.fromEpoch)||!Number.isSafeInteger(round?.restoreBy)||
      typeof observe!=="function"||typeof capture!=="function") throw new Error("host_receipt_scope_invalid");
  const marker=join(dir,round.snapshotId+".t1.attempt"), receipt=join(dir,round.snapshotId+".t1.raw.json");
  while(clock()<round.restoreBy){
    let submitted,bytes;
    try{
      submitted=JSON.parse(readFileSync(marker));
      bytes=readFileSync(receipt);
    }catch(e){
      if(e.code!=="ENOENT")return {status:"source_rejected"};
      await sleep(Math.min(200,Math.max(1,round.restoreBy-clock())));
      continue;
    }
    try{
      const payload=JSON.parse(bytes), fingerprint=payload.freezeReceipt?.receiptDigest;
      const witness=await observe();
      if (clock()>=round.restoreBy||submitted.kind!=="t1"||submitted.snapshotId!==round.snapshotId||
          submitted.fromEpoch!==round.fromEpoch||payload.schemaVersion!=="d1-freeze-execution/v1"||
          payload.snapshotId!==round.snapshotId||payload.transitionId!=="T1"||! /^[a-f0-9]{64}$/.test(fingerprint??"")||
          witness?.chainValid!==true||witness.identityPinned!==true||witness.authority!=="BWH"||
          witness.phase!=="FROZEN"||witness.transitionId!=="T1"||witness.epoch!==round.fromEpoch+1||
          witness.snapshotId!==round.snapshotId||witness.freezeDigest!==fingerprint||
          witness.epoch!==payload.authority?.epoch) return {status:"source_rejected"};
      const digest=createHash("sha256").update(bytes).digest("hex");
      const seal=await capture({round:{...round,epoch:witness.epoch,freezeDigest:fingerprint},nativeBytes:bytes,nativeTrustedSha:digest});
      if(clock()>=round.restoreBy||seal?.snapshotId!==round.snapshotId||seal.epoch!==witness.epoch||
         seal.freezeDigest!==fingerprint||seal.nativeFreezeSha!==digest||seal.doubleHwmVerified!==true)
        return {status:"source_rejected"};
      return {status:"source_sealed",seal,loadAuthorized:false};
    }catch{return {status:"source_rejected"};}
  }
  return {status:"no_receipt_before_restore",loadAuthorized:false};
}
