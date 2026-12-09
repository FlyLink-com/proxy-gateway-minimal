import {resolvePortalSession} from "../portal-auth.mjs";
import {createEpochFencedD1} from "../epoch-fenced-d1.mjs";
import {WriterAuthorityRepository} from "../writer-authority.mjs";
import {capturePlan50ClaimedIsolated,root,fields,vector} from "./checkout-plan50-capture.mjs";
import {PLAN50,PLAN50_ID,readPlan50RenewalGuard} from "./checkout-plan50-scope.mjs";
import {deriveCommerceOperationRefs,canonicalCommerceRequestDigest}
  from "../../../../server/services/platform/coin-commerce-domain.mjs";
import {canonicalWalletRequestDigest} from "../../../../server/services/platform/coin-wallet-domain.mjs";
import {createD1IdempotencyEnvelope,createD1IdempotencyLookupCandidates}
  from "../../../../server/services/platform/d1-t2-security-primitives.mjs";

const utc="strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const newRef=p=>p+"_"+crypto.randomUUID().replaceAll("-","");
const refOk=x=>typeof x==="string"&&/^[a-z][a-z0-9_]{2,95}$/.test(x);
const snapshot=JSON.stringify(PLAN50);
const ids=`SELECT coalesce(json_group_array(json(tuple)),'[]') FROM (
  SELECT json_array(p.allocation_ref,p.allocation_sequence,p.allocated_units,l.lot_ref,l.coin_type,
    l.available_units,l.held_units,l.expired_units,l.expires_at,l.source_type,l.source_ref) AS tuple
  FROM platform_coin_hold_allocations p JOIN platform_coin_lots l ON l.lot_ref=p.lot_ref AND l.wallet_ref=?
  WHERE p.hold_ref=? ORDER BY p.allocation_sequence)`;
const safeCodes={claim:"capture_claimed",cancel:"order_cancelled",recover:"reconciliation_required"};
const identity=`EXISTS(SELECT 1 FROM platform_identity_bindings WHERE id=? AND issuer_ref='portal'
  AND account_id=? AND subject_ref=? AND status='active' AND ?>CAST(unixepoch('subsec')*1000 AS INTEGER))`;

async function isolated(db,epoch){
  const m=await db.prepare("SELECT mode FROM checkout_candidate_marker WHERE singleton=1").first().catch(()=>null);
  if(m?.mode!=="synthetic_only")throw new Error("checkout_isolation_required");
  await new WriterAuthorityRepository(db).assertWritable(epoch);
}
export function fixtureLifecycleReceiptCodec(keyRing){
  const make=async(domain,operationType,actorScope,rawKey)=>{
    const input={keyRing,domain,operationType,actorScope,rawKey};
    return {write:await createD1IdempotencyEnvelope(input),
      read:(await createD1IdempotencyLookupCandidates(input)).map(x=>x.envelope)};
  };
  return {
    cancel:(s,k)=>make("coin-commerce-operation-receipt/v1","cancel_order",s,k),
    release:(s,k)=>make("coin-wallet-operation-receipt/v1","release_coin_hold",s,k),
    capture:(s,k)=>make("coin-wallet-operation-receipt/v1","capture_coin_hold",s,k),
  };
}
function keysFor(k){
  if(!Array.isArray(k?.read)||k.read.length<1||k.read.length>8||!k.read.includes(k.write)||
     new Set(k.read).size!==k.read.length||k.read.some(x=>typeof x!=="string"||!/^hmac-sha256:v1:[A-Za-z0-9._-]{1,32}:[a-f0-9]{64}$/.test(x)))
    throw new Error("lifecycle_codec_invalid");
  return JSON.stringify(k.read);
}
async function lookup(db,type,domain,actor,keys){
  const table=domain==="wallet"?"platform_coin_operation_receipts":"platform_coin_commerce_operation_receipts";
  const {results}=await db.prepare(`SELECT * FROM ${table} WHERE actor_scope=? AND operation_type=?
    AND idempotency_key_digest IN (SELECT value FROM json_each(?)) LIMIT 2`).bind(actor,type,keys).all();
  if(results.length>1)throw new Error("lifecycle_reconciliation_required");
  return results[0]??null;
}
const stampEvent=(s,{event,orderRef,kind,actorType,actorRef,at,safe=null})=>
  s(`INSERT INTO platform_coin_commerce_order_events(event_ref,order_ref,event_type,safe_code,actor_type,actor_ref,occurred_at)
    VALUES(?,?,?,?,?,?,?)`,event,orderRef,kind,safe,actorType,actorRef,at);

