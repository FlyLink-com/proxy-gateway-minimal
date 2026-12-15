import test from "node:test";
import assert from "node:assert/strict";
import { createSign, generateKeyPairSync, webcrypto } from "node:crypto";
import { fixture } from "./fixtures/checkout-fixture.mjs";
import { resetCognitoJwksCacheForTests } from "../src/cognito-verifier.mjs";
import { handleCancelCheckout, handleConfirmCheckout, handleIssueQuote } from "../src/business-write-routes.mjs";
import {
  captureClaimedIsolated, claimDueCapturesIsolated, issueQuoteIsolated,
} from "../src/commerce/checkout-generic-isolated.mjs";

globalThis.crypto ??= webcrypto;

// Generic data_pack segments, isolated: Cognito token -> D1 binding ->
// Worker-issued quote -> confirm -> cancel, and quote -> confirm ->
// claim -> capture (pending fulfillment command; entitlement effect
// is not in the Worker slice). Synthetic fixture D1 only.

const ISSUER = "https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_PortalPool";
const SUB = "11111111-2222-3333-4444-555555555555";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "portal-key", kty: "RSA", use: "sig", alg: "RS256" };
const b64 = (x) => Buffer.from(JSON.stringify(x)).toString("base64url");
function jwt() {
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    sub: SUB, iss: ISSUER, client_id: "portalclient123", token_use: "access",
    scope: "openid profile", iat: now - 60, exp: now + 3600,
  };
  const h = b64({ alg: "RS256", kid: "portal-key", typ: "JWT" });
  const p = b64(claims);
  const sign = createSign("RSA-SHA256");
  sign.update(`${h}.${p}`);
  return `${h}.${p}.${sign.sign(privateKey).toString("base64url")}`;
}
const options = {
  fetcher: async () => new Response(JSON.stringify({ keys: [jwk] }), {
    headers: { "content-type": "application/json" },
  }),
};

async function setup(t) {
  resetCognitoJwksCacheForTests();
  const f = await fixture(t);
  await f.db.prepare(`CREATE TABLE platform_identity_bindings (
    id TEXT PRIMARY KEY, account_id TEXT NOT NULL, issuer_ref TEXT NOT NULL,
    subject_ref TEXT NOT NULL, status TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
    revoked_at_ms INTEGER)`).run();
  const nowMs = Date.now();
  await f.db.prepare(`INSERT INTO platform_identity_bindings VALUES
    ('idb_synth0001','acct','cognito-portal',?,'active',?,?,NULL)`)
    .bind(SUB, nowMs, nowMs).run();
  // Second published data_pack offer at base 55 (fixture offer1 is
  // base 61 and offer rows are immutable). Eligible lots total 60.
  const now = new Date().toISOString();
  await f.db.batch([
    f.db.prepare(`INSERT INTO platform_coin_commerce_offer_versions
      (offer_version_ref,offer_ref,version,status,category,title_zh,title_en,summary_zh,summary_en,
       important_notices_zh_json,important_notices_en_json,base_coin_units,reference_currency,
       reference_amount_minor,accepted_coin_types_json,delivery_kind,traffic_gb,never_expires,created_at,published_at)
      VALUES('offerv2','offer2',1,'published','data_pack','pack','pack','pack','pack','["notice"]','["notice"]',
       55,'CNY',55,'["bonus_coins","paid_coins","reward_coins"]','data_pack',1,1,?,?)`).bind(now, now),
    f.db.prepare("INSERT INTO checkout_fixture_purchase_catalog VALUES('offerv2',1)"),
  ]);
  const env = {
    CONTROL_DB: f.db,
    COGNITO_PORTAL_ISSUER: ISSUER,
    COGNITO_PORTAL_CLIENT_IDS: "portalclient123",
    BUSINESS_WRITE_ISOLATION_MODE: "synthetic_only",
  };
  return { ...f, env };
}

