// Internal, fixture-only composition. No public route or production key custody.
import {resolvePortalSession} from "../portal-auth.mjs";
import {confirmCheckoutIsolated} from "./checkout-confirm-isolated.mjs";
import {createD1IdempotencyEnvelope, createD1IdempotencyLookupCandidates}
  from "../../../../server/services/platform/d1-t2-security-primitives.mjs";

export function fixtureRepositoryReceiptCodec(keyRing) {
  return {
    async commerce(actorScope,rawKey) {
      const input={keyRing,domain:"coin-commerce-operation-receipt/v1",
        operationType:"confirm_order",actorScope,rawKey};
      const read=(await createD1IdempotencyLookupCandidates(input)).map(x=>x.envelope);
      return {write:await createD1IdempotencyEnvelope(input),read};
    },
    async capture(actorScope,rawKey) {
      const input={keyRing,domain:"coin-wallet-operation-receipt/v1",
        operationType:"capture_coin_hold",actorScope,rawKey};
      const read=(await createD1IdempotencyLookupCandidates(input)).map(x=>x.envelope);
      return {write:await createD1IdempotencyEnvelope(input),read};
    },
    wallet(actorScope,rawKey) {
      return createD1IdempotencyEnvelope({keyRing,domain:"coin-wallet-operation-receipt/v1",
        operationType:"create_coin_hold",actorScope,rawKey});
    }
  };
}

export async function confirmCheckoutFromPortalSession({request,env,epoch,receiptCodec,l1Policy=null,plan50Renewal=false}) {
  if (request.method!=="POST" || new URL(request.url).search ||
      request.headers.get("content-type")?.toLowerCase()!=="application/json") {
    throw new Error("checkout_request_invalid");
  }
  const session=await resolvePortalSession(request,env,{includeBindingId:true});
  if (!session || !session.bindingId) throw new Error("checkout_session_required");
  if (!receiptCodec || typeof receiptCodec.commerce!=="function" ||
      typeof receiptCodec.wallet!=="function") throw new Error("receipt_codec_required");
  // Bounded internal JSON; identity is never accepted from the caller's body.
  const reader=request.body?.getReader();
  if (!reader) throw new Error("checkout_request_invalid");
  let bytes=0;
  const decoder=new TextDecoder("utf-8",{fatal:true});
  let json="";
  try {
    for (;;) {
      const {done,value}=await reader.read();
      if (done) break;
      bytes+=value.byteLength;
      if (bytes>512) { await reader.cancel(); throw new Error("checkout_request_invalid"); }
      json+=decoder.decode(value,{stream:true});
    }
    json+=decoder.decode();
  } finally {reader.releaseLock();}
  // The supported reference grammar needs no JSON escapes. Restrict the
  // grammar to one field so JSON duplicate keys cannot select a different quote.
  const body=/^[ \t\r\n]*\{[ \t\r\n]*"quoteRef"[ \t\r\n]*:[ \t\r\n]*"([a-z][a-z0-9_]{2,95})"[ \t\r\n]*\}[ \t\r\n]*$/.exec(json);
  if (!body) throw new Error("checkout_request_invalid");
  const accountId=session.actor.accountRef;
  return confirmCheckoutIsolated({
    db:env.CONTROL_DB,epoch,accountId,quoteRef:body[1],
    idempotencyKey:request.headers.get("idempotency-key"),receiptCodec,l1Policy,plan50Renewal,
    actor:{type:"portal_user",accountId},
    identity:{bindingId:session.bindingId,subjectRef:session.actor.subjectRef,expiresAtMs:session.actor.expiresAtMs}
  });
}
