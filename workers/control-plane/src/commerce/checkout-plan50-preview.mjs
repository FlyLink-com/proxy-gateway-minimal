import {resolvePortalSession} from "../portal-auth.mjs";
import {createEpochFencedD1} from "../epoch-fenced-d1.mjs";
import {WriterAuthorityRepository} from "../writer-authority.mjs";
import {PLAN50,PLAN50_ID,readPlan50RenewalGuard} from "./checkout-plan50-scope.mjs";
import {projectDataPackQuote} from "./checkout-quote-parity.mjs";
import {readCheckoutLotPlan} from "./checkout-lot-parity.mjs";

const utc="strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const offerFields=["offer_ref","offer_version_ref","version","status","category","title_zh","title_en",
  "summary_zh","summary_en","important_notices_zh_json","important_notices_en_json","base_coin_units",
  "reference_currency","reference_amount_minor","accepted_coin_types_json","delivery_kind","duration_days",
  "monthly_traffic_gb","traffic_gb","never_expires","discount_basis_points"];
export async function previewPlan50Isolated({request,env,epoch}) {
  const db=env.CONTROL_DB;
  const marker=await db.prepare("SELECT mode FROM checkout_candidate_marker WHERE singleton=1").first().catch(()=>null);
  if(marker?.mode!=="synthetic_only")throw new Error("checkout_isolation_required");
  const sess=await resolvePortalSession(request,env,{includeBindingId:true});
  if(!sess?.bindingId)throw new Error("checkout_session_required");
  await new WriterAuthorityRepository(db).assertWritable(epoch);
  const account=sess.actor.accountRef, quoteRef="quote_"+crypto.randomUUID().replaceAll("-","");
  const g=await readPlan50RenewalGuard(db,{accountId:account,quoteRef,offerVersionRef:PLAN50_ID});
  const at=(await db.prepare("SELECT "+utc+" AS utc").first()).utc;
  const expiresAt=new Date(Date.parse(at)+300000).toISOString();
  const o=await db.prepare("SELECT * FROM platform_coin_commerce_offer_versions WHERE offer_version_ref=? AND status='published'").bind(PLAN50_ID).first();
  if(!o)throw new Error("offer_unavailable");
  const units=PLAN50.baseCoinUnits;
  projectDataPackQuote({quote:{offer_version_ref:PLAN50_ID,amount_units:units,applied_discount_basis_points:0},row:o,at,pinnedPlan:PLAN50});
  const w=await db.prepare("SELECT wallet_ref,version FROM platform_coin_wallets WHERE account_id=? AND status='active'").bind(account).first();
  if(!w || !Number.isSafeInteger(w.version))throw new Error("wallet_unavailable");
  const l=await readCheckoutLotPlan(db,{walletRef:w.wallet_ref,amountUnits:units,acceptedCoinTypes:PLAN50.acceptedCoinTypes,at,preview:true});
  const sum="SELECT coalesce(sum(held_units),0) AS held FROM platform_coin_lots WHERE wallet_ref=?";
  const held=(await db.prepare(sum).bind(w.wallet_ref).first()).held;
  if(!Number.isSafeInteger(held)||!Number.isSafeInteger(held+units))throw new Error("wallet_unavailable");
  const before={...l.balances,heldCoins:held}, after={...before};
  const available=l.allocation.length>0;
  const names={bonus_coins:"bonusCoins",paid_coins:"paidCoins",reward_coins:"rewardCoins"};
  for(const {coinType,amountUnits} of l.allocation)after[names[coinType]]-=amountUnits;
  if(available)after.heldCoins+=units;
  const shortfall=available?0:units-l.balances.bonusCoins-l.balances.paidCoins-l.balances.rewardCoins;
  if(!Number.isSafeInteger(shortfall)||(!available&&shortfall<1))throw new Error("quote_projection_changed");
  const availability=available?"available":"insufficient_balance";
  const tx=createEpochFencedD1(db,epoch);
  await tx.batch([tx.prepare(`INSERT INTO platform_coin_commerce_quotes
    (quote_ref,account_id,offer_version_ref,wallet_version,amount_units,applied_discount_basis_points,purchase_availability,
    shortfall_units,allocation_json,before_balance_json,after_balance_json,status,created_at,expires_at)
    SELECT ?,?,?,CASE WHEN (${g.sql}) AND (${l.guard.sql}) AND (${sum})=?
      AND EXISTS(SELECT 1 FROM checkout_candidate_marker WHERE singleton=1 AND mode='synthetic_only')
      AND EXISTS(SELECT 1 FROM platform_accounts WHERE id=? AND status='active')
      AND EXISTS(SELECT 1 FROM platform_identity_bindings WHERE id=? AND issuer_ref='portal'
        AND account_id=? AND subject_ref=? AND status='active' AND ?>CAST(unixepoch('subsec')*1000 AS INTEGER))
      AND EXISTS(SELECT 1 FROM platform_coin_commerce_offer_versions WHERE ${offerFields.map(f=>f+" IS ?").join(" AND ")})
      AND EXISTS(SELECT 1 FROM platform_coin_wallets WHERE wallet_ref=? AND account_id=? AND status='active' AND version=?)
      AND NOT EXISTS(SELECT 1 FROM platform_coin_lots WHERE wallet_ref=? AND coin_type='bonus_coins'
        AND available_units>0 AND expires_at>? AND expires_at<=${utc})
      AND ?>${utc}
      THEN ? ELSE NULL END,?,0,?,?,?, ?,?,'active',?,?`).bind(
    quoteRef,account,PLAN50_ID,...g.args,...l.guard.args,w.wallet_ref,held,account,sess.bindingId,
    account,sess.actor.subjectRef,sess.actor.expiresAtMs,...offerFields.map(f=>o[f]),w.wallet_ref,account,w.version,
    w.wallet_ref,at,expiresAt,w.version,units,availability,shortfall,JSON.stringify(l.allocation),
    JSON.stringify(before),JSON.stringify(after),at,expiresAt)]);
  return {quoteRef,amountUnits:units,availability,shortfallUnits:shortfall,allocation:l.allocation,expiresAt};
}