export async function claimPlan50DueIsolated({db,epoch,limit=8}){
  await isolated(db,epoch);
  if(!Number.isInteger(limit)||limit<1||limit>20)throw new Error("claim_limit_invalid");
  const {results}=await db.prepare(`SELECT o.order_ref,o.account_id,o.quote_ref ${root.replace(
    "WHERE o.order_ref=? AND o.offer_version_ref=?",
    `WHERE o.offer_version_ref=? AND o.offer_snapshot_json=? AND o.payment_status='held'
      AND h.status='active' AND w.status='active' AND o.cancel_until<=${utc} AND h.expires_at>${utc}`)}
    ORDER BY o.cancel_until,o.order_ref LIMIT ?`).bind(PLAN50_ID,snapshot,limit).all();
  const f=createEpochFencedD1(db,epoch), s=(sql,...args)=>f.prepare(sql).bind(...args);
  const claimed=[];
  for(const x of results){
    let g;
    try {g=await readPlan50RenewalGuard(db,{accountId:x.account_id,quoteRef:x.quote_ref,offerVersionRef:PLAN50_ID});}
    catch(e){if(e.message==="plan50_renewal_not_qualified")continue;throw e;}
    const event=newRef("event");
    try{
      await f.batch([
        s(`INSERT INTO platform_coin_commerce_order_events(event_ref,order_ref,event_type,actor_type,actor_ref,occurred_at)
          SELECT ?,o.order_ref,'capture_claimed','commerce_system','coin_commerce_capture',${utc} ${root}
          AND o.offer_snapshot_json=? AND o.payment_status='held' AND h.status='active' AND w.status='active'
          AND o.cancel_until<=${utc} AND h.expires_at>${utc} AND (${g.sql})
          AND EXISTS(SELECT 1 FROM checkout_candidate_marker WHERE singleton=1 AND mode='synthetic_only')`,
          event,x.order_ref,PLAN50_ID,snapshot,...g.args),
        s(`UPDATE platform_coin_commerce_orders SET payment_status='capture_pending',updated_at=${utc}
          WHERE order_ref=? AND payment_status='held' AND EXISTS(SELECT 1 FROM platform_coin_commerce_order_events
            WHERE event_ref=? AND order_ref=?)`,x.order_ref,event,x.order_ref),
      ]);
    }catch(e){
      // One submission only; uncertain storage errors are reported unless the exact event landed.
      if(!await db.prepare("SELECT 1 FROM platform_coin_commerce_order_events WHERE event_ref=? AND order_ref=?")
        .bind(event,x.order_ref).first())throw e;
    }
    if(await db.prepare("SELECT 1 FROM platform_coin_commerce_order_events WHERE event_ref=? AND order_ref=?")
      .bind(event,x.order_ref).first())claimed.push(x.order_ref);
  }
  return claimed;
}
export async function cancelPlan50Isolated({request,env,epoch,orderRef,receiptCodec}){
  const db=env.CONTROL_DB;
  await isolated(db,epoch);
  if(request.method!=="POST"||!refOk(orderRef))throw new Error("cancel_contract_invalid");
  const raw=request.headers.get("idempotency-key");
  if(!raw||!/^[A-Za-z0-9._:-]{1,128}$/.test(raw))throw new Error("invalid_idempotency_key");
  const session=await resolvePortalSession(request,env,{includeBindingId:true});
  if(!session?.bindingId)throw new Error("checkout_session_required");
  return releasePlan50({db,epoch,orderRef,receiptCodec,cancel:{session,raw}});
}
export async function recoverExpiredPlan50Isolated({db,epoch,orderRef,receiptCodec}){
  await isolated(db,epoch);
  if(!refOk(orderRef))throw new Error("recovery_contract_invalid");
  return releasePlan50({db,epoch,orderRef,receiptCodec,cancel:null});
}

