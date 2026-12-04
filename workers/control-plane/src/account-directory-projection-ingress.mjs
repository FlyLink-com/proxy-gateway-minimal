import {createHash,createPublicKey} from "node:crypto";
import {verifyAccountSnapshot} from "../../../server/services/platform/account-directory-serving-candidate.mjs";
import {ACCOUNT_PROJECTION_READ_SQL,createAccountProjectionD1Writer} from "./account-directory-projection-candidate.mjs";
import {createServiceVerifier} from "./account-shadow-service-verifier.mjs";

export const PROJECTION_PATH="/internal/v1/account-directory-projection";
export const PROJECTION_MARKER_SQL="SELECT target FROM account_directory_projection_binding_v1 WHERE singleton=1";
const max=48_000;
const headers={"cache-control":"no-store","x-content-type-options":"nosniff"};
const reply=status=>new Response(null,{status,headers});
const digest=text=>createHash("sha256").update(text).digest("hex");
async function readBounded(request){
  if(!request.body)throw Error("missing");
  const reader=request.body.getReader();
  const chunks=[];let size=0;
  try{for(;;){const {value,done}=await reader.read();if(done)break;size+=value.byteLength;if(size>max){await reader.cancel();throw Error("oversize");}chunks.push(value);}}
  finally{reader.releaseLock();}
  return new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks));
}
export function createProjectionIngress({origin,source,target,publicKey,db,authorizePublish,authorizeRead,now=Date.now}){
  if(new URL(origin).origin!==origin||!origin.startsWith("https://")||!source||!target||source===target||
    publicKey?.asymmetricKeyType!=="ed25519"||typeof authorizePublish!=="function"||typeof authorizeRead!=="function")throw Error("projection_config");
  const identity=async()=>(await db.prepare(PROJECTION_MARKER_SQL).first())?.target;
  const write=createAccountProjectionD1Writer({db,expectedTarget:target,verifiedBinding:identity,now});
  return async request=>{
    const {origin:actual,pathname,search}=new URL(request.url);
    if(actual!==origin||pathname!==PROJECTION_PATH||search||!["PUT","GET"].includes(request.method))return reply(404);
    try{if(await (request.method==="PUT"?authorizePublish:authorizeRead)(request)!==true)return reply(403);}
    catch{return reply(403);}
    if(request.method==="GET"){
      try{
        if(await identity()!==target)return reply(503);
        const row=await db.prepare(ACCOUNT_PROJECTION_READ_SQL).first();
        const proof=verifyAccountSnapshot(JSON.parse(row?.payload??"null"),{source,target,publicKey,now:now()});
        if(proof.captured!==row.captured_ms)return reply(503);
        return new Response(row.payload,{headers:{...headers,"content-type":"application/json"}});
      }catch{return reply(503);}
    }
    if(request.headers.get("content-type")!=="application/json")return reply(415);
    let snapshot,payload,proof;
    try{payload=await readBounded(request);snapshot=JSON.parse(payload);proof=verifyAccountSnapshot(snapshot,{source,target,publicKey,now:now()});}
    catch{return reply(400);}
    try{
      const outcome=await write({target,captured:proof.captured,payload});
      if(outcome==="superseded")return reply(409);
      return Response.json({outcome,capturedAt:snapshot.capturedAt,digest:digest(payload)},{headers});
    }catch(e){return reply(e.message==="account_projection_conflict"?409:503);}
  };
}
export default {async fetch(request,env){
  if(env.ACCOUNT_PROJECTION_ENABLED!=="true")return reply(503);
  try{
    if(!env.PROJECTION_PUBLISH_CLIENT||!env.PROJECTION_READ_CLIENT||!env.PROJECTION_PUBLISH_AUD||!env.PROJECTION_READ_AUD||
      env.PROJECTION_PUBLISH_CLIENT===env.PROJECTION_READ_CLIENT)return reply(503);
    const make=(clientId,audience)=>createServiceVerifier({issuer:env.PROJECTION_ACCESS_ISSUER,clientId,audience});
    return await createProjectionIngress({origin:env.PROJECTION_ORIGIN,source:env.PROJECTION_SOURCE,
      target:env.PROJECTION_TARGET,publicKey:createPublicKey(env.PROJECTION_SIGNER_PUBLIC_KEY),db:env.ACCOUNT_PROJECTION_DB,
      authorizePublish:make(env.PROJECTION_PUBLISH_CLIENT,env.PROJECTION_PUBLISH_AUD),
      authorizeRead:make(env.PROJECTION_READ_CLIENT,env.PROJECTION_READ_AUD)})(request);
  }catch{return reply(503);}
}};
