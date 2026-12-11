// No HTTP route or production binding. Fixture-only checkout integration.
import {PLAN50,readPlan50RenewalGuard} from "./checkout-plan50-scope.mjs";
import {readL1QuoteAuthority} from "./checkout-l1-authority.mjs";
import {createHmac} from "node:crypto";
import {createEpochFencedD1Global} from "../epoch-fenced-d1.mjs";
import {WriterAuthorityGlobalRepository, WriterAuthorityGlobalError} from "../writer-authority-global.mjs";
import {assertGateMarker, markerGuardSql} from "../business-write-gate.mjs";
import {readCheckoutLotPlan} from "./checkout-lot-parity.mjs";
import {projectDataPackQuote} from "./checkout-quote-parity.mjs";
import {canonicalCommerceRequestDigest, deriveCommerceOperationRefs, normalizeConfirmOrderRequest} from "../../../../shared/domain/commerce/coin-commerce-domain.mjs";
import {canonicalWalletRequestDigest} from "../../../../shared/domain/commerce/coin-wallet-domain.mjs";

const clock="strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const keyDigest=(kind,key)=>createHmac("sha256","isolated fixtures only: not a migration key").update(kind+"\0"+key).digest("hex");
const ref=prefix=>prefix+"_"+crypto.randomUUID().replaceAll("-","");
const quoteFields=["quote_ref","account_id","offer_version_ref","wallet_version","amount_units",
  "applied_discount_basis_points","purchase_availability","shortfall_units","allocation_json",
  "before_balance_json","after_balance_json","status","created_at","expires_at","consumed_at"];
const offerFields=["offer_ref","offer_version_ref","version","status","category","title_zh","title_en",
  "summary_zh","summary_en","important_notices_zh_json","important_notices_en_json","base_coin_units",
  "reference_currency","reference_amount_minor","accepted_coin_types_json","delivery_kind","duration_days",
  "monthly_traffic_gb","traffic_gb","never_expires","discount_basis_points"];
const activeGrant=`
  FROM checkout_fixture_quote_grants g
  JOIN checkout_fixture_account_access a ON a.account_id=g.account_id
  JOIN checkout_fixture_purchase_catalog c ON c.offer_version_ref=g.offer_version_ref
  WHERE g.quote_ref=? AND g.account_id=? AND g.offer_version_ref=?
  AND g.authority_ref=a.authority_ref AND g.authority_version=a.authority_version
  AND g.resource_request_id=a.resource_request_id
  AND g.entitlement_id=a.entitlement_id AND g.issued_link_id=a.issued_link_id
  AND g.expires_at>${clock} AND a.valid_until>${clock}
  AND a.activated=1 AND c.eligible=1`;
function reject(code){ throw Object.assign(new Error(code),{code}); }

