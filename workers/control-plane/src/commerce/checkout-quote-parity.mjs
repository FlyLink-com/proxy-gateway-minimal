// Ordinary data-pack candidate only; account-resource eligibility is separate.
import {
  applyCoinDiscount, normalizeCoinCommerceOffer,
  DEFAULT_COIN_COMMERCE_CANCEL_WINDOW_MS,
  DEFAULT_COIN_COMMERCE_HOLD_RECOVERY_GRACE_MS,
} from "../../../../server/services/platform/coin-commerce-domain.mjs";

export function projectDataPackQuote({ quote, row, at, pinnedPlan=null, allowPlan=false }) {
  const planOk = pinnedPlan || allowPlan;
  if (row.category !== (planOk ? row.category : "data_pack") || !["data_pack","subscription_plan"].includes(row.delivery_kind) || (row.category==="plan") !== (row.delivery_kind==="subscription_plan") || (pinnedPlan && row.category!=="plan") ||
    row.offer_version_ref !== quote.offer_version_ref) {
    throw new Error("checkout_candidate_scope");
  }
  const offer = normalizeCoinCommerceOffer({
    offerRef: row.offer_ref, offerVersionRef: row.offer_version_ref,
    version: row.version, category: row.category,
    title: {zh: row.title_zh, en: row.title_en},
    summary: {zh: row.summary_zh, en: row.summary_en},
    importantNotices: {
      zh: JSON.parse(row.important_notices_zh_json),
      en: JSON.parse(row.important_notices_en_json),
    },
    baseCoinUnits: row.base_coin_units,
    referencePrice: {currency: row.reference_currency, amountMinor: row.reference_amount_minor},
    acceptedCoinTypes: JSON.parse(row.accepted_coin_types_json),
    delivery: {
      kind: row.delivery_kind, durationDays: row.duration_days,
      monthlyTrafficGb: row.monthly_traffic_gb, trafficGb: row.traffic_gb,
      neverExpires: row.never_expires === 1, discountBasisPoints: row.discount_basis_points,
    },
  });
  if (pinnedPlan && (JSON.stringify(offer)!==JSON.stringify(pinnedPlan) ||
      quote.applied_discount_basis_points!==0)) throw new Error("plan50_catalog_or_discount_changed");
  if (!Number.isSafeInteger(quote.amount_units) || quote.amount_units < 1 ||
    applyCoinDiscount({baseCoinUnits: offer.baseCoinUnits,
      discountBasisPoints: quote.applied_discount_basis_points}) !== quote.amount_units) {
    throw new Error("quote_amount_mismatch");
  }
  const cancelMs = Date.parse(at) + DEFAULT_COIN_COMMERCE_CANCEL_WINDOW_MS;
  return {
    offer,
    cancelUntil: new Date(cancelMs).toISOString(),
    holdExpiresAt: new Date(cancelMs + DEFAULT_COIN_COMMERCE_HOLD_RECOVERY_GRACE_MS).toISOString(),
  };
}
