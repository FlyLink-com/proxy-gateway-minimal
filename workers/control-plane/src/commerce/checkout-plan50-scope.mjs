import {COIN_COMMERCE_PRODUCTION_PUBLISHED_OFFERS}
  from "../../../../server/services/platform/coin-commerce-production-catalog.mjs";
export const PLAN50_ID="offerv_plan_30d_50gb_monthly_v1";
export const PLAN50=COIN_COMMERCE_PRODUCTION_PUBLISHED_OFFERS.find(o=>o.offerVersionRef===PLAN50_ID);
const now="strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const where=`FROM checkout_fixture_legacy_mode m
  JOIN platform_entitlements e ON e.id=m.entitlement_id AND e.account_id=m.account_id
  WHERE m.account_id=? AND m.mode='legacy' AND m.purchase_allowed=1
  AND m.expires_at>${now} AND e.status='active' AND e.plan=?
  AND e.valid_from<=${now} AND e.valid_until>${now}
  AND (SELECT count(*) FROM platform_entitlements a
    WHERE a.account_id=m.account_id AND a.status='active' AND a.valid_from<=${now} AND a.valid_until>${now})=1
  AND NOT EXISTS(SELECT 1 FROM platform_coin_commerce_plan_switch_quotes WHERE quote_ref=?)
  AND NOT EXISTS(SELECT 1 FROM platform_commerce_authority_quote_bindings WHERE quote_ref=?)
  AND NOT EXISTS(SELECT 1 FROM platform_coin_commerce_orders o
    JOIN platform_coin_commerce_offer_versions v ON v.offer_version_ref=o.offer_version_ref AND v.category='plan'
    LEFT JOIN platform_coin_commerce_fulfillment_commands c ON c.order_ref=o.order_ref
    WHERE o.account_id=m.account_id AND (
      o.payment_status IN ('capture_failed','reconciliation_required')
      OR (o.payment_status='captured' AND (c.command_ref IS NULL OR c.status='failed'))
      OR (o.offer_version_ref<>? AND (o.payment_status IN ('held','capture_pending')
        OR (o.payment_status='captured' AND c.status<>'delivered')))))`;
const vector="json_array(m.version,m.expires_at,e.id,e.valid_from,e.valid_until)";
export async function readPlan50RenewalGuard(db,{accountId,quoteRef,offerVersionRef}) {
  if(offerVersionRef!==PLAN50_ID)throw new Error("checkout_candidate_scope");
  const args=[accountId,PLAN50_ID,quoteRef,quoteRef,PLAN50_ID];
  const row=await db.prepare(`SELECT ${vector} AS observation ${where}`).bind(...args).first();
  if(!row)throw new Error("plan50_renewal_not_qualified");
  const [version,,entitlementId,validFrom,validUntil]=JSON.parse(row.observation);
  return {sql:`EXISTS(SELECT 1 ${where} AND ${vector}=?)`,args:[...args,row.observation],
    resource:{version,entitlementId,validFrom,validUntil}};
}
