// Synthetic-only capture participant for an already claimed ordinary plan order.
import {createEpochFencedD1} from "../epoch-fenced-d1.mjs";
import {WriterAuthorityRepository,WriterAuthorityError} from "../writer-authority.mjs";
import {deriveCommerceOperationRefs} from "../../../../server/services/platform/coin-commerce-domain.mjs";
import {canonicalWalletRequestDigest} from "../../../../server/services/platform/coin-wallet-domain.mjs";
import {PLAN50,PLAN50_ID,readPlan50RenewalGuard} from "./checkout-plan50-scope.mjs";

const time="strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const ref=p=>p+"_"+crypto.randomUUID().replaceAll("-","");
export const root=`FROM platform_coin_commerce_orders o
  JOIN platform_coin_holds h ON h.hold_ref=o.hold_ref AND h.purpose='product_purchase'
    AND h.purpose_ref=o.order_ref AND h.amount_units=o.amount_units
  JOIN platform_coin_wallets w ON w.wallet_ref=h.wallet_ref AND w.account_id=o.account_id
  JOIN platform_accounts a ON a.id=o.account_id AND a.status='active'
  WHERE o.order_ref=? AND o.offer_version_ref=?`;
export const fields="o.account_id,o.quote_ref,o.payment_status,o.amount_units,o.cancel_until,o.offer_snapshot_json,o.allocation_snapshot_json,h.hold_ref,h.status AS hold_status,h.expires_at,w.wallet_ref,w.version,w.status AS wallet_status";
export const vector="json_array(o.account_id,o.quote_ref,o.payment_status,o.amount_units,o.cancel_until,o.offer_snapshot_json,o.allocation_snapshot_json,h.hold_ref,h.status,h.expires_at,w.wallet_ref,w.version,w.status)";
const lots=`FROM platform_coin_hold_allocations pa
  JOIN platform_coin_lots l ON l.lot_ref=pa.lot_ref AND l.wallet_ref=?
  WHERE pa.hold_ref=?`;
const lotVector="json_array(pa.allocation_ref,pa.allocation_sequence,pa.allocated_units,l.lot_ref,l.coin_type,l.held_units,l.consumed_units,l.source_type,l.source_ref)";
const snapshotQuery=`SELECT coalesce(json_group_array(json(item)),'[]')
  FROM (SELECT ${lotVector} AS item ${lots} ORDER BY pa.allocation_sequence)`;

