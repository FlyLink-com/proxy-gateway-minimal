// Isolated candidate. No production route, publisher or schedule is wired.
import { createHash, sign, verify } from "node:crypto";

const SCHEMA="flylink.account-list.snapshot.v1";
const MAX_ACCOUNTS=100;
const SOURCES=new Set(["self_service_portal","other"]);
const STATUSES=new Set(["active","suspended","disabled"]);
const REF=/^[A-Za-z0-9._:-]{1,128}$/;
const stableStringify=(x)=>JSON.stringify(x);
const iso=(x)=>{
  if(typeof x!=="string")return false;
  const d=new Date(x);
  return Number.isFinite(d.getTime())&&d.toISOString()===x;
};
const order=(a,b)=>a.createdAt===b.createdAt?(a.id===b.id?0:a.id>b.id?-1:1):a.createdAt>b.createdAt?-1:1;
const exact=(o,keys)=>o&&typeof o==="object"&&!Array.isArray(o)&&
  Object.keys(o).length===keys.length&&keys.every(k=>Object.hasOwn(o,k));

export const ACCOUNT_LIST_BWH_PROJECTION_SQL = [
  "SELECT id,status,created_at AS createdAt,",
  "CASE WHEN json_valid(metadata_json) THEN CASE WHEN",
  "json_extract(metadata_json,'$.registrationSource')='self_service_portal'",
  "THEN 'self_service_portal' ELSE 'other' END ELSE 'other' END AS registrationSource",
  "FROM platform_accounts ORDER BY created_at DESC,id DESC LIMIT 101",
].join(" ");

export function normalizeAccountRows(rows){
  if(!Array.isArray(rows)||rows.length>MAX_ACCOUNTS) throw Error("account_snapshot_scope");
  const seen=new Set();
  return rows.map((r,i)=>{
    if(!exact(r,["id","status","createdAt","registrationSource"])||
      typeof r.id!=="string"||!REF.test(r.id)||seen.has(r.id)||
      !STATUSES.has(r.status)||!iso(r.createdAt)||!SOURCES.has(r.registrationSource)||
      (i&&order(rows[i-1],r)>=0)) throw Error("account_snapshot_invalid");
    seen.add(r.id);
    return [r.id,r.status,r.createdAt,r.registrationSource];
  });
}

function snapshotBytes(s){
  if(!exact(s,["source","target","capturedAt","expiresAt","rows","signature"])||
    typeof s.source!=="string"||typeof s.target!=="string"||!iso(s.capturedAt)||!iso(s.expiresAt)) {
    throw Error("account_snapshot_invalid");
  }
  return Buffer.from(stableStringify([SCHEMA,s.source,s.target,s.capturedAt,s.expiresAt,normalizeAccountRows(s.rows)]));
}

export function signAccountSnapshot({source,target,capturedAt,expiresAt,rows,privateKey}){
  if(privateKey?.type!=="private"||privateKey.asymmetricKeyType!=="ed25519") throw Error("account_snapshot_key_invalid");
  const s={source,target,capturedAt,expiresAt,rows,signature:""};
  const body=snapshotBytes(s);
  if(Date.parse(expiresAt)<=Date.parse(capturedAt)||Date.parse(expiresAt)-Date.parse(capturedAt)>60_000) throw Error("account_snapshot_expiry");
  return {...s,signature:sign(null,body,privateKey).toString("base64url")};
}

export function verifyAccountSnapshot(s,{source,target,publicKey,now,maxAgeMs=60_000}) {
  const body=snapshotBytes(s),captured=Date.parse(s.capturedAt),expiry=Date.parse(s.expiresAt);
  if(!Number.isSafeInteger(now)||s.source!==source||s.target!==target||captured>now||now>=expiry||
    now-captured>maxAgeMs||expiry<=captured||expiry-captured>maxAgeMs||
    typeof s.signature!=="string"||!/^[A-Za-z0-9_-]{86}$/.test(s.signature)||
    !verify(null,body,publicKey,Buffer.from(s.signature,"base64url")))throw Error("account_snapshot_unverified");
  return {captured,digest:createHash("sha256").update(body).digest("hex")};
}

