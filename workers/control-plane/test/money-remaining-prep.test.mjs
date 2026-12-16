import assert from "node:assert/strict";
import test from "node:test";
import { relayForwardHeaders, resolveRelayMoneyRoute } from "../src/relay-money-entry.mjs";
import { handleRechargeOffers, projectRechargeOffers } from "../src/recharge-offer-projection.mjs";
import { projectOfferRow, projectOrderRow, projectQuoteResponse } from "../src/write-response-projection.mjs";

test("relay whitelist is exact and callback strips auth", () => {
  assert.equal(resolveRelayMoneyRoute("/api/write/v1/me/checkout/quote").workerPath, "/v1/me/checkout/quote");
  assert.equal(resolveRelayMoneyRoute("/api/callback/v1/recharge/xsd").kind, "provider_callback");
  assert.equal(resolveRelayMoneyRoute("/api/write/v1/me/checkout/refund").workerPath, "/v1/me/checkout/refund");
  assert.equal(resolveRelayMoneyRoute("/api/write/v1/me/checkout/quote", "?x=1"), null);
  assert.deepEqual(
    relayForwardHeaders("provider_callback", { authorization: "Bearer x", cookie: "a=b" }),
    { "content-type": "application/x-www-form-urlencoded" },
  );
  assert.deepEqual(
    relayForwardHeaders("user_write", { authorization: "Bearer x", "idempotency-key": "k".repeat(16), cookie: "a=b" }),
    { "content-type": "application/json", authorization: "Bearer x", "idempotency-key": "k".repeat(16) },
  );
});

test("recharge offers fail closed without catalog", async () => {
  assert.equal(projectRechargeOffers(undefined), null);
  assert.equal(projectRechargeOffers("[]"), null);
  assert.equal(projectRechargeOffers(JSON.stringify([
    { offerRef: "r1", coinUnits: 100, currency: "USD", amountMinor: 100, provider: "xsd" },
  ])), null);
  const ok = projectRechargeOffers(JSON.stringify([
    { offerRef: "r1", coinUnits: 100, currency: "CNY", amountMinor: 100, provider: "xsd", secret: "drop" },
  ]));
  assert.deepEqual(ok, [{ offerRef: "r1", coinUnits: 100, currency: "CNY", amountMinor: 100, provider: "xsd", quoteVersion: 1, paidCoinUnits: 100, currencyExponent: 2, paymentMethods: ["alipay", "wechat_pay"] }]);
  const res = handleRechargeOffers(new Request("https://x/v1/recharge/offers"), {});
  assert.equal(res.status, 503);
});

test("quote/order projections match frontend exact fields, discount base-price", () => {
  const offer = projectOfferRow({
    offer_ref: "o1", offer_version_ref: "ov1", category: "data_pack",
    title_zh: "包", title_en: "Pack", summary_zh: "s", summary_en: "s",
    important_notices_zh_json: "[]", important_notices_en_json: "[]",
    base_coin_units: 500, reference_currency: "CNY", reference_amount_minor: 500,
    accepted_coin_types_json: '["paid_coins"]', delivery_kind: "data_pack",
    duration_days: null, monthly_traffic_gb: null, traffic_gb: 50,
    never_expires: 0, discount_basis_points: 1000,
  });
  const quote = projectQuoteResponse({
    quoteRef: "q1", amountUnits: 500, appliedDiscountBasisPoints: 0,
    purchaseAvailability: "available", shortfallUnits: 0,
    allocation: [{ coinType: "paid_coins", amountUnits: 500 }],
    balances: { before: {}, after: {} }, expiresAt: "2026-12-08T00:05:00.000Z",
  }, offer);
  assert.deepEqual(Object.keys(quote.quote), [
    "quoteRef", "offer", "amountUnits", "appliedDiscountBasisPoints",
    "purchaseAvailability", "shortfallUnits", "allocation", "balances", "expiresAt",
  ]);
  assert.equal(quote.quote.appliedDiscountBasisPoints, 0);
  const order = projectOrderRow({
    order_ref: "ord1", amount_units: 500,
    offer_snapshot_json: JSON.stringify(offer),
    allocation_snapshot_json: JSON.stringify(quote.quote.allocation),
    payment_status: "held", cancel_until: "2026-12-08T00:10:00.000Z",
    created_at: "2026-12-08T00:00:00.000Z", updated_at: "2026-12-08T00:00:00.000Z",
  });
  assert.deepEqual(Object.keys(order.order), [
    "orderRef", "offer", "amountUnits", "allocation", "paymentStatus",
    "cancelUntil", "fulfillment", "createdAt", "updatedAt",
  ]);
  assert.deepEqual(order.order.fulfillment, { status: "not_requested", safeCode: null });
  assert.equal(projectOrderRow(null), null);
});

test("confirm order projection strips snapshot version and carries fulfillment", () => {
  // Production offer snapshots carry an internal `version` field; the
  // strict client offer projection rejects unknown fields, so a confirm
  // response keeping it showed "result uncertain" for a delivered order.
  const snapshot = {
    version: 3, offerRef: "o1", offerVersionRef: "ov1", category: "plan",
    title: { zh: "月卡", en: "Monthly" }, summary: { zh: "s", en: "s" },
    importantNotices: { zh: [], en: [] }, baseCoinUnits: 20,
    referencePrice: { currency: "CNY", amountMinor: 2000 },
    acceptedCoinTypes: ["paid_coins"],
    delivery: { kind: "subscription_plan", durationDays: 30, monthlyTrafficGb: 50, trafficGb: null, neverExpires: false, discountBasisPoints: null },
  };
  const base = {
    order_ref: "ord2", amount_units: 20,
    offer_snapshot_json: JSON.stringify(snapshot),
    allocation_snapshot_json: JSON.stringify([{ coinType: "paid_coins", amountUnits: 20 }]),
    cancel_until: "2026-12-10T02:09:00.000Z",
    created_at: "2026-12-10T01:59:00.000Z", updated_at: "2026-12-10T01:59:53.000Z",
  };
  const delivered = projectOrderRow({
    ...base, payment_status: "captured",
    fulfillment_status: "delivered", fulfillment_safe_code: null,
  });
  assert.equal("version" in delivered.order.offer, false);
  assert.deepEqual(Object.keys(delivered.order.offer), [
    "offerRef", "offerVersionRef", "category", "title", "summary",
    "importantNotices", "baseCoinUnits", "referencePrice",
    "acceptedCoinTypes", "delivery",
  ]);
  assert.deepEqual(delivered.order.fulfillment, { status: "delivered", safeCode: null });
  // Captured without a command row yet: pending, never not_requested
  // (the client rejects captured + not_requested).
  const captured = projectOrderRow({ ...base, payment_status: "captured" });
  assert.deepEqual(captured.order.fulfillment, { status: "pending", safeCode: null });
  const held = projectOrderRow({ ...base, payment_status: "held" });
  assert.deepEqual(held.order.fulfillment, { status: "not_requested", safeCode: null });
});
