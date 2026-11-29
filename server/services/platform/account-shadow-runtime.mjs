import { readFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { createProtectedAccountDirectoryShadow } from "./account-directory-shadow-protected.mjs";
import { createAccountShadowSampler } from "./account-shadow-sampler.mjs";

const origin="https://flylink-bwh-account-shadow.gccltd-co2026.workers.dev";
const target="7b8837ff-3770-46c6-817d-5f2a510134cd";
const receiptsPath="/run/flylink-account-shadow/receipts.json";
const keyPath="/etc/flylink-account-shadow/signer-public.pem";
const outcomes=new Set(["match","mismatch","unverified_freshness","unsupported_query","busy","invalid_primary","invalid_shadow","timeout","unavailable"]);

async function loadReceipt(key) {
  const handle=await open(receiptsPath,"r");
  try {
    const meta=await handle.stat();
    if(!meta.isFile() || meta.uid!==0 || (meta.mode & 0o027)!==0 || meta.size<2 || meta.size>16384) return null;
    const buf=Buffer.alloc(16385);
    let offset=0;
    while(offset<buf.length){
      const {bytesRead}=await handle.read(buf,offset,buf.length-offset,null);
      if(!bytesRead) break;
      offset+=bytesRead;
    }
    if(offset!==meta.size || offset>=buf.length) return null;
    const parsed=JSON.parse(buf.toString("utf8",0,offset));
    return Object.hasOwn(parsed,key)?parsed[key]:null;
  } finally {await handle.close();}
}

// No production configuration means no code path or network request.
export function loadAccountShadowTrial(env=process.env,{
  now=Date.now,readConfig=readFileSync,receiptReader=loadReceipt,fetchImpl=globalThis.fetch,
  log=(value)=>console.info(JSON.stringify(value)),selected,
}={}){
  if(env.FLYLINK_ACCOUNT_SHADOW_TRIAL!=="1") return null;
  const endsAtMs=Date.parse(env.FLYLINK_ACCOUNT_SHADOW_END_UTC??"");
  const time=now();
  if(!Number.isFinite(endsAtMs)||endsAtMs<=time+2500||endsAtMs-time>900_000) return null;
  try {
    if(!env.CREDENTIALS_DIRECTORY) throw new Error("credential_directory_missing");
    const access=JSON.parse(readConfig(join(env.CREDENTIALS_DIRECTORY,"account-shadow-access"),"utf8"));
    const publicKey=readConfig(keyPath,"utf8");
    const submit=createProtectedAccountDirectoryShadow({
      workerOrigin:origin,source:"bwh-us",target,access,publicKey,loadReceipt:receiptReader,fetchImpl,now,
      timeoutMs:2500,observe:outcome=>{
        if(outcomes.has(outcome)) log({event:"account_shadow_trial",outcome});
      },
    });
    return createAccountShadowSampler({submit,endsAtMs:endsAtMs-2500,now,selected});
  } catch {
    try {log({event:"account_shadow_trial",outcome:"disabled_configuration"});} catch {}
    return null;
  }
}