export async function capturePlan50ClaimedIsolated({db,epoch,orderRef,receiptCodec}) {
  if(!/^[a-z][a-z0-9_]{2,95}$/.test(orderRef)||typeof receiptCodec?.capture!=="function")throw new Error("capture_contract_invalid");
  const marker=await db.prepare("SELECT mode FROM checkout_candidate_marker WHERE singleton=1").first().catch(()=>null);
  if(marker?.mode!=="synthetic_only")throw new Error("checkout_isolation_required");
  await new WriterAuthorityRepository(db).assertWritable(epoch);
  const q=(sql,...args)=>db.prepare(sql).bind(...args);
  const r=await q(`SELECT ${fields}, ${vector} AS observed, ${time} AS utc ${root}`,orderRef,PLAN50_ID).first();
  if(!r||r.offer_snapshot_json!==JSON.stringify(PLAN50)||r.amount_units!==PLAN50.baseCoinUnits)throw new Error("capture_scope_denied");
  const {captureOperationRef,commandRef}=deriveCommerceOperationRefs(orderRef);
  const actor="commerce:"+r.account_id;
  const {write,read}=await receiptCodec.capture(actor,captureOperationRef);
  if(!Array.isArray(read)||!read.includes(write)||read.length>8||new Set(read).size!==read.length)throw new Error("capture_codec_invalid");
  const readKeys=JSON.stringify(read);
  const digest=canonicalWalletRequestDigest("capture_coin_hold",{holdRef:r.hold_ref});
  const payload=JSON.stringify({offerVersionRef:PLAN50_ID,delivery:PLAN50.delivery});
  const readback=async()=>{
    const {results}=await q(`SELECT p.request_digest,p.status,p.result_ref,p.safe_result_code,
      o.payment_status,h.status AS hold_status,c.command_ref,c.payload_json
      FROM platform_coin_operation_receipts p
      JOIN platform_coin_holds h ON h.hold_ref=p.result_ref AND h.wallet_ref=p.wallet_ref
      JOIN platform_coin_commerce_orders o ON o.hold_ref=h.hold_ref
      LEFT JOIN platform_coin_commerce_fulfillment_commands c ON c.order_ref=o.order_ref AND c.account_id=o.account_id
      WHERE p.actor_scope=? AND p.operation_type='capture_coin_hold' AND o.order_ref=?
      AND p.idempotency_key_digest IN (SELECT value FROM json_each(?)) LIMIT 2`,actor,orderRef,readKeys).all();
    if(!results.length)return null;
    const p=results[0];
    if(results.length!==1||p.request_digest!==digest||p.status!=="succeeded"||p.result_ref!==r.hold_ref||
       p.safe_result_code!=="captured"||p.payment_status!=="captured"||p.hold_status!=="captured"||
       p.command_ref!==commandRef||p.payload_json!==payload)throw new Error("capture_reconciliation_required");
    return {orderRef,commandRef,replayed:true};
  };
  const old=await readback();
  if(old)return old;
  if(r.payment_status!=="capture_pending"||r.hold_status!=="active"||r.wallet_status!=="active"||
    r.cancel_until>r.utc||r.expires_at<=r.utc||!Number.isSafeInteger(r.version)||r.version>=Number.MAX_SAFE_INTEGER) {
    throw new Error("capture_not_claimed_or_expired");
  }
  const guard=await readPlan50RenewalGuard(db,{accountId:r.account_id,quoteRef:r.quote_ref,offerVersionRef:PLAN50_ID});
  const {entitlementId,version,validFrom,validUntil}=guard.resource;
  const resourceArgs=[orderRef,r.account_id,entitlementId,version,validFrom,validUntil];
  const pinned=`SELECT 1 FROM checkout_plan50_order_resources WHERE order_ref=? AND account_id=?
    AND entitlement_id=? AND projection_version=? AND valid_from=? AND valid_until=?`;
  if(!await q(pinned,...resourceArgs).first())throw new Error("capture_order_resource_drift");
  const observed=(await q(`SELECT (${snapshotQuery}) AS values_json`,r.wallet_ref,r.hold_ref).first()).values_json;
  const rows=JSON.parse(observed);
  const sums=new Map();let total=0;
  if(!rows.length||rows.length>64)throw new Error("capture_allocations_invalid");
  for(const [i,row] of rows.entries()){
    const [,sequence,units,,type,held,used]=row;
    if(sequence!==i+1||!Number.isSafeInteger(units)||units<=0||!Number.isSafeInteger(held)||
       held<units||!Number.isSafeInteger(used)||!Number.isSafeInteger(used+units))throw new Error("capture_allocations_invalid");
    total+=units;sums.set(type,(sums.get(type)??0)+units);
  }
  if(total!==r.amount_units||JSON.stringify(["bonus_coins","paid_coins","reward_coins"].filter(x=>sums.has(x))
    .map(coinType=>({coinType,amountUnits:sums.get(coinType)})))!==r.allocation_snapshot_json)throw new Error("capture_allocations_invalid");
  const f=createEpochFencedD1(db,epoch), s=(sql,...args)=>f.prepare(sql).bind(...args), at=r.utc, op=ref("walletop");
  try{
    await f.batch([
      s(`INSERT INTO platform_coin_operation_receipts(operation_ref,wallet_ref,actor_scope,operation_type,
        idempotency_key_digest,request_digest,status,created_at)
        SELECT ?,?,?,'capture_coin_hold',?,CASE WHEN
          EXISTS(SELECT 1 ${root} AND ${vector}=? AND h.expires_at>${time} AND o.cancel_until<=${time})
          AND (${snapshotQuery})=? AND (SELECT count(*) FROM platform_coin_hold_allocations WHERE hold_ref=?)=?
          AND (${guard.sql}) AND EXISTS(${pinned})
          AND EXISTS(SELECT 1 FROM checkout_candidate_marker WHERE singleton=1 AND mode='synthetic_only')
          AND NOT EXISTS(SELECT 1 FROM platform_coin_operation_receipts WHERE actor_scope=?
            AND operation_type='capture_coin_hold' AND idempotency_key_digest IN (SELECT value FROM json_each(?)))
          THEN ? ELSE NULL END,'started',?`,
        op,r.wallet_ref,actor,write,orderRef,PLAN50_ID,r.observed,r.wallet_ref,r.hold_ref,observed,
        r.hold_ref,rows.length,...guard.args,...resourceArgs,actor,readKeys,digest,at),
      ...rows.flatMap(([, ,units,lot, ,held,used,sourceType,sourceRef])=>[
        s("UPDATE platform_coin_lots SET held_units=?,consumed_units=?,updated_at=? WHERE lot_ref=?",held-units,used+units,at,lot),
        s(`INSERT INTO platform_coin_ledger_entries(entry_ref,operation_ref,wallet_ref,lot_ref,operation,
          amount_units,hold_ref,order_ref,source_type,source_ref,actor_type,actor_ref,previous_wallet_version,
          resulting_wallet_version,resulting_wallet_status,occurred_at)
          VALUES(?,?,?,?,'held_to_consumed',?,?,?, ?,?,'commerce_system','coin_commerce_capture',?,?,'active',?)`,
          ref("ledger"),op,r.wallet_ref,lot,units,r.hold_ref,orderRef,sourceType,sourceRef,r.version,r.version+1,at),
      ]),
      s("UPDATE platform_coin_holds SET status='captured',updated_at=? WHERE hold_ref=?",at,r.hold_ref),
      s("UPDATE platform_coin_wallets SET version=?,updated_at=? WHERE wallet_ref=?",r.version+1,at,r.wallet_ref),
      s(`UPDATE platform_coin_operation_receipts SET status='succeeded',previous_wallet_version=?,
        resulting_wallet_version=?,resulting_wallet_status='active',result_ref=?,safe_result_code='captured',
        completed_at=? WHERE operation_ref=?`,r.version,r.version+1,r.hold_ref,at,op),
      s("UPDATE platform_coin_commerce_orders SET payment_status='captured',updated_at=? WHERE order_ref=?",at,orderRef),
      s(`INSERT INTO platform_coin_commerce_fulfillment_commands(command_ref,order_ref,account_id,payload_json,
         status,attempt_count,lease_generation,created_at,updated_at) VALUES(?,?,?,?,'pending',0,0,?,?)`,
        commandRef,orderRef,r.account_id,payload,at,at),
      s(`INSERT INTO platform_coin_commerce_order_events(event_ref,order_ref,event_type,actor_type,actor_ref,occurred_at)
        VALUES(?,?,'payment_captured','commerce_system','coin_commerce_capture',?)`,ref("event"),orderRef,at),
    ]);
  }catch(e){
    if(e instanceof WriterAuthorityError)throw e;
    const replay=await readback();
    if(replay)return replay;
    throw new Error("capture_not_confirmed");
  }
  return {orderRef,commandRef,replayed:false};
}
