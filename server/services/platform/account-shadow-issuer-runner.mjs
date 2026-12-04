import { createPrivateKey } from "node:crypto";
import { readFile, writeFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { issueAccountShadowReceipts, fetchAccountShadowFullPage } from "./account-shadow-issuer.mjs";

const start=Date.now();
const deadline=Date.parse(process.env.FLYLINK_ACCOUNT_SHADOW_END_UTC??"");
if(!Number.isSafeInteger(deadline)||deadline<=start||deadline-start>900_000) throw new Error("trial deadline invalid");
const credentials=process.env.CREDENTIALS_DIRECTORY;
if(!credentials) throw new Error("issuer credentials not installed");
const access=JSON.parse(await readFile(join(credentials,"account-shadow-access"),"utf8"));
if(!/^[a-f0-9]+\.access$/.test(access.clientId??"")||!/^[\x21-\x7e]{16,512}$/.test(access.clientSecret??"")) throw new Error("issuer credential invalid");
const privateKey=createPrivateKey(await readFile(join(credentials,"account-shadow-signer")));
const path="/run/flylink-account-shadow/receipts.json";
const remove=async p=>{try{await unlink(p);}catch(e){if(e.code!=="ENOENT")throw e;}};
try{
  await remove(path);
  while(Date.now()+5000<deadline){
    const ttlMs=Math.min(60_000,deadline-Date.now());
    const temp=path+"."+process.pid+".tmp";
    try{
      const r=await issueAccountShadowReceipts({
        databasePath:"/opt/proxy-gateway-minimal-candidate/shared/state/subscription-control.sqlite",
        source:"bwh-us",target:"7b8837ff-3770-46c6-817d-5f2a510134cd",
        workerVersion:"c5576bea-2a78-4d0f-aeee-1e51371aace0",privateKey,ttlMs,
        readTarget:()=>fetchAccountShadowFullPage(access),
      });
      if(Date.now()<deadline){
        await writeFile(temp,JSON.stringify(r.receipts),{flag:"wx",mode:0o640});
        await rename(temp,path);
        console.info(JSON.stringify({event:"account_shadow_issuer",outcome:"issued",count:Object.keys(r.receipts).length}));
      }
    }catch{
      await remove(path);
      console.info(JSON.stringify({event:"account_shadow_issuer",outcome:"rejected"}));
    }finally{await remove(temp);}
    const ms=Math.min(20_000,deadline-Date.now());
    if(ms>0) await pause(ms);
  }
}finally{await remove(path);}