async function releasePlan50({db,epoch,orderRef,receiptCodec,cancel}){
  const q=(sql,...a)=>db.prepare(sql).bind(...a);
  const r=await q(`SELECT ${fields},${vector} AS observation,${utc} AS utc ${root}`,orderRef,PLAN50_ID).first();
  if(!r || r.offer_snapshot_json!==snapshot||r.amount_units!==PLAN50.baseCoinUnits||
      (cancel&&r.account_id!==cancel.session.actor.accountRef))throw new Error("lifecycle_scope_denied");
  const at=r.utc, user=Boolean(cancel), scope=(user?"portal:":"commerce:")+r.account_id;
  const identArgs=user?[cancel.session.bindingId,r.account_id,cancel.session.actor.subjectRef,cancel.session.actor.expiresAtMs]:[];
  const refs=deriveCommerceOperationRefs(orderRef);
  const release=await receiptCodec.release(scope,user?refs.releaseOperationRef:refs.recoveryOperationRef);
  const rkeys=keysFor(release);
  const intent=user?await receiptCodec.cancel(scope,cancel.raw):await receiptCodec.capture(scope,refs.captureOperationRef);
  const ikeys=keysFor(intent);
  const digest=canonicalWalletRequestDigest("release_coin_hold",{holdRef:r.hold_ref});
  const intentDigest=user?canonicalCommerceRequestDigest("cancel_order",{accountId:r.account_id,orderRef}):
    canonicalWalletRequestDigest("capture_coin_hold",{holdRef:r.hold_ref});
  const outcome=user?"cancelled":"reconciliation_required";
  const readback=async()=>{
    if(user&&!await q("SELECT 1 WHERE "+identity,...identArgs).first())throw new Error("checkout_identity_changed");
    const p=await lookup(db,user?"cancel_order":"capture_coin_hold",user?"commerce":"wallet",scope,ikeys);
    if(!p)return null;
    if(p.request_digest!==intentDigest)throw new Error("idempotency_key_reused");
    const rel=await lookup(db,"release_coin_hold","wallet",scope,rkeys);
    const fresh=await q(`SELECT o.payment_status,h.status AS hold_status ${root}`,orderRef,PLAN50_ID).first();
    if(!rel||rel.request_digest!==digest||rel.result_ref!==r.hold_ref||rel.wallet_ref!==r.wallet_ref||
       rel.status!=="succeeded"||rel.safe_result_code!=="released"||fresh?.payment_status!==outcome||fresh.hold_status!=="released"||
       (user?(p.status!=="succeeded"||p.account_id!==r.account_id||p.result_ref!==orderRef):
        (p.status!=="failed"||p.safe_result_code!=="hold_expired"||p.wallet_ref!==r.wallet_ref))) {
      throw new Error("lifecycle_reconciliation_required");
    }
    return {orderRef,status:outcome,replayed:true};
  };
  const old=await readback();
  if(old)return old;
  if(r.hold_status!=="active"||r.wallet_status!=="active"||!Number.isSafeInteger(r.version)||
    r.version<0||r.version>=Number.MAX_SAFE_INTEGER)throw new Error("lifecycle_scope_denied");
  if(user?(r.payment_status!=="held"||at>=r.cancel_until):
      (!["held","capture_pending"].includes(r.payment_status)||at<r.expires_at||at<r.cancel_until))throw new Error(user?"cancel_window_closed":"recovery_not_due");

  const observed=(await q(`SELECT (${ids}) AS value`,r.wallet_ref,r.hold_ref).first()).value;
  const rows=JSON.parse(observed);
  if(!rows.length||rows.length>64)throw new Error("release_allocations_invalid");
  let total=0;const sums=new Map();
  const transfers=rows.map((row,i)=>{
    const [,sequence,units,lot,coin,available,held,expired,expires,sourceType,sourceRef]=row;
    const due=coin==="bonus_coins"&&expires!==null&&expires<=at;
    if(sequence!==i+1||![units,available,held,expired].every(Number.isSafeInteger)||units<=0||held<units||
      !Number.isSafeInteger((due?expired:available)+units))throw new Error("release_allocations_invalid");
    total+=units;sums.set(coin,(sums.get(coin)??0)+units);
    return {lot,units,nextHeld:held-units,nextAvailable:available+(due?0:units),
      nextExpired:expired+(due?units:0),op:due?"held_to_expired":"held_to_available",sourceType,sourceRef};
  });
  if(total!==r.amount_units||JSON.stringify(["bonus_coins","paid_coins","reward_coins"].filter(c=>sums.has(c))
    .map(coinType=>({coinType,amountUnits:sums.get(coinType)})))!==r.allocation_snapshot_json)throw new Error("release_allocations_invalid");
  const f=createEpochFencedD1(db,epoch),s=(sql,...args)=>f.prepare(sql).bind(...args);
  const op=newRef("walletop"), int=newRef(user?"commerceop":"walletop");
  const conditional=user?`o.cancel_until>${utc}`:`h.expires_at<=${utc} AND o.cancel_until<=${utc}`;
  const intentTable=user?"platform_coin_commerce_operation_receipts":"platform_coin_operation_receipts";
  const intentType=user?"cancel_order":"capture_coin_hold";
  const actorType=user?"portal_user":"commerce_system", actorRef=user?r.account_id:"coin_commerce_recovery";
  try{
    await f.batch([
      s(`INSERT INTO platform_coin_operation_receipts(operation_ref,wallet_ref,actor_scope,operation_type,
        idempotency_key_digest,request_digest,status,created_at)
        SELECT ?,?,?,'release_coin_hold',?,CASE WHEN
        EXISTS(SELECT 1 ${root} AND ${vector}=? AND ${conditional})
        AND NOT EXISTS(SELECT 1 FROM platform_coin_commerce_fulfillment_commands WHERE order_ref=?)
        AND (${ids})=? AND (SELECT count(*) FROM platform_coin_hold_allocations WHERE hold_ref=?)=?
        AND EXISTS(SELECT 1 FROM checkout_candidate_marker WHERE singleton=1 AND mode='synthetic_only')
        AND (${user?identity:"1"})
        AND NOT EXISTS(SELECT 1 FROM platform_coin_lots l JOIN platform_coin_hold_allocations p
          ON p.lot_ref=l.lot_ref AND p.hold_ref=?
          WHERE l.coin_type='bonus_coins' AND l.expires_at>? AND l.expires_at<=${utc})
        AND NOT EXISTS(SELECT 1 FROM ${intentTable} WHERE actor_scope=? AND operation_type=?
          AND idempotency_key_digest IN (SELECT value FROM json_each(?)))
        AND NOT EXISTS(SELECT 1 FROM platform_coin_operation_receipts WHERE actor_scope=?
          AND operation_type='release_coin_hold' AND idempotency_key_digest IN (SELECT value FROM json_each(?)))
        THEN ? ELSE NULL END,'started',?`,
        op,r.wallet_ref,scope,release.write,orderRef,PLAN50_ID,r.observation,orderRef,r.wallet_ref,r.hold_ref,observed,
        r.hold_ref,rows.length,...identArgs,r.hold_ref,at,scope,intentType,ikeys,scope,rkeys,digest,at),
      user?s(`INSERT INTO platform_coin_commerce_operation_receipts(operation_ref,account_id,actor_scope,operation_type,
        idempotency_key_digest,request_digest,status,created_at) VALUES(?,?,?,'cancel_order',?,?,'started',?)`,
        int,r.account_id,scope,intent.write,intentDigest,at):
        s(`INSERT INTO platform_coin_operation_receipts(operation_ref,wallet_ref,actor_scope,operation_type,
          idempotency_key_digest,request_digest,status,created_at) VALUES(?,?,?,'capture_coin_hold',?,?,'started',?)`,
          int,r.wallet_ref,scope,intent.write,intentDigest,at),
      ...transfers.flatMap(x=>[
        s("UPDATE platform_coin_lots SET available_units=?,held_units=?,expired_units=?,updated_at=? WHERE lot_ref=?",
          x.nextAvailable,x.nextHeld,x.nextExpired,at,x.lot),
        s(`INSERT INTO platform_coin_ledger_entries(entry_ref,operation_ref,wallet_ref,lot_ref,operation,amount_units,
          hold_ref,order_ref,source_type,source_ref,actor_type,actor_ref,previous_wallet_version,
          resulting_wallet_version,resulting_wallet_status,occurred_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,'active',?)`,
          newRef("ledger"),op,r.wallet_ref,x.lot,x.op,x.units,r.hold_ref,orderRef,x.sourceType,x.sourceRef,
          actorType,actorRef,r.version,r.version+1,at),
      ]),
      s("UPDATE platform_coin_wallets SET version=?,updated_at=? WHERE wallet_ref=?",r.version+1,at,r.wallet_ref),
      s("UPDATE platform_coin_holds SET status='released',updated_at=? WHERE hold_ref=?",at,r.hold_ref),
      s(`UPDATE platform_coin_operation_receipts SET status='succeeded',previous_wallet_version=?,
        resulting_wallet_version=?,resulting_wallet_status='active',result_ref=?,safe_result_code='released',
        completed_at=? WHERE operation_ref=?`,r.version,r.version+1,r.hold_ref,at,op),
      ...(!user&&r.payment_status==="held"?[s("UPDATE platform_coin_commerce_orders SET payment_status='capture_pending',updated_at=? WHERE order_ref=?",at,orderRef)]:[]),
      s("UPDATE platform_coin_commerce_orders SET payment_status=?,updated_at=? WHERE order_ref=?",outcome,at,orderRef),
      stampEvent(s,{event:newRef("event"),orderRef,kind:user?safeCodes.cancel:safeCodes.recover,
        actorType,actorRef,at,safe:user?null:"reconciliation_required"}),
      user?s(`UPDATE platform_coin_commerce_operation_receipts SET status='succeeded',result_ref=?,completed_at=? WHERE operation_ref=?`,
        orderRef,at,int):
        s(`UPDATE platform_coin_operation_receipts SET status='failed',previous_wallet_version=?,resulting_wallet_version=?,
          resulting_wallet_status='active',safe_result_code='hold_expired',completed_at=? WHERE operation_ref=?`,r.version,r.version,at,int),
    ]);
  }catch(e){
    const result=await readback();
    if(result)return result;
    if(e?.name==="WriterAuthorityError")throw e;
    throw new Error("lifecycle_not_confirmed");
  }
  return {orderRef,status:outcome,replayed:false};
}

// One bounded scheduler tick, with no timer, HTTP route or BWH consumer installed.
export async function runPlan50LifecycleTick({db,epoch,receiptCodec,limit=8}){
  const claimed=await claimPlan50DueIsolated({db,epoch,limit});
  const {results}=await db.prepare(`SELECT o.order_ref,h.expires_at<=${utc} AS expired ${root.replace(
    "WHERE o.order_ref=? AND o.offer_version_ref=?",
    `WHERE o.offer_version_ref=? AND o.offer_snapshot_json=? AND (o.payment_status='capture_pending' OR (o.payment_status='held' AND h.expires_at<=${utc} AND o.cancel_until<=${utc}))`)}
    ORDER BY o.cancel_until,o.order_ref LIMIT ?`).bind(PLAN50_ID,snapshot,limit).all();
  const outcomes=[];
  for(const {order_ref:orderRef,expired} of results){
    try {
      outcomes.push(expired===1?await recoverExpiredPlan50Isolated({db,epoch,orderRef,receiptCodec}):
        await capturePlan50ClaimedIsolated({db,epoch,orderRef,receiptCodec}));
    }catch(e){outcomes.push({orderRef,status:"pending_review",code:e.code??e.message});}
  }
  return {claimed,outcomes};
}
