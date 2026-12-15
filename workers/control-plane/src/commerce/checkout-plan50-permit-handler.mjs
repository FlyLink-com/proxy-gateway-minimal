import {consumePlan50PermitIsolated} from "./checkout-plan50-fulfillment.mjs";
const route="/isolated/plan50/check-lease";
const encoder=new TextEncoder(),decoder=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true});
const domain="plan50:isolated:permit-request:v1:POST:"+route;
const hex=/^[0-9a-f]{64}$/;
const uid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const bytes=x=>Uint8Array.from(x.match(/../g),x=>parseInt(x,16));
const toHex=x=>Array.from(new Uint8Array(x),x=>x.toString(16).padStart(2,"0")).join("");
async function body(request){
  const reader=request.body?.getReader();
  if(!reader)throw new Error("empty");
  const parts=[];let size=0;
  try{
    while(true){
      const {done,value}=await reader.read();if(done)break;
      size+=value.byteLength;
      if(size>2048){await reader.cancel();throw new Error("too large");}
      parts.push(value);
    }
  }finally{reader.releaseLock();}
  const data=new Uint8Array(size);let at=0;
  for(const part of parts){data.set(part,at);at+=part.length;}
  return decoder.decode(data);
}

// Standalone isolated Worker-compatible handler. No process-local permit state.
// No route is live until an isolated deployment explicitly wires this function.
export async function handlePlan50PermitIsolated(request,{db,keyHex}) {
  const deny=status=>new Response(null,{status,headers:{"cache-control":"no-store"}});
  const url=new URL(request.url);
  if(request.method!=="POST"||url.pathname!==route||url.search)return deny(404);
  if(request.headers.get("content-type")!=="application/json")return deny(415);
  if(typeof keyHex!=="string"||!hex.test(keyHex))return deny(503);
  let text;try{text=await body(request);}catch{return deny(400);}
  const signature=request.headers.get("x-plan50-signature");
  if(!signature||!hex.test(signature))return deny(401);
  const key=await crypto.subtle.importKey("raw",bytes(keyHex),{name:"HMAC",hash:"SHA-256"},false,["sign","verify"]);
  if(!await crypto.subtle.verify("HMAC",key,bytes(signature),encoder.encode(domain+"\0"+text)))return deny(401);
  let input;try{input=JSON.parse(text);}catch{return deny(400);}
  if(!input||Object.keys(input).length!==3||!["id","requestId","mac"].every(x=>Object.hasOwn(input,x))||
    typeof input.id!=="string"||!uid.test(input.id)||typeof input.requestId!=="string"||!uid.test(input.requestId)||
    typeof input.mac!=="string"||!hex.test(input.mac))return deny(400);
  let ok;try{ok=await consumePlan50PermitIsolated({db,requestId:input.requestId,mac:input.mac});}
  catch{return deny(503);}
  const result=JSON.stringify({ok});
  const proof=toHex(await crypto.subtle.sign("HMAC",key,encoder.encode(
    "plan50:isolated:permit-decision:v1:"+signature+"\0"+result)));
  return new Response(result,{headers:{"content-type":"application/json","cache-control":"no-store","x-plan50-decision":proof}});
}
