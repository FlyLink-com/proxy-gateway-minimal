import {createHmac,timingSafeEqual} from "node:crypto";
export const drainPath="/isolated/plan50/drain";
const signatureDomain="plan50:isolated:drain-request:v1:POST:"+drainPath;
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const hex=/^[0-9a-f]{64}$/;
const ref=/^[a-z][a-z0-9_]{2,95}$/;
const sign=(key,domain,body)=>createHmac("sha256",key).update(domain+"\0").update(body).digest("hex");

export function handlePlan50DrainIsolated({wire,signature},{receiverId,requestKey,proofKey,drain}){
  const err=(status,code)=>({status,value:{code}});
  if(!Buffer.isBuffer(requestKey)||requestKey.length!==32||!Buffer.isBuffer(proofKey)||
      proofKey.length!==32||requestKey.equals(proofKey)||typeof drain!=="function"||
      typeof receiverId!=="string"||!ref.test(receiverId))return err(503,"drain_unavailable");
  if(typeof wire!=="string"||Buffer.byteLength(wire)>2048)return err(400,"drain_invalid");
  if(typeof signature!=="string"||!hex.test(signature)||
      !timingSafeEqual(Buffer.from(signature,"hex"),Buffer.from(sign(requestKey,signatureDomain,wire),"hex")))
    return err(401,"drain_auth_invalid");
  let req;try{req=JSON.parse(wire);}catch{return err(400,"drain_invalid");}
  const now=Date.now(), fields=["epoch","handoffId","receiverId","challenge","until"];
  if(!req||Object.keys(req).length!==fields.length||!fields.every(x=>Object.hasOwn(req,x))||
      req.receiverId!==receiverId||!Number.isSafeInteger(req.epoch)||req.epoch<1||req.epoch>=2147483647||
      typeof req.handoffId!=="string"||!uuid.test(req.handoffId)||
      typeof req.challenge!=="string"||!uuid.test(req.challenge)||
      !Number.isSafeInteger(req.until)||req.until<=now||req.until>now+10_000)
    return err(400,"drain_scope_invalid");
  try{
    drain("begin",req.epoch,req.handoffId);
    const state=drain("finish",req.epoch,req.handoffId);
    const body=JSON.stringify({...state,handoffId:req.handoffId,receiverId,challenge:req.challenge});
    return {status:200,value:{body,signature:sign(proofKey,"plan50:isolated:receiver-drain:v1",body)}};
  }catch{return err(409,"drain_denied");}
}