function request(path, body, key) {
  return new Request("https://worker.test" + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${jwt()}`,
      "idempotency-key": key,
      "x-writer-epoch": "3",
    },
    body: JSON.stringify(body),
  });
}
const quoteReq = (key = "quote-key-000001", offerRef = "offer2") =>
  request("/v1/me/checkout/quote", { offerRef }, key);
const confirmReq = (quoteRef, key = "confirm-key-0001") =>
  request("/v1/me/checkout/confirm", { quoteRef }, key);
const cancelReq = (orderRef, key = "cancel-key-00001") =>
  request("/v1/me/checkout/cancel", { orderRef }, key);

async function quoteAndConfirm(env) {
  const q = await handleIssueQuote(quoteReq(), env, options);
  assert.equal(q.status, 201);
  const { quote } = await q.json();
  const c = await handleConfirmCheckout(confirmReq(quote.quoteRef), env, options);
  assert.equal(c.status, 201);
  const { order } = await c.json();
  return { quote, order };
}

test("Worker issues a generic quote; replay mints no second quote, key reuse conflicts", async (t) => {
  const { env, db } = await setup(t);
  const res = await handleIssueQuote(quoteReq(), env, options);
  assert.equal(res.status, 201);
  const { quote } = await res.json();
  assert.match(quote.quoteRef, /^quote_[a-f0-9]{32}$/);
  assert.equal(quote.amountUnits, 55);
  assert.equal(quote.purchaseAvailability, "available");
  assert.deepEqual(quote.allocation, [
    { coinType: "bonus_coins", amountUnits: 20 },
    { coinType: "paid_coins", amountUnits: 30 },
    { coinType: "reward_coins", amountUnits: 5 },
  ]);
  assert.equal(quote.balances.before.heldCoins, 0);
  assert.equal(quote.balances.after.heldCoins, 55);

  const replay = await handleIssueQuote(quoteReq(), env, options);
  assert.equal(replay.status, 200);
  assert.equal(replay.headers.get("idempotency-replayed"), "true");
  assert.equal((await replay.json()).quote.quoteRef, quote.quoteRef);
  const count = await db.prepare(
    "SELECT count(*) AS n FROM platform_coin_commerce_operation_receipts WHERE operation_type='create_quote'").first();
  assert.equal(count.n, 1);

  const conflict = await handleIssueQuote(quoteReq("quote-key-000001", "offero"), env, options);
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).error.code, "idempotency_key_reused");
});

test("quote -> confirm -> cancel releases the hold exactly once", async (t) => {
  const { env, db, state } = await setup(t);
  const { order } = await quoteAndConfirm(env);
  assert.equal((await state()).held, 55);

  const cancel = await handleCancelCheckout(cancelReq(order.orderRef), env, options);
  assert.equal(cancel.status, 200, await cancel.clone().text());
  assert.equal((await cancel.json()).order.paymentStatus, "cancelled");
  const after = await state();
  assert.equal(after.held, 0);
  assert.equal(after.orders, 1);
  const lots = await db.prepare(
    "SELECT coalesce(sum(available_units),0) AS available FROM platform_coin_lots WHERE lot_ref IN ('bonus_a','bonus_b','paid','reward')").first();
  assert.equal(lots.available, 60);

  const replay = await handleCancelCheckout(cancelReq(order.orderRef), env, options);
  assert.equal(replay.status, 200);
  assert.equal(replay.headers.get("idempotency-replayed"), "true");
  const again = await handleCancelCheckout(cancelReq(order.orderRef, "cancel-key-00002"), env, options);
  assert.equal(again.status, 409);
  assert.equal((await state()).held, 0);
  assert.deepEqual(await claimDueCapturesIsolated({ db, epoch: 21 }), []);
});

test("quote -> confirm -> claim -> capture creates one pending fulfillment command", async (t) => {
  const { env, db, state } = await setup(t);
  const { order } = await quoteAndConfirm(env);
  // Not due yet: cancel window still open.
  assert.deepEqual(await claimDueCapturesIsolated({ db, epoch: 21 }), []);
  await assert.rejects(
    captureClaimedIsolated({ db, epoch: 21, orderRef: order.orderRef }),
    /capture_not_claimed_or_expired/);

  // Cancel window is 3s and order rows are immutable; wait it out.
  await new Promise((resolve) => setTimeout(resolve, 3200));
  assert.deepEqual(await claimDueCapturesIsolated({ db, epoch: 21 }), [order.orderRef]);
  assert.deepEqual(await claimDueCapturesIsolated({ db, epoch: 21 }), []);

  const captured = await captureClaimedIsolated({ db, epoch: 21, orderRef: order.orderRef });
  assert.equal(captured.replayed, false);
  const command = await db.prepare(
    "SELECT status,payload_json FROM platform_coin_commerce_fulfillment_commands WHERE order_ref=?")
    .bind(order.orderRef).first();
  assert.equal(command.status, "pending");
  assert.equal(JSON.parse(command.payload_json).offerVersionRef, "offerv2");
  const consumed = await db.prepare(
    "SELECT coalesce(sum(consumed_units),0) AS n, coalesce(sum(held_units),0) AS held FROM platform_coin_lots").first();
  assert.equal(consumed.n, 55);
  assert.equal(consumed.held, 0);
  assert.equal((await state()).orders, 1);

  const replay = await captureClaimedIsolated({ db, epoch: 21, orderRef: order.orderRef });
  assert.equal(replay.replayed, true);
  assert.equal(replay.commandRef, captured.commandRef);
  const commands = await db.prepare(
    "SELECT count(*) AS n FROM platform_coin_commerce_fulfillment_commands").first();
  assert.equal(commands.n, 1);

  const cancel = await handleCancelCheckout(cancelReq(order.orderRef), env, options);
  assert.equal(cancel.status, 409);
});

test("insufficient balance issues an unavailable quote; confirm rejects it", async (t) => {
  const { env } = await setup(t);
  const res = await handleIssueQuote(quoteReq("quote-key-000001", "offer1"), env, options);
  assert.equal(res.status, 201);
  const { quote } = await res.json();
  assert.equal(quote.purchaseAvailability, "insufficient_balance");
  assert.equal(quote.shortfallUnits, 1);
  assert.deepEqual(quote.allocation, []);
  const confirm = await handleConfirmCheckout(confirmReq(quote.quoteRef), env, options);
  assert.equal(confirm.status, 409);
  assert.equal((await confirm.json()).error.code, "insufficient_coins");
});

test("expired Worker-issued quote cannot confirm", async (t) => {
  const { env, db, state } = await setup(t);
  const quote = await issueQuoteIsolated({
    db, epoch: 21, accountId: "acct", offerRef: "offer2",
    idempotencyKey: "quote-key-expiring", actor: { type: "portal_user", accountId: "acct" },
    quoteTtlMs: 1,
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  // Keep the fixture grant alive so confirm reaches the expiry check.
  await db.prepare("UPDATE checkout_fixture_quote_grants SET expires_at=? WHERE quote_ref=?")
    .bind(new Date(Date.now() + 3600000).toISOString(), quote.quoteRef).run();
  const confirm = await handleConfirmCheckout(confirmReq(quote.quoteRef), env, options);
  assert.equal(confirm.status, 409);
  assert.equal((await confirm.json()).error.code, "quote_expired");
  assert.equal((await state()).orders, 0);
});

test("isolation gate off: quote route fails closed with zero writes", async (t) => {
  const { env, db } = await setup(t);
  const res = await handleIssueQuote(quoteReq(), { ...env, BUSINESS_WRITE_ISOLATION_MODE: undefined }, options);
  assert.equal(res.status, 503);
  const count = await db.prepare(
    "SELECT count(*) AS n FROM platform_coin_commerce_operation_receipts WHERE operation_type='create_quote'").first();
  assert.equal(count.n, 0);
});

test("discount parameter parity: 1000bp on base 61 issues 55 (never from body)", async (t) => {
  const { db } = await setup(t);
  const quote = await issueQuoteIsolated({
    db, epoch: 21, accountId: "acct", offerRef: "offer1",
    idempotencyKey: "quote-key-discount", actor: { type: "portal_user", accountId: "acct" },
    discountBasisPoints: 1000,
  });
  assert.equal(quote.amountUnits, 55);
  assert.equal(quote.purchaseAvailability, "available");
});
