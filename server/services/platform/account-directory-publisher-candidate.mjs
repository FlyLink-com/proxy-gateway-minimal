import {setTimeout as pause} from "node:timers/promises";
import {ACCOUNT_LIST_BWH_PROJECTION_SQL,signAccountSnapshot} from "./account-directory-serving-candidate.mjs";

export const ACCOUNT_PROJECTION_REFRESH_MS=15_000;
export const ACCOUNT_PROJECTION_MAX_AGE_MS=60_000;

// Bind to a dedicated projection target, not the business account tables.
// The deployment adapter must attest the exact D1 binding before enabling this.
export function createAccountProjectionPublisher({enabled=false,source,target,privateKey,readSource,writeSnapshot,now=Date.now}={}){
  if(enabled&&(!source||!target||source===target||typeof readSource!=="function"||
      typeof writeSnapshot!=="function"||privateKey?.type!=="private"||
      privateKey.asymmetricKeyType!=="ed25519"))throw Error("account_projection_config");
  let busy=false;
  return async function publish(){
    if(!enabled)return "disabled";
    if(busy)return "busy";
    busy=true;
    try{
      // Capture time before the single SQLite read, never after publication.
      const captured=now();
      const rows=readSource();
      const snapshot=signAccountSnapshot({source,target,rows,privateKey,
        capturedAt:new Date(captured).toISOString(),
        expiresAt:new Date(captured+ACCOUNT_PROJECTION_MAX_AGE_MS).toISOString()});
      if(now()<captured||now()>=captured+ACCOUNT_PROJECTION_MAX_AGE_MS)throw Error("account_projection_expired");
      return await writeSnapshot({target,captured,payload:JSON.stringify(snapshot)});
    }finally{busy=false;}
  };
}

export function sqliteAccountProjectionSource(db){
  const select=db.prepare(ACCOUNT_LIST_BWH_PROJECTION_SQL);
  return ()=>select.all();
}

// Explicit operator invocation only; no import-time side effects, retries or timers.
export async function runAccountProjectionPublisher({publish,signal,report=()=>{}}){
  if(!signal||typeof publish!=="function")throw Error("account_projection_runner_config");
  while(!signal.aborted){
    let outcome;
    try{outcome=await publish();}catch{outcome="failed";}
    report(outcome);
    if(outcome==="disabled"||signal.aborted)return;
    try{await pause(ACCOUNT_PROJECTION_REFRESH_MS,undefined,{signal});}
    catch(error){if(!signal.aborted)throw error;}
  }
}
