export const drainPath="/isolated/plan50/drain";
const domain="plan50:isolated:drain-request:v1:POST:"+drainPath;
const enc=new TextEncoder();
const hex=/^[a-f0-9]{64}$/;
const stringify=data=>Array.from(new Uint8Array(data),b=>b.toString(16).padStart(2,"0")).join("");
const keyData=value=>Uint8Array.from(value.match(/../g),s=>parseInt(s,16));

export function createPlan50DrainClientIsolated({origin,keyHex,allowLocalTestHttp=false,fetcher=fetch}){
  const url=new URL(origin);
  const testHttp=allowLocalTestHttp===true&&url.protocol==="http:"&&url.hostname==="127.0.0.1";
  if((url.protocol!=="https:"&&!testHttp)||url.username||url.password||url.pathname!=="/"||url.search||url.hash||
    typeof keyHex!=="string"||!hex.test(keyHex)||typeof fetcher!=="function")throw new Error("drain_transport_invalid");
  const target=new URL(drainPath,url.origin);
  return {async drain({epoch,handoffId,receiverId,challenge}){
    const body=JSON.stringify({epoch,handoffId,receiverId,challenge,until:Date.now()+5000});
    const key=await crypto.subtle.importKey("raw",keyData(keyHex),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
    const mac=stringify(await crypto.subtle.sign("HMAC",key,enc.encode(domain+"\0"+body)));
    const response=await fetcher(target,{method:"POST",body,redirect:"manual",signal:AbortSignal.timeout(5000),
      headers:{"content-type":"application/json","x-plan50-signature":mac}});
    if(response.status!==200||response.headers.get("content-type")!=="application/json"){
      await response.body?.cancel();throw new Error("drain_http_rejected_"+response.status);
    }
    const stream=response.body?.getReader();if(!stream)throw new Error("drain_reply_invalid");
    const dec=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true});
    let size=0,text="";
    try{while(true){const {done,value}=await stream.read();if(done)break;
      size+=value.byteLength;if(size>2048){await stream.cancel();throw new Error("drain_reply_too_large");}
      text+=dec.decode(value,{stream:true});
    }text+=dec.decode();}finally{stream.releaseLock();}
    return JSON.parse(text); // The coordinator separately checks the signed proof fields.
  }};
}
