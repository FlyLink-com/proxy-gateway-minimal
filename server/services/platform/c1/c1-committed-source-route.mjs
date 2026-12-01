import { sign } from "node:crypto";
import { encode, checkSignedTargetReceipt } from "./c1-target-offline.mjs";
import * as card9 from "./d1-card9-freeze-drain-coordinator.mjs";
import { createCard9EvidenceVerifier } from "./c1-card9-evidence-offline.mjs";
import { readWriterAuthority } from "../c1-agent-writer-authority.mjs";

const identifier=/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const basisKeys=["intent","source","target","scope","version","snapshot","checkpoint","t1","manifest","delta","verification","frozenEpoch","initialEpoch","expiresAt"];
const fail=()=>{throw new Error("c1_committed_source_unavailable");};
const json=(status,body,extra={})=>Response.json(body,{status,headers:{"cache-control":"no-store","x-content-type-options":"nosniff",...extra}});

// Called only behind private authenticated transport. Does not create tables,
// change writer authority, read arbitrary records, or return key material.
export function createCommittedC1SourceRoute({db, intent, pinned, privateKey, publicKey, authorize}) {
 if(!identifier.test(intent??"") || pinned?.scope!=="agent-only" ||
   !["source","target","version"].every(k=>typeof pinned[k]==="string" && identifier.test(pinned[k])) ||
   privateKey?.type!=="private" || privateKey.asymmetricKeyType!=="ed25519" ||
   publicKey?.type!=="public" || publicKey.asymmetricKeyType!=="ed25519" ||
   typeof authorize!=="function" || typeof db?.transaction!=="function" || (db.readonly!==true && db.pragma("query_only",{simple:true})!==1)) fail();
 const verify=createCard9EvidenceVerifier({db,card9,readReports:()=>fail()});
 const committed=db.transaction(()=>{
  const row=db.prepare("SELECT freeze_digest, intent, basis_text FROM c1_scoped_signed_basis WHERE intent=?").get(intent);
  if(!row || typeof row.basis_text!=="string" || row.basis_text.length>4096) fail();
  const pairs=JSON.parse(row.basis_text);
  if(!Array.isArray(pairs) || pairs.length!==basisKeys.length || pairs.some(p=>!Array.isArray(p)||p.length!==2)||new Set(pairs.map(p=>p[0])).size!==basisKeys.length) fail();
  const basis=Object.fromEntries(pairs);
  if(!basisKeys.every(k=>Object.hasOwn(basis,k)) || basis.intent!==intent || row.intent!==intent ||
    row.freeze_digest!==basis.t1 || encode(basis).toString("utf8")!==row.basis_text ||
    !["source","target","scope","version"].every(k=>basis[k]===pinned[k])) fail();
  const state=readWriterAuthority(db);
  if(state?.authority!=="D1" || state.phase!=="D1_ACTIVE" || state.epoch!==basis.frozenEpoch+1) fail();
  const sourceProof=verify({kind:"activate",basis,current:{epoch:basis.frozenEpoch}});
  const record={...basis,kind:"activate",sourceEpoch:state.epoch,sourcePhase:state.phase,sourceProof};
  const signature=sign(null,encode(record),privateKey);
  checkSignedTargetReceipt(record,signature,{publicKey,pinned});
  return {record,signature:signature.toString("base64url")};
 });
 return async request=>{
  const url=new URL(request.url);
  if(url.pathname!=="/v1/committed-c1") return json(404,{error:"not_found"});
  try {if(await authorize(request)!==true) return json(401,{error:"unauthorized"});} catch {return json(401,{error:"unauthorized"});}
  if(request.method!=="GET") return json(405,{error:"method_not_allowed"},{allow:"GET"});
  if([...url.searchParams.keys()].length!==1 || url.searchParams.getAll("intent").length!==1 ||
    url.searchParams.get("intent")!==intent) return json(400,{error:"invalid_intent"});
  try{if(db.readonly!==true && db.pragma("query_only",{simple:true})!==1) fail(); return json(200,committed.deferred());}
  catch{return json(503,{error:"committed_source_unavailable"});}
 };
}
