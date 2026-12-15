// Synthetic transport only. Secret keys are randomly generated per subprocess.
import {createHmac,timingSafeEqual} from "node:crypto";
export const route="/isolated/plan50/fulfill";
export const limit=8192;
export const sign=(key,domain,text)=>createHmac("sha256",key).update(domain+"\0").update(text).digest("hex");
export function matches(expected,observed) {
  return typeof observed==="string"&&/^[a-f0-9]{64}$/.test(observed)&&
    timingSafeEqual(Buffer.from(expected,"hex"),Buffer.from(observed,"hex"));
}
export const exact=(x,keys)=>x!==null&&typeof x==="object"&&!Array.isArray(x)&&
  Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));
export async function readBounded(stream) {
  const bytes=[];let size=0;
  for await(const piece of stream){
    const b=Buffer.from(piece);
    size+=b.length;
    if(size>limit)throw new Error("wire_too_large");
    bytes.push(b);
  }
  return new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(Buffer.concat(bytes));
}
export const requestDomain="plan50:isolated:request:v1:POST:"+route;
export const responseDomain=digest=>"plan50:isolated:receipt:v1:"+digest;

export const permitRoute="/isolated/plan50/check-lease";
export const permitRequestDomain="plan50:isolated:permit-request:v1:POST:"+permitRoute;
export const permitResponseDomain=digest=>"plan50:isolated:permit-decision:v1:"+digest;

export const evidenceRoute="/isolated/plan50/evidence";
export const evidenceDomain="plan50:isolated:evidence-request:v1:POST:"+evidenceRoute;
export const evidenceReplyDomain=digest=>"plan50:isolated:evidence-reply:v1:"+digest;
