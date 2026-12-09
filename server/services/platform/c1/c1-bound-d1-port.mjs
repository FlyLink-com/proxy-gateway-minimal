import {createD1SignedReceiptAdapter} from './c1-d1-signed-receipt.mjs';
import {checkSignedTargetReceipt} from './c1-target-offline.mjs';
import {c1ReturnWindowIsLive,pinC1ReturnWindow} from './c1-return-stage.mjs';

// Capability boundary for a private Worker runtime. No HTTP handler, Cloudflare
// token, URL, SQL string, or binding name is accepted from the caller.
export function createC1BoundD1Port({binding,pinned,publicKey,window,returnWindow,now=Date.now}={}){
 if(typeof binding?.withSession!=='function'||pinned?.scope!=='agent-only')throw Error('c1_bound_port_unconfigured');
 const pin=Object.freeze({...pinned});
 const w=window&&Object.freeze({...window});
 const returnPin=pinC1ReturnWindow(returnWindow,pin);
 if(w&&(w.intent!==pin.intent||w.target!==pin.target||w.version!==pin.version||w.scope!==pin.scope||
  !Number.isSafeInteger(w.notBefore)||!Number.isSafeInteger(w.expiresAt)||w.expiresAt<=w.notBefore))
   throw Error('c1_bound_window_invalid');
 const live=()=>{const t=now();return !!w&&Number.isSafeInteger(t)&&t>=w.notBefore&&t<w.expiresAt;};
 // Placement pins the sole fixed D1 binding; its UUID is attested by
 // the existing deployment metadata. Each read opens a primary session.
 const queryInWindow=canWrite=>async(sql,params)=>{
   if(sql.startsWith('INSERT ')&&!canWrite())throw Error('c1_bound_writes_disabled');
   const result=await binding.withSession('first-primary').prepare(sql).bind(...params).run();
   return [result];
 };
 const base=createD1SignedReceiptAdapter({pinned:pin,publicKey,now,assureIdentity:async id=>id===pin.target,
   query:queryInWindow(live),
   ...(returnPin?{queryReturn:queryInWindow(()=>c1ReturnWindowIsLive(returnPin,now))}:{}),
 });
 return Object.freeze({read:base.read,readReturn:base.readReturn,async apply(receipt){
   const record=Object.freeze({...receipt?.record}), signature=Buffer.from(receipt?.signature??[]);
   const returning=record.kind==='return';
   if(!(returning?c1ReturnWindowIsLive(returnPin,now):live()))throw Error('c1_bound_writes_disabled');
   const expiresAt=returning?record.returnExpiresAt:record.expiresAt;
   if(record.intent!==pin.intent||expiresAt!==(returning?returnPin:w).expiresAt)throw Error('c1_bound_intent_mismatch');
   checkSignedTargetReceipt(record,signature,{pinned:pin,publicKey});
   return base.apply({record,signature});
 }});
}
