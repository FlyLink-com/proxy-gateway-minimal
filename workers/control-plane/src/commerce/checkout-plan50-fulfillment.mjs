// Local integration candidate. No route, timer, network transport or live binding.
import {createHash} from "node:crypto";
import {createEpochFencedD1} from "../epoch-fenced-d1.mjs";
const leaseHash=t=>createHash("sha256").update(t).digest("hex");
import {WriterAuthorityRepository,WriterAuthorityError} from "../writer-authority.mjs";
import {deriveCommerceOperationRefs} from "../../../../server/services/platform/coin-commerce-domain.mjs";
import {PLAN50,PLAN50_ID} from "./checkout-plan50-scope.mjs";

export const PLAN50_PAYLOAD=JSON.stringify({offerVersionRef:PLAN50_ID,delivery:PLAN50.delivery});
const orders="platform_coin_commerce_orders";
const commands="platform_coin_commerce_fulfillment_commands";
const receipts="platform_coin_commerce_fulfillment_receipts";
const events="platform_coin_commerce_order_events";
const supplements="checkout_plan50_receipt_supplements";
const supplementActor="coin_commerce_reconciliation";
const exhaustion="fulfillment_attempt_limit", maxAttempts=5;
const clock="strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const scope=`AND payload_json=?
  AND EXISTS(SELECT 1 FROM checkout_candidate_marker WHERE singleton=1 AND mode='synthetic_only')
  AND EXISTS(SELECT 1 FROM ${orders} o JOIN platform_coin_holds h ON h.hold_ref=o.hold_ref
    JOIN platform_coin_wallets w ON w.wallet_ref=h.wallet_ref AND w.account_id=o.account_id
    JOIN platform_accounts a ON a.id=o.account_id AND a.status='active'
    WHERE o.order_ref=c.order_ref AND o.account_id=c.account_id AND o.payment_status='captured'
      AND h.status='captured' AND h.purpose='product_purchase' AND h.purpose_ref=o.order_ref
      AND o.amount_units=? AND h.amount_units=o.amount_units AND o.offer_version_ref=?
      AND o.offer_snapshot_json=?
      AND (SELECT count(*) FROM ${events} e WHERE e.order_ref=o.order_ref AND e.event_type='payment_captured')=1)`;
const scopeArgs=[PLAN50_PAYLOAD,PLAN50.baseCoinUnits,PLAN50_ID,JSON.stringify(PLAN50)];
const leaseWhere=`c.command_ref=? AND c.order_ref=? AND c.account_id=? AND c.status='processing'
  AND c.lease_token_hash=? AND c.lease_generation=? AND c.lease_until>${clock} ${scope}`;
const ref=p=>p+"_"+crypto.randomUUID().replaceAll("-","");
const permits="checkout_plan50_permits";
const resourceMatch=`FROM checkout_plan50_order_resources b
  JOIN checkout_fixture_legacy_mode m ON m.account_id=b.account_id AND m.entitlement_id=b.entitlement_id
  JOIN platform_entitlements e ON e.id=b.entitlement_id AND e.account_id=b.account_id
  WHERE b.order_ref=c.order_ref AND b.account_id=c.account_id AND m.mode='legacy'
    AND m.version=b.projection_version AND e.status='active' AND e.plan=?
    AND e.valid_from=b.valid_from AND e.valid_until=b.valid_until`;
const requestRefFormat=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const digestFormat=/^[0-9a-f]{64}$/;

// Called only after the authenticated receiver verifies its own request signature.
export async function consumePlan50PermitIsolated({db,requestId,mac}) {
  if(typeof requestId!=="string"||!requestRefFormat.test(requestId)||typeof mac!=="string"||!digestFormat.test(mac))return false;
  const row=await db.prepare(`SELECT epoch FROM ${permits} WHERE request_id=? AND envelope_digest=?
    AND consumed_at IS NULL AND expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now','+0 seconds')`).bind(requestId,mac).first();
  if(!row)return false;
  try{
    const f=createEpochFencedD1(db,row.epoch);
    const result=await f.prepare(`UPDATE ${permits} AS p SET consumed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now','+0 seconds')
      WHERE request_id=? AND envelope_digest=? AND epoch=? AND consumed_at IS NULL AND expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now','+0 seconds')
      AND EXISTS(SELECT 1 FROM ${commands} c
        JOIN checkout_fixture_legacy_mode m ON m.account_id=c.account_id AND m.mode='legacy'
        JOIN platform_entitlements e ON e.id=m.entitlement_id AND e.account_id=m.account_id
        WHERE c.command_ref=p.command_ref AND c.order_ref=p.order_ref AND c.account_id=p.account_id
          AND c.status='processing' AND c.lease_until>${clock} AND c.lease_generation=p.generation
          AND e.id=p.entitlement_id AND e.plan=? AND e.status='active' AND m.version=p.projection_version
          AND EXISTS(SELECT 1 ${resourceMatch} AND b.entitlement_id=p.entitlement_id AND b.projection_version=p.projection_version)
          ${scope})
      RETURNING request_id`).bind(requestId,mac,row.epoch,PLAN50_ID,PLAN50_ID,...scopeArgs).run();
    return result.results?.length===1;
  }catch(e){if(e instanceof WriterAuthorityError||String(e?.message).includes("plan50_permits_stopped"))return false;throw e;}
}

