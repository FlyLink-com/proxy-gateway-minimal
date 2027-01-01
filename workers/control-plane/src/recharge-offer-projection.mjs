// Recharge offer projection (money batch remaining prep).
// Recharge offers are config-derived (BWH price book), not D1 rows,
// so the Worker must never fabricate them. The catalog is injected
// as env RECHARGE_OFFER_CATALOG_JSON at switch time; absent or
// malformed catalog fails closed 503. Only safe display fields are
// projected: no provider credentials, no checkout URLs.

import { isWechatAmountSupported } from "./wechat-amount-policy.mjs";

const OFFER_REF = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function projectRechargeOffers(rawCatalog, options = {}) {
  // Circuit breaker (batch 0): channels whose circuit is open
  // are removed from every offer's paymentMethods, so the
  // portal stops offering a channel users would only fail on.
  // An offer whose methods are all removed stays listed with
  // an empty list (honest "temporarily unavailable"), and the
  // other channel is untouched. Callers pass the open set from
  // payment-circuit.circuitOpenChannels (fail-open empty set).
  const excluded = options.excludedChannels instanceof Set
    ? options.excludedChannels
    : new Set(options.excludedChannels ?? []);
  if (typeof rawCatalog !== "string" || !rawCatalog) return null;
  let parsed;
  try { parsed = JSON.parse(rawCatalog); } catch { return null; }
  if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > 50) return null;
  const offers = [];
  const seen = new Set();
  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const { offerRef, coinUnits, currency, amountMinor, provider } = item;
    if (typeof offerRef !== "string" || !OFFER_REF.test(offerRef) || seen.has(offerRef)) return null;
    if (!Number.isSafeInteger(coinUnits) || coinUnits <= 0) return null;
    if (currency !== "CNY") return null;
    if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) return null;
    if (provider !== "xsd") return null;
    seen.add(offerRef);
    offers.push({
      offerRef, coinUnits, currency, amountMinor, provider,
      // Portal client contract fields (quoteVersion/currencyExponent are
      // the production recharge constants used at order creation).
      // XSD WeChat (1923) only accepts 30/50 CNY, so other amounts
      // are Alipay-only and must never advertise WeChat.
      quoteVersion: 1, paidCoinUnits: coinUnits, currencyExponent: 2,
      paymentMethods: (isWechatAmountSupported(amountMinor)
        ? ["alipay", "wechat_pay"] : ["alipay"])
        .filter((method) => !excluded.has(method)),
    });
  }
  return offers;
}

export async function handleRechargeOffers(request, env) {
  if (request.method !== "GET") {
    return Response.json(
      { error: { code: "method_not_allowed", message: "method not allowed" } },
      { status: 405, headers: { "cache-control": "no-store" } },
    );
  }
  // Fail-open read: any circuit storage problem (including
  // pre-0052 deploys) yields an empty exclusion set and the
  // catalog answers exactly as before.
  let excludedChannels = new Set();
  if (env?.CONTROL_DB) {
    const { circuitOpenChannels } = await import("./payment-circuit.mjs");
    excludedChannels = await circuitOpenChannels(env.CONTROL_DB);
  }
  const offers = projectRechargeOffers(env?.RECHARGE_OFFER_CATALOG_JSON,
    { excludedChannels });
  if (!offers) {
    return Response.json(
      { error: { code: "recharge_catalog_unavailable", message: "recharge catalog is not configured" } },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  }
  return Response.json({ offers }, { headers: { "cache-control": "no-store" } });
}
