import {createHash} from "node:crypto";
import {verifyAccountSnapshot} from "./account-directory-serving-candidate.mjs";
const path="/internal/v1/account-directory-projection";
const digest=s=>createHash("sha256").update(s).digest("hex");

export function createAccountProjectionTransport({origin,source,target,publicKey,publishCredentials,readCredentials,fetcher=fetch}){
  if(!origin.startsWith("https://")||new URL(origin).origin!==origin||
    !publishCredentials?.id||!publishCredentials?.secret||!readCredentials?.id||!readCredentials?.secret||
    publishCredentials.id===readCredentials.id)throw Error("projection_transport_config");
  const call=async(method,cred,body,signal)=>{
    const r=await fetcher(origin+path,{method,body,redirect:"error",signal:signal?AbortSignal.any([signal,AbortSignal.timeout(3000)]):AbortSignal.timeout(3000),
      headers:{"CF-Access-Client-Id":cred.id,"CF-Access-Client-Secret":cred.secret,...(body?{"content-type":"application/json"}:{})}});
    if(!r.ok)throw Error("projection_transport_unavailable");
    return r;
  };
  async function rawRead(signal){
    const r=await call("GET",readCredentials,undefined,signal);
    const reader=r.body.getReader();const chunks=[];let size=0;
    try{for(;;){const {value,done}=await reader.read();if(done)break;size+=value.byteLength;if(size>48000){await reader.cancel();throw Error("projection_response_bound");}chunks.push(value);}}
    finally{reader.releaseLock();}
    const raw=new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks));
    const snapshot=JSON.parse(raw);
    verifyAccountSnapshot(snapshot,{source,target,publicKey,now:Date.now()});
    return {raw,snapshot};
  }
  return {
    readTarget:async({signal}={})=>(await rawRead(signal)).snapshot,
    async writeSnapshot({target:writtenTarget,captured,payload}){
      if(writtenTarget!==target||Buffer.byteLength(payload)>48000)throw Error("projection_transport_target");
      const content=JSON.parse(payload);
      if(verifyAccountSnapshot(content,{source,target,publicKey,now:Date.now()}).captured!==captured)throw Error("projection_transport_cutoff");
      let outcome="confirmed_after_unknown";
      try{
        const r=await call("PUT",publishCredentials,payload);
        const response=await r.json();
        if(response.digest!==digest(payload)||response.capturedAt!==content.capturedAt||
          !["published","unchanged","confirmed_after_unknown"].includes(response.outcome))throw Error("projection_ack");
        outcome=response.outcome;
      }catch{/* verify through the independently authorized GET, without sending PUT again */}
      const got=await rawRead();
      if(got.raw!==payload)throw Error("projection_readback_mismatch");
      return outcome;
    }
  };
}