export async function plan50EffectRef(commandRef) {
  const raw=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(
    "GCCWEBOS:COIN_COMMERCE_SUBSCRIPTION_FULFILLMENT:v1\0"+commandRef));
  return "effect_coin_commerce_"+Array.from(new Uint8Array(raw),b=>b.toString(16).padStart(2,"0")).join("");
}

async function assertIsolated(db) {
  const marker=await db.prepare("SELECT mode FROM checkout_candidate_marker WHERE singleton=1").first().catch(()=>null);
  if(marker?.mode!=="synthetic_only")throw new Error("checkout_isolation_required");
}

// A single D1 snapshot feeds all candidate readers. Payment and historical
// command state remain distinct from effective fulfillment.
const statusFields=`c.order_ref,c.command_ref,c.status,c.attempt_count AS attempts,
    c.safe_failure_code AS reason,c.updated_at AS queued_at,p.receipt_ref AS supplement_ref,
    p.effect_ref AS supplement_effect,p.event_ref AS supplement_event,p.order_ref AS supplement_order,
    (SELECT count(*) FROM ${receipts} r WHERE r.command_ref=c.command_ref) AS canonical_count,
    (SELECT r.effect_ref FROM ${receipts} r WHERE r.command_ref=c.command_ref
      AND r.status='delivered' AND r.safe_code IS NULL LIMIT 1) AS canonical_effect,
    (SELECT count(*) FROM ${events} y WHERE y.order_ref=c.order_ref AND y.event_type='fulfillment_delivered') AS delivery_count,
    (SELECT count(*) FROM ${events} y WHERE y.order_ref=c.order_ref AND y.event_type='reconciliation_required') AS queue_count,
    (SELECT count(*) FROM ${events} y WHERE y.order_ref=c.order_ref AND y.event_type='reconciliation_required'
      AND y.safe_code='fulfillment_attempt_limit') AS queue_match,
    EXISTS(SELECT 1 FROM ${events} y WHERE y.order_ref=c.order_ref AND y.event_ref=p.event_ref AND y.occurred_at=p.recorded_at
      AND y.event_type='fulfillment_delivered' AND y.actor_type='commerce_system'
      AND y.actor_ref='coin_commerce_reconciliation') AS supplement_link,
    (c.lease_generation=c.attempt_count AND c.lease_token_hash IS NULL AND c.lease_until IS NULL) AS no_lease
    FROM ${commands} c LEFT JOIN ${supplements} p ON p.command_ref=c.command_ref`;

