import {createD1SignedReceiptAdapter} from './c1-d1-signed-receipt.mjs';
import {checkSignedTargetReceipt} from './c1-target-offline.mjs';

// Capability boundary for a private Worker runtime. No HTTP handler, Cloudflare
// token, URL, SQL string, or binding name is accepted from the caller.
export function createC1BoundD1Port({binding,pinned,publicKey,window,now=Date.now}={}){
 if(typeof binding?.withSession!=='function'||pinned?.scope!=='agent-only')throw Error('c1_bound_port_unconfigured');
 const pin=Object.freeze({...pinned});
 const w=window&&Object.freeze({...window});
 if(w&&(w.intent!==pin.intent||w.target!==pin.target||w.version!==pin.version||w.scope!==pin.scope||
  !Number.isSafeInteger(w.notBefore)||!Number.isSafeInteger(w.expiresAt)||w.expiresAt<=w.notBefore))
   throw Error('c1_bound_window_invalid');
 const live=()=>{const t=now();return !!w&&Number.isSafeInteger(t)&&t>=w.notBefore&&t<w.expiresAt;};
 const base=createD1SignedReceiptAdapter({pinned:pin,publicKey,now,assureIdentity:async id=>id===pin.target,
   // Placement pins the sole fixed D1 binding; runtime does not claim to
   // independently attest its UUID. That is checked in deployment metadata.
   query:async(sql,params)=>{
     if(sql.startsWith('INSERT ')&&!live())throw Error('c1_bound_writes_disabled');
     const result=await binding.withSession('first-primary').prepare(sql).bind(...params).run();
     return [result];
   }});
 return Object.freeze({read:base.read,async apply(receipt){
   if(!live())throw Error('c1_bound_writes_disabled');
   const record=Object.freeze({...receipt?.record}), signature=Buffer.from(receipt?.signature??[]);
   if(record.intent!==pin.intent||record.expiresAt!==w.expiresAt)throw Error('c1_bound_intent_mismatch');
   checkSignedTargetReceipt(record,signature,{pinned:pin,publicKey});
   return base.apply({record,signature});
 }});
}
