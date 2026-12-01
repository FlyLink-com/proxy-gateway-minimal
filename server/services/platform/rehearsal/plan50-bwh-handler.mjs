import {drainPath,handlePlan50DrainIsolated} from "./plan50-drain-http.mjs";
import {randomUUID} from "node:crypto";
import {exact,matches,readBounded,requestDomain,responseDomain,route,sign,permitRequestDomain,permitResponseDomain,evidenceRoute,evidenceDomain,evidenceReplyDomain} from "./plan50-wire-contract.mjs";

export function createPlan50BwhHandler({db,receiverId,entitlementId,requestKey,receiptKey,permitKey,permitUrl,evidenceKey,drainKey,drainRequestKey}){
async function consult(packet,mac){
  const body=JSON.stringify({id:randomUUID(),requestId:packet.id,mac});
  const digest=sign(permitKey,permitRequestDomain,body);
  try{
    const res=await fetch(permitUrl,{method:"POST",body,headers:{"content-type":"application/json",
      "x-plan50-signature":digest},redirect:"error",signal:AbortSignal.timeout(3000)});
    if(res.status!==200){await res.body?.cancel();return false;}
    const reply=await readBounded(res.body);
    return matches(sign(permitKey,permitResponseDomain(digest),reply),res.headers.get("x-plan50-decision"))
      &&reply==='{"ok":true}';
  }catch{return false;}
}
const answer=(res,status,code)=>{res.writeHead(status,{"content-type":"application/json","cache-control":"no-store"});res.end(JSON.stringify({code}));};
return async(req,res)=>{
  if(req.method==="GET"&&req.url==="/healthz")return answer(res,200,"isolated_receiver_ready");
  if(req.method!=="POST"||(req.url!==route&&req.url!==evidenceRoute&&req.url!==drainPath))return answer(res,404,"not_found");
  if(req.headers["content-type"]!=="application/json")return answer(res,415,"wire_content_type");
  let body;try{body=await readBounded(req);}catch{return answer(res,400,"wire_body_invalid");}
  const mac=req.headers["x-plan50-signature"];
  if(req.url===drainPath){
    const reply=handlePlan50DrainIsolated({wire:body,signature:mac},
      {receiverId,requestKey:drainRequestKey,proofKey:drainKey,drain:db.drain});
    res.writeHead(reply.status,{"content-type":"application/json","cache-control":"no-store"});
    return res.end(JSON.stringify(reply.value));
  }
  const isEvidence=req.url===evidenceRoute;
  if(!matches(sign(isEvidence?evidenceKey:requestKey,isEvidence?evidenceDomain:requestDomain,body),mac))return answer(res,401,"wire_auth_invalid");
  let p;try{p=JSON.parse(body);}catch{return answer(res,400,"wire_body_invalid");}
  if(isEvidence){
    if(!exact(p,["id","until","input"])||typeof p.id!=="string"||!/^[a-f0-9-]{36}$/.test(p.id)||
      !Number.isSafeInteger(p.until)||p.until<=Date.now()||p.until>Date.now()+10_000||
      !exact(p.input,["orderRef","commandRef","accountId","entitlementId"]))return answer(res,400,"evidence_scope_invalid");
    let evidence;try{evidence=db.evidence(p.input);}catch{return answer(res,403,"evidence_scope_denied");}
    const result=JSON.stringify({...evidence,orderRef:p.input.orderRef,commandRef:p.input.commandRef});
    res.writeHead(200,{"content-type":"application/json","cache-control":"no-store",
      "x-plan50-evidence":sign(evidenceKey,evidenceReplyDomain(mac),result)});
    return res.end(result);
  }
  if(!exact(p,["id","until","input","fence"])||
     !/^[a-f0-9-]{36}$/.test(p.id)||!Number.isSafeInteger(p.until)||p.until<=Date.now()||p.until>Date.now()+10_000||
     !exact(p.fence,["epoch","generation","entitlementId","projectionVersion","validUntil"])||
     !Number.isSafeInteger(p.fence.epoch)||p.fence.epoch<1||
     !Number.isSafeInteger(p.fence.generation)||p.fence.generation<1||p.fence.entitlementId!==entitlementId||
     !Number.isSafeInteger(p.fence.projectionVersion)||p.fence.projectionVersion<1||
     typeof p.fence.validUntil!=="string"||p.fence.validUntil.length!==24||!Number.isFinite(Date.parse(p.fence.validUntil))||
     new Date(p.fence.validUntil).toISOString()!==p.fence.validUntil||
     !exact(p.input,["accountId","orderRef","commandRef","offerVersionRef","delivery"]))
    return answer(res,400,"wire_scope_invalid");
  let proof;try{
    proof=await db.execute(p.input,async()=>await consult(p,mac)&&Date.now()<p.until,
      {id:p.id,epoch:p.fence.epoch,generation:p.fence.generation,until:p.until,entitlementId:p.fence.entitlementId,validUntil:p.fence.validUntil});
  }catch(e){
    return ["bwh_lease_not_current","bwh_receiver_fenced"].includes(e.message)?answer(res,409,"wire_lease_denied"):answer(res,422,"wire_effect_unconfirmed");
  }
  const result=JSON.stringify({...proof,...p.fence});
  res.writeHead(200,{"content-type":"application/json","cache-control":"no-store",
    "x-plan50-receipt":sign(receiptKey,responseDomain(mac),result)});
  res.end(result);
};
}