async function classifyFulfillment(row) {
  if(!row)return {status:"not_found"};
  const {order_ref:orderRef,command_ref:commandRef,status:commandStatus}=row;
  const base={orderRef,commandRef,commandStatus,paymentStatus:"captured"};
  if(deriveCommerceOperationRefs(orderRef).commandRef!==commandRef)return {...base,status:"evidence_conflict"};
  const effectRef=await plan50EffectRef(commandRef),suffix=effectRef.slice(-64);
  const exhausted=row.attempts===maxAttempts&&row.no_lease===1&&row.reason===exhaustion&&row.queue_count===1&&row.queue_match===1;
  if(row.supplement_ref!==null){
    if(commandStatus==="failed"&&exhausted&&row.supplement_order===orderRef&&row.canonical_count===0&&
      row.supplement_ref==="receipt_supplement_"+suffix&&row.supplement_event==="event_supplement_"+suffix&&
      row.supplement_effect===effectRef&&row.supplement_link===1&&row.delivery_count===1)
      return {...base,status:"delivered",source:"supplement",effectRef};
    return {...base,status:"evidence_conflict"};
  }
  if(commandStatus==="delivered"||row.canonical_count||row.delivery_count){
    if(commandStatus==="delivered"&&row.no_lease===1&&row.canonical_count===1&&row.canonical_effect===effectRef&&row.delivery_count===1)
      return {...base,status:"delivered",source:"canonical",effectRef};
    return {...base,status:"evidence_conflict"};
  }
  if(commandStatus==="failed"&&row.reason===exhaustion)
    return {...base,status:exhausted?"reconciliation_required":"evidence_conflict"};
  return {...base,status:commandStatus};
}

async function readStatus(db,orderRef) {
  return classifyFulfillment(await db.prepare(`SELECT ${statusFields} WHERE c.order_ref=? ${scope}`)
    .bind(orderRef,...scopeArgs).first());
}

export async function readPlan50FulfillmentStatusIsolated({db,orderRef}){
  await assertIsolated(db);
  if(typeof orderRef!=="string"||!/^[a-z][a-z0-9_]{2,95}$/.test(orderRef))throw new Error("reconciliation_query_invalid");
  return readStatus(db,orderRef);
}

// Internal read-only operator list. Malformed supplements must remain visible.
export async function listPlan50ReconciliationIsolated({db,limit=50,after=""}) {
  await assertIsolated(db);
  if(!Number.isSafeInteger(limit)||limit<1||limit>100||
      typeof after!=="string"||(after!==""&&!/^[a-z][a-z0-9_]{2,95}$/.test(after)))
    throw new Error("reconciliation_query_invalid");
  const items=[];
  let cursor=after;
  while(items.length<limit){
    const {results}=await db.prepare(`SELECT ${statusFields}
      WHERE c.status='failed' AND c.safe_failure_code=? AND c.order_ref>? ${scope}
      ORDER BY c.order_ref LIMIT 100`).bind(exhaustion,cursor,...scopeArgs).all();
    for(const row of results){
      const result=await classifyFulfillment(row);
      if(result.status==="delivered")continue;
      items.push({order_ref:row.order_ref,command_ref:row.command_ref,attempts:row.attempts,
        reason:row.reason,queued_at:row.queued_at,status:result.status});
      if(items.length===limit)return items;
    }
    if(results.length<100)break;
    cursor=results[results.length-1].order_ref;
  }
  return items;
}

const queueJoin=`FROM ${commands} c
    JOIN checkout_fixture_legacy_mode m ON m.account_id=c.account_id AND m.mode='legacy'
    JOIN platform_entitlements e ON e.id=m.entitlement_id AND e.account_id=m.account_id
    JOIN checkout_plan50_order_resources b ON b.order_ref=c.order_ref AND b.account_id=c.account_id
      AND b.entitlement_id=e.id AND b.projection_version=m.version
      AND b.valid_from=e.valid_from AND b.valid_until=e.valid_until
    JOIN ${events} x ON x.order_ref=c.order_ref AND x.event_type='reconciliation_required' AND x.safe_code=?
    WHERE c.order_ref=? AND c.command_ref=? AND c.status='failed' AND c.safe_failure_code=?
      AND c.attempt_count=${maxAttempts} AND c.lease_generation=c.attempt_count
      AND c.lease_token_hash IS NULL AND c.lease_until IS NULL
      AND e.status='active' AND e.plan=? ${scope}
      AND (SELECT count(*) FROM ${events} y WHERE y.order_ref=c.order_ref AND y.event_type='reconciliation_required')=1
      AND NOT EXISTS(SELECT 1 FROM ${receipts} r WHERE r.command_ref=c.command_ref)
      AND NOT EXISTS(SELECT 1 FROM ${events} y WHERE y.order_ref=c.order_ref AND y.event_type='fulfillment_delivered')
      AND NOT EXISTS(SELECT 1 FROM ${supplements} z WHERE z.command_ref=c.command_ref)`;