export async function confirmCheckoutIsolated({db,epoch,accountId,quoteRef,idempotencyKey,actor,identity=null,receiptCodec=null,l1Policy=null,plan50Renewal=false,gateMode="synthetic"}) {
  const p=(sql,...args)=>db.prepare(sql).bind(...args);
  try{await assertGateMarker(db,gateMode);}catch(e){reject(e?.code??"checkout_isolation_required");}
  ({accountId,quoteRef}=normalizeConfirmOrderRequest({accountId,quoteRef}));
  if(actor?.accountId!==accountId||actor?.type!=="portal_user")reject("checkout_actor_denied");
  if(typeof idempotencyKey!=="string"||!/^[A-Za-z0-9._:-]{1,128}$/.test(idempotencyKey))reject("invalid_idempotency_key");
  await new WriterAuthorityGlobalRepository(db).assertWritableGlobal(epoch);
  const scope="portal:"+accountId;
  const keys=receiptCodec ? await receiptCodec.commerce(scope,idempotencyKey)
    : {write:keyDigest("confirm_order",idempotencyKey),read:[keyDigest("confirm_order",idempotencyKey)]};
  if (!keys || !Array.isArray(keys.read) || keys.read.length<1 || keys.read.length>8 ||
      new Set(keys.read).size!==keys.read.length || !keys.read.includes(keys.write) ||
      keys.read.some(x=>typeof x!=="string"||x.length>120)) reject("receipt_codec_invalid");
  const idem=keys.write, readKeys=JSON.stringify(keys.read);
  // Identity re-check inside the write batch. Default issuer is the
  // legacy Auth0 'portal' surface; the Cognito-direct Worker route
  // passes issuerRef 'cognito-portal'. Anything else fails closed.
  const identityIssuer = identity===null ? null : (identity.issuerRef ?? "portal");
  if(identity!==null && !["portal","cognito-portal"].includes(identityIssuer))reject("checkout_identity_changed");
  const identityClause=identity===null ? "1" : `EXISTS(SELECT 1 FROM platform_identity_bindings
    WHERE id=? AND issuer_ref=? AND subject_ref=? AND account_id=? AND status='active'
    AND ?>CAST(unixepoch('subsec')*1000 AS INTEGER))`;
  const identityArgs=identity===null ? [] : [identity.bindingId,identityIssuer,identity.subjectRef,accountId,identity.expiresAtMs];
  const digest=canonicalCommerceRequestDigest("confirm_order",{accountId,quoteRef});
  async function readback(replayed){
    if(identity!==null && !await p("SELECT 1 WHERE "+identityClause,...identityArgs).first()) {
      reject("checkout_identity_changed");
    }
    const {results}=await p(`SELECT c.account_id,c.request_digest,c.status,c.result_ref,o.quote_ref,o.offer_version_ref
      FROM platform_coin_commerce_operation_receipts c
      LEFT JOIN platform_coin_commerce_orders o ON o.order_ref=c.result_ref AND o.account_id=c.account_id
      WHERE c.actor_scope=? AND c.operation_type='confirm_order' AND c.idempotency_key_digest IN (SELECT value FROM json_each(?)) LIMIT 2`,scope,readKeys).all();
    if(results.length>1)reject("checkout_reconciliation_required");
    const r=results[0];
    if(!r)return null;
    if(r.request_digest!==digest)reject("idempotency_key_reused");
    if(r.account_id!==accountId||r.status!=="succeeded"||r.quote_ref!==quoteRef||
      (plan50Renewal===true&&r.offer_version_ref!==PLAN50.offerVersionRef))reject("checkout_reconciliation_required");
    if(plan50Renewal===true&&!await p(`SELECT 1 FROM checkout_plan50_order_resources
      WHERE order_ref=? AND account_id=?`,r.result_ref,accountId).first())reject("checkout_reconciliation_required");
    return {orderRef:r.result_ref,replayed};
  }
  const replay=await readback(true);
  if(replay)return replay;
  const q=await p("SELECT * FROM platform_coin_commerce_quotes WHERE quote_ref=? AND account_id=?",quoteRef,accountId).first();
  if(!q||q.status!=="active")reject("quote_stale");
  const grant=[quoteRef,accountId,q.offer_version_ref];
  let purchaseGuard;
  if (plan50Renewal===true) {
    if(identity===null||l1Policy!==null)reject("checkout_identity_required");
    purchaseGuard=await readPlan50RenewalGuard(db,{accountId,quoteRef,offerVersionRef:q.offer_version_ref});
  } else if (gateMode==="production") {
    purchaseGuard={sql:`EXISTS(SELECT 1 FROM platform_accounts WHERE id=? AND status='active')
      AND NOT EXISTS(SELECT 1 FROM platform_coin_commerce_plan_switch_quotes WHERE quote_ref=?)`,
      args:[accountId,quoteRef]};
    if(!await p("SELECT 1 WHERE "+purchaseGuard.sql,...purchaseGuard.args).first())reject("purchase_eligibility_denied");
  } else if (l1Policy!==null) {
    if (identity===null) reject("checkout_identity_required");
    purchaseGuard=await readL1QuoteAuthority(db,{quoteRef,accountId,offerVersionRef:q.offer_version_ref,policy:l1Policy});
  } else {
    if(!await p("SELECT 1 "+activeGrant,...grant).first())reject("purchase_eligibility_denied");
    purchaseGuard={sql:`EXISTS(SELECT 1 ${activeGrant})
      AND NOT EXISTS(SELECT 1 FROM checkout_fixture_plan_switch_quotes WHERE quote_ref=?)`,args:[...grant,quoteRef]};
  }
  const at=(await p("SELECT "+clock+" AS utc").first()).utc;
  if(q.expires_at<=at)reject("quote_expired");
  if(q.purchase_availability!=="available"||q.shortfall_units!==0)reject("insufficient_coins");
  const w=await p("SELECT wallet_ref,status,version FROM platform_coin_wallets WHERE account_id=?",accountId).first();
  if(w?.status!=="active"||q.wallet_version!==w.version||
    !Number.isSafeInteger(w.version)||w.version<0||w.version>=Number.MAX_SAFE_INTEGER)reject("quote_stale");
  const o=await p("SELECT * FROM platform_coin_commerce_offer_versions WHERE offer_version_ref=?",q.offer_version_ref).first();
  if(o?.status!=="published")reject("offer_unavailable");
  const {offer,cancelUntil,holdExpiresAt}=projectDataPackQuote({quote:q,row:o,at,pinnedPlan:plan50Renewal===true?PLAN50:null,allowPlan:gateMode==="production"});
  const lot=await readCheckoutLotPlan(db,{walletRef:w.wallet_ref,amountUnits:q.amount_units,
    acceptedCoinTypes:offer.acceptedCoinTypes,quotedAllocation:JSON.parse(q.allocation_json),at});
  const [order,hold,commerceOp,walletOp,event]=["order","hold","commerceop","walletop","event"].map(ref);
  const {holdOperationRef}=deriveCommerceOperationRefs(order);
  const walletDigest=canonicalWalletRequestDigest("create_coin_hold",{
    walletRef:w.wallet_ref,purpose:"product_purchase",purposeRef:order,
    amountUnits:q.amount_units,acceptedCoinTypes:offer.acceptedCoinTypes,expiresAt:holdExpiresAt
  });
  const walletKey=receiptCodec ? await receiptCodec.wallet(scope,holdOperationRef)
    : keyDigest("create_coin_hold",holdOperationRef);
  const f=createEpochFencedD1Global(db,epoch);
  const s=(sql,...args)=>f.prepare(sql).bind(...args);
  const statements=[
    s(`INSERT INTO platform_coin_commerce_operation_receipts(operation_ref,account_id,actor_scope,
      operation_type,idempotency_key_digest,request_digest,status,created_at)
      SELECT ?,?,?,'confirm_order',?,CASE WHEN ${markerGuardSql(gateMode)}
      AND EXISTS(SELECT 1 FROM platform_accounts WHERE id=? AND status='active')
      AND (${identityClause})
      AND NOT EXISTS(SELECT 1 FROM platform_coin_commerce_operation_receipts
        WHERE actor_scope=? AND operation_type='confirm_order'
          AND idempotency_key_digest IN (SELECT value FROM json_each(?)))
      AND EXISTS(SELECT 1 FROM platform_coin_commerce_quotes q WHERE
        ${quoteFields.map(k=>"q."+k+" IS ?").join(" AND ")} AND q.expires_at>${clock})
      AND EXISTS(SELECT 1 FROM platform_coin_commerce_offer_versions o WHERE
        ${offerFields.map(k=>"o."+k+" IS ?").join(" AND ")})
      AND EXISTS(SELECT 1 FROM platform_coin_wallets WHERE
        wallet_ref=? AND account_id=? AND status='active' AND version=?)
      AND (${purchaseGuard.sql})
      AND (${lot.guard.sql})
      AND NOT EXISTS(SELECT 1 FROM platform_coin_lots
        WHERE wallet_ref=? AND coin_type='bonus_coins' AND available_units>0
          AND expires_at>? AND expires_at<=${clock})
      AND ?>${clock}
      THEN ? ELSE NULL END,'started',?`,
      commerceOp,accountId,scope,idem,accountId,...identityArgs,scope,readKeys,...quoteFields.map(k=>q[k]),...offerFields.map(k=>o[k]),
      w.wallet_ref,accountId,w.version,...purchaseGuard.args,...lot.guard.args,w.wallet_ref,at,cancelUntil,digest,at),
    s(`INSERT INTO platform_coin_holds(hold_ref,wallet_ref,purpose,purpose_ref,amount_units,status,
      expires_at,created_at,updated_at) VALUES(?,?,'product_purchase',?,?,'active',?,?,?)`,
      hold,w.wallet_ref,order,q.amount_units,holdExpiresAt,at,at),
    s(`INSERT INTO platform_coin_operation_receipts(operation_ref,wallet_ref,actor_scope,operation_type,
      idempotency_key_digest,request_digest,status,created_at) VALUES(?,?,?,'create_coin_hold',?,?,'started',?)`,
      walletOp,w.wallet_ref,scope,walletKey,walletDigest,at),
    ...lot.mutations.flatMap(m=>[
      s("UPDATE platform_coin_lots SET available_units=?,held_units=?,updated_at=? WHERE lot_ref=?",m.afterAvailable,m.afterHeld,at,m.lotRef),
      s(`INSERT INTO platform_coin_hold_allocations(allocation_ref,hold_ref,lot_ref,allocation_sequence,allocated_units,created_at)
        VALUES(?,?,?,?,?,?)`,ref("allocation"),hold,m.lotRef,m.allocationSequence,m.allocatedUnits,at),
      s(`INSERT INTO platform_coin_ledger_entries(entry_ref,operation_ref,wallet_ref,lot_ref,operation,
        amount_units,hold_ref,order_ref,source_type,source_ref,actor_type,actor_ref,previous_wallet_version,
        resulting_wallet_version,resulting_wallet_status,occurred_at)
        VALUES(?,?,?,?,'available_to_held',?,?,?, ?,?,'portal_user',?,?,?,'active',?)`,
        ref("ledger"),walletOp,w.wallet_ref,m.lotRef,m.allocatedUnits,hold,order,m.sourceType,m.sourceRef,accountId,w.version,w.version+1,at),
    ]),
    s("UPDATE platform_coin_wallets SET version=?,updated_at=? WHERE wallet_ref=?",w.version+1,at,w.wallet_ref),
    s(`UPDATE platform_coin_operation_receipts SET status='succeeded',previous_wallet_version=?,
      resulting_wallet_version=?,resulting_wallet_status='active',result_ref=?,safe_result_code='held',
      completed_at=? WHERE operation_ref=?`,w.version,w.version+1,hold,at,walletOp),
    s(`INSERT INTO platform_coin_commerce_orders(order_ref,account_id,quote_ref,offer_version_ref,hold_ref,
      amount_units,offer_snapshot_json,allocation_snapshot_json,payment_status,cancel_until,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,'held',?,?,?)`,order,accountId,quoteRef,q.offer_version_ref,hold,q.amount_units,
      JSON.stringify(offer),JSON.stringify(lot.allocation),cancelUntil,at,at),
    ...(plan50Renewal===true?[s(`INSERT INTO checkout_plan50_order_resources
      (order_ref,account_id,entitlement_id,projection_version,valid_from,valid_until)
      VALUES(?,?,?,?,?,?)`,order,accountId,purchaseGuard.resource.entitlementId,purchaseGuard.resource.version,
      purchaseGuard.resource.validFrom,purchaseGuard.resource.validUntil)]:[]),
    s("UPDATE platform_coin_commerce_quotes SET status='consumed',consumed_at=? WHERE quote_ref=?",at,quoteRef),
    s(`INSERT INTO platform_coin_commerce_order_events(event_ref,order_ref,event_type,actor_type,actor_ref,occurred_at)
      VALUES(?,?,'order_held','portal_user',?,?)`,event,order,accountId,at),
    s("UPDATE platform_coin_commerce_operation_receipts SET status='succeeded',result_ref=?,completed_at=? WHERE operation_ref=?",order,at,commerceOp),
  ];
  try { await f.batch(statements); }
  catch (e) {
    if(e instanceof WriterAuthorityGlobalError)throw e;
    const completed=await readback(true);
    if(completed)return completed;
    reject("checkout_not_confirmed");
  }
  return {orderRef:order,replayed:false};
}
