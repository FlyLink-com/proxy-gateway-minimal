import test from "node:test";
import assert from "node:assert/strict";
import { createSign, generateKeyPairSync, webcrypto } from "node:crypto";
import { fixture } from "./fixtures/checkout-fixture.mjs";
import { resetCognitoJwksCacheForTests } from "../src/cognito-verifier.mjs";
import { handleCancelCheckout, handleConfirmCheckout, handleIssueQuote } from "../src/business-write-routes.mjs";
import { captureClaimedIsolated, claimDueCapturesIsolated } from "../src/commerce/checkout-generic-isolated.mjs";
import {
  canonicalCommerceRequestDigest, normalizeCancelOrderRequest,
  normalizeCheckoutQuoteRequest, normalizeConfirmOrderRequest,
} from "../../../server/services/platform/coin-commerce-domain.mjs";

globalThis.crypto ??= webcrypto;
const ISSUER = "https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_PortalPool";
const SUB = "11111111-2222-3333-4444-555555555555";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "portal-key", kty: "RSA", use: "sig", alg: "RS256" };
const b64 = (x) => Buffer.from(JSON.stringify(x)).toString("base64url");
function jwt() {
  const now = Math.floor(Date.now() / 1000);
  const claims = { sub: SUB, iss: ISSUER, client_id: "portalclient123", token_use: "access",
    scope: "openid profile", iat: now - 60, exp: now + 3600 };
  const h = b64({ alg: "RS256", kid: "portal-key", typ: "JWT" });
  const p = b64(claims);
  const sign = createSign("RSA-SHA256"); sign.update(`${h}.${p}`);
  return `${h}.${p}.${sign.sign(privateKey).toString("base64url")}`;
}
const options = { fetcher: async () => new Response(JSON.stringify({ keys: [jwk] }),
  { headers: { "content-type": "application/json" } }) };