const queueArgs=(orderRef,commandRef)=>[exhaustion,orderRef,commandRef,exhaustion,PLAN50_ID,...scopeArgs];
const observation="json_array(c.account_id,e.id,m.version,c.updated_at,c.lease_generation,x.event_ref)";
function readQueued(db,orderRef,commandRef) {
  return db.prepare(`SELECT c.account_id,e.id AS entitlement_id,${observation} AS observed ${queueJoin}`)
    .bind(...queueArgs(orderRef,commandRef)).first();
}

// Operator-only synthetic candidate: lookup cannot mark delivered, retry, or refund.
export async function inspectPlan50ReconciliationIsolated({db,orderRef,bwh}) {
  await assertIsolated(db);
  if(!/^[a-z][a-z0-9_]{2,95}$/.test(orderRef)||typeof bwh?.inspect!=="function")
    throw new Error("reconciliation_query_invalid");
  const {commandRef}=deriveCommerceOperationRefs(orderRef);
  const selected=await readQueued(db,orderRef,commandRef);
  if(!selected)return {orderRef,status:(await readStatus(db,orderRef)).status==="evidence_conflict"?"evidence_conflict":"not_queued"};
  return readBoundEvidence({selected,orderRef,commandRef,bwh});
}

async function readBoundEvidence({selected,orderRef,commandRef,bwh}) {
  const unknown={orderRef,commandRef,status:"unknown"};
  try{
    const proof=await bwh.inspect({orderRef,commandRef,accountId:selected.account_id,entitlementId:selected.entitlement_id});
    if(proof?.orderRef!==orderRef||proof.commandRef!==commandRef)return unknown;
    if(proof.status==="no_recorded_effect"&&proof.effectRef===undefined)return {...unknown,status:proof.status};
    if(["confirmed_effect","partial_effect"].includes(proof.status)&&proof.effectRef===await plan50EffectRef(commandRef))
      return {...unknown,status:proof.status,effectRef:proof.effectRef};
    return unknown;
  }catch{return unknown;}
}

async function readSupplement(db,{orderRef,commandRef,effectRef}) {
  const row=await readStatus(db,orderRef);
  return row.status==="delivered"&&row.source==="supplement"&&row.commandRef===commandRef&&row.effectRef===effectRef;
}

// Internal action; no public route or scheduler. The only BWH call is evidence inspection.
export async function supplementPlan50ReceiptIsolated({db,epoch,orderRef,bwh}) {
  await assertIsolated(db);
  if(!/^[a-z][a-z0-9_]{2,95}$/.test(orderRef)||typeof bwh?.inspect!=="function")throw new Error("reconciliation_query_invalid");
  const authority=new WriterAuthorityRepository(db);
  await authority.assertWritable(epoch);
  const {commandRef}=deriveCommerceOperationRefs(orderRef),effectRef=await plan50EffectRef(commandRef);
  const suffix=effectRef.slice(-64), receiptRef="receipt_supplement_"+suffix,eventRef="event_supplement_"+suffix;
  const f=createEpochFencedD1(db,epoch),s=(sql,...args)=>f.prepare(sql).bind(...args);
  const readback=()=>readSupplement(db,{orderRef,commandRef,effectRef});
  const done=replayed=>({orderRef,commandRef,status:"receipt_supplemented",replayed});
  if(await readback())return done(true);
  const selected=await readQueued(db,orderRef,commandRef);
  if(!selected){
    const state=await readStatus(db,orderRef);
    if(state.status==="delivered"&&state.source==="supplement")return done(true);
    return {orderRef,status:state.status==="evidence_conflict"?"evidence_conflict":"not_queued"};
  }
  // Use D1's clock for a fresh-observation interval; the transport also
  // authenticates the actual request and forbids replayed HTTP responses.
  const {at}=await s("SELECT julianday('now') AS at").first();
  const proof=await readBoundEvidence({selected,orderRef,commandRef,bwh});
  if(proof.status!=="confirmed_effect")return {orderRef,status:"reconciliation_required",evidence:proof.status};
  try{
    await f.batch([
      s(`INSERT INTO ${supplements}(receipt_ref,command_ref,order_ref,effect_ref,event_ref,writer_epoch,recorded_at)
        VALUES(?,CASE WHEN EXISTS(SELECT 1 ${queueJoin} AND ${observation}=?)
          AND (julianday('now')-?) BETWEEN 0 AND (6.0/86400)
          THEN ? ELSE NULL END,?,?,?,?,${clock})`,
        receiptRef,...queueArgs(orderRef,commandRef),selected.observed,at,commandRef,orderRef,effectRef,eventRef,epoch),
      s(`INSERT INTO ${events}(event_ref,order_ref,event_type,actor_type,actor_ref,occurred_at)
        VALUES(?,?,'fulfillment_delivered','commerce_system',?,(SELECT recorded_at FROM ${supplements} WHERE receipt_ref=?))`,
        eventRef,orderRef,supplementActor,receiptRef),
    ]);
  }catch(e){
    if(e instanceof WriterAuthorityError)throw e;
    if(await readback())return done(true);
    throw new Error("receipt_supplement_unconfirmed");
  }
  if(!await readback())throw new Error("receipt_supplement_unconfirmed");
  return done(false);
}