function parseQuery(q){
  if(!q||Object.keys(q).some(k=>!["limit","status","cursor"].includes(k))) return null;
  const limit=q.limit===undefined?20:Number(q.limit);
  if(q.limit!==undefined&&(typeof q.limit!=="string"||!(/^[1-9]\d{0,2}$/).test(q.limit))) return null;
  if(!Number.isInteger(limit)||limit<1||limit>100||
    (q.status!==undefined&&!STATUSES.has(q.status))) return null;
  let cursor;
  if(q.cursor!==undefined){
    if(typeof q.cursor!=="string"||!(/^[A-Za-z0-9_-]{1,512}$/).test(q.cursor)) return null;
    try{
      const b=Buffer.from(q.cursor,"base64url");
      if(b.toString("base64url")!==q.cursor) return null;
      cursor=JSON.parse(b.toString("utf8"));
      if(!exact(cursor,["id","createdAt"])||typeof cursor.id!=="string"||!REF.test(cursor.id)||!iso(cursor.createdAt)) return null;
    }catch{return null;}
  }
  return {limit,status:q.status,cursor};
}

function page(rows,q,now){
  const selected=rows.filter(r=>(q.status===undefined||r.status===q.status)&&(!q.cursor||order(r,q.cursor)>0)).slice(0,q.limit+1);
  const items=selected.slice(0,q.limit).map(({id,status,createdAt,registrationSource})=>({id,status,createdAt,registrationSource}));
  const last=items.at(-1);
  return {schemaVersion:"admin-user-monitor/v1",generatedAt:new Date(now).toISOString(),items,
    nextCursor:selected.length>q.limit?Buffer.from(stableStringify({createdAt:last.createdAt,id:last.id})).toString("base64url"):null};
}

// Mount after unchanged BWH admin-capability middleware only. The switch is
// default-off; invalid/unsupported queries still get original BWH semantics.
export function makeAccountListCandidate({enabled=false,source,target,publicKey,readTarget,readBwh,
  maxAgeMs=60_000,timeoutMs=250,now=Date.now}){
  if(typeof readBwh!=="function") throw Error("account_bwh_fallback_required");
  if(enabled&&(publicKey?.type!=="public"||publicKey.asymmetricKeyType!=="ed25519"||
    typeof readTarget!=="function"||typeof source!=="string"||typeof target!=="string"||source===target||
    !Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>500||
    !Number.isInteger(maxAgeMs)||maxAgeMs<1||maxAgeMs>60_000)) throw Error("account_candidate_config");
  let inFlight=false,watermark=-Infinity,watermarkDigest;
  return async function readAccounts(query){
    const q=enabled&&!inFlight?parseQuery(query):null;
    if(!q)return readBwh(query);
    inFlight=true;
    let timer;
    const control=new AbortController();
    let result;
    let late=false;
    try{
      const pending=Promise.resolve().then(()=>readTarget({signal:control.signal})).finally(()=>{inFlight=false;});
      const s=await Promise.race([pending,new Promise((_,reject)=>{
        timer=setTimeout(()=>{late=true;control.abort();reject(Error("account_target_timeout"));},timeoutMs);
      })]);
      const t=now(), {captured,digest}=verifyAccountSnapshot(s,{source,target,publicKey,now:t,maxAgeMs});
      if(captured<watermark||(captured===watermark&&digest!==watermarkDigest))throw Error("account_snapshot_replayed");
      result=page(s.rows,q,t);
      watermark=captured;watermarkDigest=digest;
    }catch{}finally{clearTimeout(timer);}
    if(late)return readBwh(query);
    return result??readBwh(query);
  };
}