function request(body, key) {
  return new Request("https://worker.test/x", { method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${jwt()}`,
      "idempotency-key": key },
    body: JSON.stringify(body) });
}

test("production plan checkout: quote/confirm/cancel/capture without fixture tables", async (t) => {
  resetCognitoJwksCacheForTests();
  const f = await fixture(t);
  const db = f.db;
  // Production D1 has no fixture/marker tables.
  for (const name of ["checkout_candidate_marker", "checkout_fixture_quote_grants",
    "checkout_fixture_account_access", "checkout_fixture_purchase_catalog",
    "checkout_fixture_plan_switch_quotes"]) {
    await db.prepare(`DROP TABLE ${name}`).run();
  }
  await db.prepare("CREATE TABLE platform_coin_commerce_plan_switch_quotes(quote_ref TEXT PRIMARY KEY)").run();
  await db.prepare(`CREATE TABLE platform_identity_bindings (
    id TEXT PRIMARY KEY, account_id TEXT NOT NULL, issuer_ref TEXT NOT NULL,
    subject_ref TEXT NOT NULL, status TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, revoked_at_ms INTEGER)`).run();
  const nowMs = Date.now(); const now = new Date().toISOString();
  await db.prepare("INSERT INTO platform_identity_bindings VALUES('idb_synth0001','acct','cognito-portal',?,'active',?,?,NULL)")
    .bind(SUB, nowMs, nowMs).run();
  await db.prepare(`INSERT INTO platform_coin_commerce_offer_versions
    (offer_version_ref,offer_ref,version,status,category,title_zh,title_en,summary_zh,summary_en,
     important_notices_zh_json,important_notices_en_json,base_coin_units,reference_currency,
     reference_amount_minor,accepted_coin_types_json,delivery_kind,duration_days,monthly_traffic_gb,
     traffic_gb,never_expires,discount_basis_points,created_at,published_at)
    VALUES('planv1','plan100',1,'published','plan','plan','plan','plan','plan','["notice"]','["notice"]',
     30,'CNY',3000,'["bonus_coins","paid_coins","reward_coins"]','subscription_plan',30,100,NULL,0,0,?,?)`)
    .bind(now, now).run();
  const env = { CONTROL_DB: db, COGNITO_PORTAL_ISSUER: ISSUER,
    COGNITO_PORTAL_CLIENT_IDS: "portalclient123",
    BUSINESS_WRITE_ISOLATION_MODE: "production",
    BUSINESS_WRITE_PRODUCTION_ENABLED: "true",
    MONEY_PAYMENT_PROVIDER: "xsd",
    BUSINESS_WRITE_EXPECTED_EPOCH: "3",
    CHECKOUT_WRITE_PRODUCTION_ENABLED: "true" };

  // Domain switch off = fail closed, zero writes.
  const closed = await handleIssueQuote(request({ offerRef: "plan100" }, "quote-key-closed1"),
    { ...env, CHECKOUT_WRITE_PRODUCTION_ENABLED: "false" }, options);
  assert.equal(closed.status, 503);

  const q = await handleIssueQuote(request({ offerRef: "plan100" }, "quote-key-plan001"), env, options);
  assert.equal(q.status, 201, await q.clone().text());
  const { quote } = await q.json();
  assert.equal(quote.amountUnits, 30);
  assert.equal(quote.purchaseAvailability, "available");

  const c = await handleConfirmCheckout(request({ quoteRef: quote.quoteRef }, "confirm-key-plan1"), env, options);
  assert.equal(c.status, 201, await c.clone().text());
  const { order } = await c.json();
  assert.equal(order.paymentStatus, "held");

  // Second concurrent plan purchase is refused while one is held.
  const q2 = await handleIssueQuote(request({ offerRef: "plan100" }, "quote-key-plan002"), env, options);
  assert.equal(q2.status, 403);

  const cancel = await handleCancelCheckout(request({ orderRef: order.orderRef }, "cancel-key-plan01"), env, options);
  assert.equal(cancel.status, 200, await cancel.clone().text());

  const q3 = await handleIssueQuote(request({ offerRef: "plan100" }, "quote-key-plan003"), env, options);
  assert.equal(q3.status, 201, await q3.clone().text());
  const quote3 = (await q3.json()).quote;
  const c3 = await handleConfirmCheckout(request({ quoteRef: quote3.quoteRef }, "confirm-key-plan3"), env, options);
  assert.equal(c3.status, 201, await c3.clone().text());
  const order3 = (await c3.json()).order;

  // Past cancel window: claim + capture creates pending command only.
  await new Promise((r) => setTimeout(r, 3200)); // cancel window is 3s
  const claimed = await claimDueCapturesIsolated({ db, epoch: 3, gateMode: "production" });
  assert.deepEqual(claimed, [order3.orderRef]);
  const captured = await captureClaimedIsolated({ db, epoch: 3, orderRef: order3.orderRef, gateMode: "production" });
  assert.equal(captured.replayed, false);
  const replay = await captureClaimedIsolated({ db, epoch: 3, orderRef: order3.orderRef, gateMode: "production" });
  assert.equal(replay.replayed, true);
  const cmd = await db.prepare(
    "SELECT status FROM platform_coin_commerce_fulfillment_commands WHERE order_ref=?")
    .bind(order3.orderRef).first();
  assert.equal(cmd.status, "pending");
  const held = await db.prepare("SELECT sum(held_units) AS h, sum(consumed_units) AS c FROM platform_coin_lots").first();
  assert.equal(held.h, 0);
  assert.equal(held.c, 30);
});

test("provisioned acct_<base64url> account id quotes/confirms/cancels", () => {
  // Registration issued mixed-case base64url account ids; checkout
  // reference validation rejected them (503 quote failure).
  const accountId = "acct_AbC-123_xYz9QwErTyUiOpAsDfGh";
  assert.equal(normalizeCheckoutQuoteRequest({ accountId, offerRef: "plan100" }).accountId, accountId);
  assert.equal(normalizeConfirmOrderRequest({ accountId, quoteRef: "quote_abc123" }).accountId, accountId);
  assert.equal(normalizeCancelOrderRequest({ accountId, orderRef: "order_abc123" }).accountId, accountId);
  assert.match(canonicalCommerceRequestDigest("create_quote", { accountId, offerRef: "plan100" }), /^[a-f0-9]{64}$/);
  // Non-account references stay strict.
  assert.throws(
    () => normalizeCheckoutQuoteRequest({ accountId, offerRef: "Plan-100" }),
    (error) => error.code === "invalid_commerce_reference");
});