export async function dispatchPlan50FulfillmentIsolated({db,epoch,orderRef,bwh}) {
  if(!/^[a-z][a-z0-9_]{2,95}$/.test(orderRef)||(typeof bwh?.execute!=="function"&&typeof bwh?.executeScoped!=="function"&&typeof bwh?.executeDurable!=="function"))
    throw new Error("fulfillment_contract_invalid");
  await assertIsolated(db);
  const authority=new WriterAuthorityRepository(db);
  await authority.assertWritable(epoch);
  const {commandRef}=deriveCommerceOperationRefs(orderRef);
  const effectRef=await plan50EffectRef(commandRef);
  const f=createEpochFencedD1(db,epoch), s=(sql,...args)=>f.prepare(sql).bind(...args);
  const readDelivered=async()=>{
    const row=await readStatus(db,orderRef);
    if(row.status==="evidence_conflict")throw new Error("fulfillment_reconciliation_required");
    return row.status==="delivered";
  };
  const delivered=replayed=>({orderRef,commandRef,status:"delivered",replayed});
  if(await readDelivered())return delivered(true);
  const leaseToken=crypto.randomUUID().replaceAll("-","")+crypto.randomUUID().replaceAll("-","");
  const claimed=await s(`UPDATE ${commands} AS c SET status='processing',attempt_count=attempt_count+1,
    lease_generation=lease_generation+1,lease_token_hash=?,lease_until=strftime('%Y-%m-%dT%H:%M:%fZ',${clock},'+60 seconds'),updated_at=${clock}
    WHERE c.command_ref=? AND c.order_ref=? ${scope}
      AND NOT EXISTS(SELECT 1 FROM ${receipts} r WHERE r.command_ref=c.command_ref)
      AND NOT EXISTS(SELECT 1 FROM ${events} e WHERE e.order_ref=c.order_ref AND e.event_type='fulfillment_delivered')
      AND ((status='pending' AND attempt_count=0 AND lease_generation=0) OR (status='processing' AND lease_until<=${clock}))
      AND lease_generation=attempt_count AND attempt_count<${maxAttempts}
      AND NOT EXISTS(SELECT 1 FROM checkout_plan50_handoffs WHERE epoch=?)
    RETURNING account_id,lease_generation`,leaseHash(leaseToken),commandRef,orderRef,...scopeArgs,epoch).run();
  const claim=claimed.results?.[0];
  if(!claim){
    if(await readDelivered())return delivered(true);
    const exhausted=async()=>!!await s(`SELECT 1 FROM ${commands} c
      WHERE c.order_ref=? AND c.command_ref=? AND c.status='failed' AND c.safe_failure_code=? ${scope}
        AND (SELECT count(*) FROM ${events} e WHERE e.order_ref=c.order_ref
          AND e.event_type='reconciliation_required' AND e.safe_code=?)=1
        AND NOT EXISTS(SELECT 1 FROM ${receipts} r WHERE r.command_ref=c.command_ref)`,
      orderRef,commandRef,exhaustion,...scopeArgs,exhaustion).first();
    const queued={orderRef,status:"reconciliation_required",reason:exhaustion};
    if(await exhausted())return queued;
    // No queue writes on ordinary duplicate calls; only an expired final lease can enter.
    if(!await s(`SELECT 1 FROM ${commands} c WHERE c.order_ref=? AND c.command_ref=?
      AND c.status='processing' AND c.attempt_count=${maxAttempts}
      AND c.lease_generation=c.attempt_count AND c.lease_until<=${clock} ${scope}`,
      orderRef,commandRef,...scopeArgs).first())return {orderRef,status:"not_claimed"};
    const event=ref("event");
    try {
      await f.batch([
        s(`INSERT INTO ${events}(event_ref,order_ref,event_type,safe_code,actor_type,actor_ref,occurred_at)
          SELECT ?,c.order_ref,'reconciliation_required',?,'commerce_system','coin_commerce_fulfillment',${clock}
          FROM ${commands} c WHERE c.order_ref=? AND c.command_ref=? AND c.status='processing'
          AND c.attempt_count=${maxAttempts} AND c.lease_generation=c.attempt_count AND c.lease_until<=${clock} ${scope}
          AND NOT EXISTS(SELECT 1 FROM ${receipts} r WHERE r.command_ref=c.command_ref)
          AND NOT EXISTS(SELECT 1 FROM ${events} e WHERE e.order_ref=c.order_ref
            AND e.event_type IN ('reconciliation_required','fulfillment_delivered'))`,
          event,exhaustion,orderRef,commandRef,...scopeArgs),
        s(`UPDATE ${commands} SET status='failed',safe_failure_code=?,lease_token_hash=NULL,lease_until=NULL,updated_at=${clock}
          WHERE command_ref=? AND EXISTS(SELECT 1 FROM ${events} WHERE event_ref=? AND order_ref=?)`,
          exhaustion,commandRef,event,orderRef)
      ]);
    }catch(e){
      if(e instanceof WriterAuthorityError)throw e;
      if(!await exhausted())throw new Error("fulfillment_exhaustion_unconfirmed");
    }
    if(await exhausted())return queued;
    if(await readDelivered())return delivered(true);
    throw new Error("fulfillment_exhaustion_unconfirmed");
  }
  const leaseArgs=[commandRef,orderRef,claim.account_id,leaseHash(leaseToken),claim.lease_generation,...scopeArgs];
  const validateClaim=async()=>{
    await authority.assertWritable(epoch);
    return !!await s(`SELECT 1 FROM ${commands} c WHERE ${leaseWhere}`,...leaseArgs).first();
  };
  const input=Object.freeze({commandRef,orderRef,accountId:claim.account_id,
    offerVersionRef:PLAN50_ID,delivery:Object.freeze({...PLAN50.delivery})});
  let proof;
  const resource=await s(`SELECT b.entitlement_id AS id,b.projection_version AS version,b.valid_until
    FROM ${commands} c JOIN checkout_plan50_order_resources b ON b.order_ref=c.order_ref
    WHERE c.command_ref=? AND c.order_ref=? AND c.account_id=? AND EXISTS(SELECT 1 ${resourceMatch})`,
    commandRef,orderRef,claim.account_id,PLAN50_ID).first();
  if(!resource)return {orderRef,status:"entitlement_reconciliation_required"};
  const completionScope=` AND EXISTS(SELECT 1 ${resourceMatch} AND b.entitlement_id=? AND b.projection_version=?)`;
  const completionArgs=[PLAN50_ID,resource.id,resource.version];
  if(typeof bwh.executeScoped==="function"||typeof bwh.executeDurable==="function"){
    const fence=Object.freeze({epoch,generation:claim.lease_generation,entitlementId:resource.id,
      projectionVersion:resource.version,validUntil:resource.valid_until});
    if(typeof bwh.executeDurable==="function"){
      const register=async({id,mac,until})=>{
        if(typeof id!=="string"||!requestRefFormat.test(id)||typeof mac!=="string"||!digestFormat.test(mac)||
          !Number.isSafeInteger(until)||until<0||until>253402300799999)throw new Error("permit_invalid");
        const expires=new Date(until).toISOString();
        const saved=await s(`INSERT INTO ${permits}(request_id,envelope_digest,command_ref,order_ref,
          account_id,entitlement_id,projection_version,epoch,generation,expires_at)
          SELECT ?,?,c.command_ref,c.order_ref,c.account_id,?,?,?,?,?
          FROM ${commands} c WHERE ${leaseWhere} ${completionScope}
            AND ? > strftime('%Y-%m-%dT%H:%M:%fZ','now','+0 seconds')
            AND ? <= strftime('%Y-%m-%dT%H:%M:%fZ','now','+10 seconds')
            AND EXISTS(SELECT 1 FROM checkout_fixture_legacy_mode m WHERE m.account_id=c.account_id
              AND m.entitlement_id=? AND m.version=?)
          RETURNING request_id`,id,mac,fence.entitlementId,resource.version,epoch,claim.lease_generation,
          expires,...leaseArgs,...completionArgs,expires,expires,fence.entitlementId,resource.version).run();
        if(saved.results?.length!==1)throw new Error("permit_not_registered");
      };
      proof=await bwh.executeDurable(input,fence,register);
    }else{
      proof=await bwh.executeScoped(input,fence,async()=>!!await s(
        `SELECT 1 FROM ${commands} c WHERE ${leaseWhere} ${completionScope}
        AND EXISTS(SELECT 1 FROM platform_writer_authority WHERE singleton=1 AND authority='D1'
          AND phase='D1_ACTIVE' AND epoch=?)`,...leaseArgs,...completionArgs,epoch).first());
    }
    if(proof?.epoch!==fence.epoch||proof.generation!==fence.generation||
      proof.entitlementId!==fence.entitlementId||proof.projectionVersion!==fence.projectionVersion||proof.validUntil!==fence.validUntil)throw new Error("fulfillment_proof_mismatch");
  }else{
    proof=await bwh.execute(input,validateClaim);
  }
  if(proof?.status!=="delivered"||proof.commandRef!==commandRef||proof.orderRef!==orderRef||
      proof.accountId!==claim.account_id||proof.effectRef!==effectRef)
    throw new Error("fulfillment_proof_mismatch");
  try{
    await f.batch([
      s(`INSERT INTO ${receipts}(receipt_ref,command_ref,effect_ref,status,recorded_at)
        VALUES(?,CASE WHEN EXISTS(SELECT 1 FROM ${commands} c WHERE ${leaseWhere} ${completionScope}
          AND NOT EXISTS(SELECT 1 FROM ${receipts} r WHERE r.command_ref=c.command_ref)
          AND NOT EXISTS(SELECT 1 FROM ${events} e WHERE e.order_ref=c.order_ref AND e.event_type='fulfillment_delivered'))
          THEN ? ELSE NULL END,?,'delivered',${clock})`,ref("receipt"),...leaseArgs,...completionArgs,commandRef,effectRef),
      s(`UPDATE ${commands} AS c SET status='delivered',lease_token_hash=NULL,lease_until=NULL,updated_at=${clock} WHERE command_ref=? AND status='processing' AND lease_token_hash=? AND lease_generation=?`,commandRef,leaseHash(leaseToken),claim.lease_generation),
      s(`INSERT INTO ${events}(event_ref,order_ref,event_type,actor_type,actor_ref,occurred_at)
        VALUES(?,?,'fulfillment_delivered','commerce_system','coin_commerce_fulfillment',${clock})`,ref("event"),orderRef),
    ]);
  }catch(error){
    if(error instanceof WriterAuthorityError)throw error;
    // An expired sender must not accept another generation's acknowledgment.
    if(await readDelivered()){
      const row=await s(`SELECT lease_generation FROM ${commands} WHERE command_ref=?`,commandRef).first();
      if(row?.lease_generation===claim.lease_generation)return delivered(true);
    }
    throw new Error("fulfillment_completion_unconfirmed");
  }
  if(!await readDelivered())throw new Error("fulfillment_completion_unconfirmed");
  return delivered(false);
}
