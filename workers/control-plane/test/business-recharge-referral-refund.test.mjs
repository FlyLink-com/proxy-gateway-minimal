import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, createSign, generateKeyPairSync, webcrypto } from "node:crypto";
import { fixture } from "./fixtures/checkout-fixture.mjs";
import { resetCognitoJwksCacheForTests } from "../src/cognito-verifier.mjs";
import {
  handleCreateRechargeOrder, handleRechargeCallback, handleReferralStep,
  handleRefundCheckout, handleXsdRechargeCallback,
} from "../src/business-write-routes.mjs";
import { xsdFormSignature } from "../src/xsd-callback.mjs";
import { handleAggregatePay } from "../src/aggregate-pay.mjs";
import { handleMyRechargeOrder } from "../src/business-read-routes.mjs";
import { resolveRelayMoneyRoute, relayForwardHeaders } from "../src/relay-money-entry.mjs";
import { createRelayMoneyHandler } from "../src/relay-money-handler.mjs";
import { syntheticCallbackSignature } from "../src/commerce/recharge-referral-refund-isolated.mjs";
import { legacyLoadDigest } from "../src/money-digest-construction.mjs";
import { xsdEntryUrl, xsdEntryFailureShape } from "../src/xsd-create-client.mjs";

globalThis.crypto ??= webcrypto;

// Recharge / referral / refund isolated slice: synthetic catalog
// order -> HMAC callback credit -> first-recharge referral accrual
// -> settle -> refund reversal; capture-after refund returns
// consumed units and revokes the entitlement. Synthetic fixture
// D1 only; no real payment traffic.

const ISSUER = "https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_PortalPool";
const SUB = "11111111-2222-3333-4444-555555555555";
const SECRET = "synthetic-callback-secret-0001";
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
  const nowMs = Date.now();
  const now = new Date().toISOString();
  const ddl = [
    `CREATE TABLE platform_identity_bindings (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL, issuer_ref TEXT NOT NULL,
      subject_ref TEXT NOT NULL, status TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, revoked_at_ms INTEGER)`,
    `CREATE TABLE checkout_fixture_recharge_offers (
      offer_ref TEXT PRIMARY KEY, paid_coin_units INTEGER NOT NULL,
      amount_minor INTEGER NOT NULL, currency TEXT NOT NULL, status TEXT NOT NULL)`,
    `CREATE TABLE platform_payment_orders (
      payment_order_ref TEXT PRIMARY KEY, account_id TEXT NOT NULL, offer_ref TEXT NOT NULL,
      create_idempotency_key_digest TEXT NOT NULL, create_request_digest TEXT NOT NULL
        CHECK (length(create_request_digest)=64),
      quote_version INTEGER NOT NULL CHECK (quote_version>0),
      expected_paid_coin_units INTEGER NOT NULL CHECK (expected_paid_coin_units>0),
      expected_bonus_coin_units INTEGER NOT NULL DEFAULT 0 CHECK (expected_bonus_coin_units>=0),
      bonus_wallet_operation_ref TEXT, bonus_wallet_lot_ref TEXT,
      amount_minor INTEGER NOT NULL CHECK (amount_minor>0),
      currency TEXT NOT NULL CHECK (length(currency)=3 AND currency=upper(currency)),
      currency_exponent INTEGER NOT NULL CHECK (currency_exponent BETWEEN 0 AND 9),
      quote_digest TEXT NOT NULL CHECK (length(quote_digest)=64),
      adapter_key TEXT NOT NULL, payment_method TEXT NOT NULL,
      merchant_binding_ref TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('created','entry_ready','pending',
        'payment_verified','credited','failed_no_charge',
        'reconciliation_required','expired')),
      latest_receipt_ref TEXT, wallet_operation_ref TEXT, wallet_lot_ref TEXT,
      provider_order_ref TEXT,
      expires_at TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE(account_id, create_idempotency_key_digest),
      CHECK (status<>'credited' OR (latest_receipt_ref IS NOT NULL
        AND wallet_operation_ref IS NOT NULL AND wallet_lot_ref IS NOT NULL
        AND provider_order_ref IS NOT NULL)))`,
    `CREATE TABLE platform_payment_receipts (
      receipt_ref TEXT PRIMARY KEY, payment_order_ref TEXT NOT NULL,
      attempt_ref TEXT NOT NULL, provider_request_ref TEXT NOT NULL,
      receipt_type TEXT NOT NULL CHECK (receipt_type IN
        ('create','query','capture','callback')),
      canonical_state TEXT NOT NULL CHECK (canonical_state IN
        ('entry_ready','pending','payment_succeeded','failed_no_charge',
         'reconciliation_required')),
      charge_certainty TEXT NOT NULL CHECK (charge_certainty IN
        ('unknown','possibly_charged','confirmed_no_charge','confirmed_charged')),
      provider_order_ref TEXT, provider_capture_ref TEXT, provider_event_ref TEXT,
      event_dedupe_key_digest TEXT UNIQUE, merchant_scope_digest TEXT,
      payload_digest TEXT, next_action_type TEXT, next_action_url TEXT,
      next_action_expires_at TEXT,
      verification_result TEXT NOT NULL CHECK (verification_result IN
        ('not_applicable','verified')),
      amount_minor INTEGER NOT NULL CHECK (amount_minor>0),
      currency TEXT NOT NULL, currency_exponent INTEGER NOT NULL,
      expected_paid_coin_units INTEGER NOT NULL CHECK (expected_paid_coin_units>0),
      accepted_at TEXT NOT NULL,
      UNIQUE(provider_request_ref, receipt_type),
      CHECK ((next_action_type IS NULL AND next_action_url IS NULL
          AND next_action_expires_at IS NULL)
        OR (next_action_type IS NOT NULL AND next_action_url IS NOT NULL
          AND next_action_expires_at IS NOT NULL)),
      CHECK ((verification_result='not_applicable'
          AND event_dedupe_key_digest IS NULL AND merchant_scope_digest IS NULL
          AND payload_digest IS NULL)
        OR (verification_result='verified'
          AND canonical_state='payment_succeeded'
          AND provider_order_ref IS NOT NULL AND provider_capture_ref IS NOT NULL
          AND event_dedupe_key_digest IS NOT NULL
          AND length(merchant_scope_digest)=64 AND length(payload_digest)=64)))`,
    `CREATE TABLE platform_referral_policies (
      policy_ref TEXT NOT NULL, version INTEGER NOT NULL, effective_at TEXT NOT NULL UNIQUE,
      policy_json TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(policy_ref, version))`,
    `CREATE TABLE platform_referral_profiles (
      account_id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, status TEXT NOT NULL,
      created_at TEXT NOT NULL)`,
    `CREATE TABLE platform_referral_bindings (
      account_id TEXT PRIMARY KEY, referrer_id TEXT, touch_digest TEXT,
      registered_at TEXT NOT NULL)`,
    `CREATE TABLE platform_referral_origins (
      account_id TEXT PRIMARY KEY, lot_ref TEXT NOT NULL UNIQUE,
      payment_order_ref TEXT NOT NULL UNIQUE, referrer_id TEXT,
      paid_units INTEGER NOT NULL, credited_at TEXT NOT NULL,
      policy_json TEXT, created_at TEXT NOT NULL)`,
    `CREATE TABLE platform_referral_accruals (
      account_id TEXT PRIMARY KEY, reward_units INTEGER NOT NULL, reward_lot_ref TEXT UNIQUE,
      confirmation_at TEXT NOT NULL, risk_approved INTEGER NOT NULL DEFAULT 0,
      refunded_paid_units INTEGER NOT NULL DEFAULT 0,
      reversed_units INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL,
      updated_at TEXT NOT NULL)`,
    `CREATE TABLE platform_referral_events (
      event_ref TEXT PRIMARY KEY, account_id TEXT NOT NULL, kind TEXT NOT NULL,
      digest TEXT NOT NULL, occurred_at TEXT NOT NULL)`,
    `CREATE TABLE platform_coin_commerce_refunds (
      refund_ref TEXT PRIMARY KEY, order_ref TEXT NOT NULL, account_id TEXT NOT NULL,
      amount_units INTEGER NOT NULL, idempotency_key_digest TEXT NOT NULL UNIQUE,
      request_digest TEXT NOT NULL, status TEXT NOT NULL, entitlement_ref TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE platform_entitlements (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL, plan TEXT NOT NULL,
      status TEXT NOT NULL, valid_from TEXT NOT NULL, valid_until TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  ];
  for (const sql of ddl) await f.db.prepare(sql).run();
  await f.db.batch([
    f.db.prepare(`INSERT INTO platform_identity_bindings VALUES
      ('idb_synth0001','acct','cognito-portal',?,'active',?,?,NULL)`)
      .bind(SUB, nowMs, nowMs),
    f.db.prepare("INSERT INTO checkout_fixture_recharge_offers VALUES('recharge100',100,1000,'CNY','published')"),
    f.db.prepare("INSERT INTO platform_accounts(id,status) VALUES('referrer','active')"),
    f.db.prepare("INSERT INTO platform_coin_wallets VALUES('wallet_ref','referrer','active',0,?,?)")
      .bind(now, now),
    f.db.prepare("INSERT INTO platform_referral_profiles VALUES('referrer','code-referrer','active',?)")
      .bind(now),
    f.db.prepare("INSERT INTO platform_referral_bindings VALUES('acct','referrer','touchdigest',?)")
      .bind(now),
    f.db.prepare(`INSERT INTO platform_referral_policies VALUES('policy1',1,'2026-01-01T00:00:00.000Z',?,'digest')`)
      .bind(JSON.stringify({ rateBps: 1000, confirmationDays: 0 })),
  ]);
  const env = {
    CONTROL_DB: f.db,
    COGNITO_PORTAL_ISSUER: ISSUER,
    COGNITO_PORTAL_CLIENT_IDS: "portalclient123",
    BUSINESS_WRITE_ISOLATION_MODE: "synthetic_only",
    SYNTHETIC_CALLBACK_SECRET: SECRET,
    CONTROL_PLANE_WRITE_TOKEN: "write-token-synthetic",
  };
  return { ...f, env };
}

function userRequest(path, body, key) {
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
function internalRequest(path, body) {
  return new Request("https://worker.test" + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer write-token-synthetic",
      "x-writer-epoch": "3",
    },
    body: JSON.stringify(body),
  });
}
function callbackRequest(fields, signature) {
  return new Request("https://worker.test/v1/internal/recharge/callback", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-writer-epoch": "3",
      "x-synthetic-signature": signature,
    },
    body: JSON.stringify(fields),
  });
}

test("recharge order + synthetic callback credits once; replay and bad signature fail closed", async (t) => {
  const { env, db } = await setup(t);
  const created = await handleCreateRechargeOrder(
    userRequest("/v1/me/recharge/orders", { offerRef: "recharge100" }, "recharge-key-001"), env, options);
  assert.equal(created.status, 201);
  const paymentOrder = (await created.json()).recharge.order;
  const replay = await handleCreateRechargeOrder(
    userRequest("/v1/me/recharge/orders", { offerRef: "recharge100" }, "recharge-key-001"), env, options);
  assert.equal(replay.status, 201);

  const fields = {
    paymentOrderRef: paymentOrder.orderRef, providerEventRef: "evt-0001",
    amountMinor: 1000, currency: "CNY",
  };
  const bad = await handleRechargeCallback(callbackRequest(fields, "0".repeat(64)), env);
  assert.equal(bad.status, 401);
  const good = await handleRechargeCallback(
    callbackRequest(fields, syntheticCallbackSignature(SECRET, fields)), env);
  assert.equal(good.status, 200);
  assert.equal((await good.json()).paymentOrder.status, "credited");
  const again = await handleRechargeCallback(
    callbackRequest(fields, syntheticCallbackSignature(SECRET, fields)), env);
  assert.equal(again.status, 200);
  assert.equal(again.headers.get("idempotency-replayed"), "true");
  const paid = await db.prepare(
    `SELECT sum(available_units) AS units FROM platform_coin_lots
     WHERE wallet_ref='wallet' AND coin_type='paid_coins'`).first();
  assert.equal(paid.units, 130); // 30 fixture + 100 credited, once
  // Real D1 column set is filled (runbook blocker 6): synthetic
  // rehearsal is labelled synthetic_fixture, never production.
  const orderRow = await db.prepare(
    "SELECT * FROM platform_payment_orders WHERE payment_order_ref=?")
    .bind(paymentOrder.orderRef).first();
  assert.equal(orderRow.quote_version, 1);
  assert.equal(orderRow.currency_exponent, 2);
  assert.match(orderRow.quote_digest, /^[a-f0-9]{64}$/);
  assert.equal(orderRow.adapter_key, "synthetic_fixture");
  assert.equal(orderRow.merchant_binding_ref, "synthetic_fixture");
  assert.equal(orderRow.provider_order_ref, paymentOrder.orderRef);
  const receiptRow = await db.prepare(
    "SELECT * FROM platform_payment_receipts WHERE payment_order_ref=?")
    .bind(paymentOrder.orderRef).first();
  assert.match(receiptRow.attempt_ref, /^attempt_callback:/);
  assert.match(receiptRow.provider_request_ref, /^synthetic_callback_[a-f0-9]{64}$/);
  assert.equal(receiptRow.charge_certainty, "confirmed_charged");
  assert.equal(receiptRow.verification_result, "verified");
  assert.equal(receiptRow.currency_exponent, 2);
  assert.equal(receiptRow.expected_paid_coin_units, 100);
  assert.match(receiptRow.merchant_scope_digest, /^[a-f0-9]{64}$/);
  assert.match(receiptRow.payload_digest, /^[a-f0-9]{64}$/);
});

test("first-recharge referral accrues pending, settles available, refund reverses", async (t) => {
  const { env, db } = await setup(t);
  const created = await handleCreateRechargeOrder(
    userRequest("/v1/me/recharge/orders", { offerRef: "recharge100" }, "recharge-key-002"), env, options);
  const paymentOrder = (await created.json()).recharge.order;
  const fields = {
    paymentOrderRef: paymentOrder.orderRef, providerEventRef: "evt-0002",
    amountMinor: 1000, currency: "CNY",
  };
  await handleRechargeCallback(
    callbackRequest(fields, syntheticCallbackSignature(SECRET, fields)), env);

  const accrued = await handleReferralStep(
    internalRequest("/v1/internal/referral/accrue", { accountId: "acct" }), env, "accrue");
  assert.equal(accrued.status, 200);
  assert.deepEqual((await accrued.json()).referral,
    { status: "pending", rewardUnits: 10, replayed: false });
  const settled = await handleReferralStep(
    internalRequest("/v1/internal/referral/settle", { accountId: "acct" }), env, "settle");
  assert.equal((await settled.json()).referral.status, "available");
  const reward = await db.prepare(
    `SELECT pending_units, available_units, reversed_units FROM platform_coin_lots
     WHERE wallet_ref='wallet_ref' AND coin_type='reward_coins'`).first();
  assert.deepEqual(reward, { pending_units: 0, available_units: 10, reversed_units: 0 });

  const reversed = await handleReferralStep(internalRequest("/v1/internal/referral/reverse", {
    accountId: "acct", cumulativeRefundedPaidUnits: 100, observationRef: "refund-obs-1",
  }), env, "reverse");
  assert.equal((await reversed.json()).referral.status, "reversed");
  const after = await db.prepare(
    `SELECT pending_units, available_units, reversed_units FROM platform_coin_lots
     WHERE wallet_ref='wallet_ref' AND coin_type='reward_coins'`).first();
  assert.deepEqual(after, { pending_units: 0, available_units: 0, reversed_units: 10 });
});

test("capture-after refund returns consumed units, revokes entitlement, replays once", async (t) => {
  const { env, db } = await setup(t);
  const now = new Date().toISOString();
  // Seed a captured order consuming 30 paid units.
  await db.batch([
    db.prepare(`UPDATE platform_coin_lots SET available_units=0, consumed_units=30,
      updated_at=? WHERE lot_ref='paid'`).bind(now),
    db.prepare(`INSERT INTO platform_coin_holds VALUES
      ('hold_r','wallet','product_purchase','order_r',30,'captured',?,?,?)`)
      .bind(now, now, now),
    db.prepare(`INSERT INTO platform_coin_hold_allocations VALUES
      ('alloc_r','hold_r','paid',1,30,?)`).bind(now),
    db.prepare(`INSERT INTO platform_coin_commerce_orders(order_ref,account_id,quote_ref,
      offer_version_ref,hold_ref,amount_units,offer_snapshot_json,allocation_snapshot_json,
      payment_status,cancel_until,created_at,updated_at)
      VALUES('order_r','acct','quotea','offerv1','hold_r',30,'{}','[]','captured',?,?,?)`)
      .bind(now, now, now),
    db.prepare(`INSERT INTO platform_coin_commerce_fulfillment_commands(command_ref,order_ref,
      account_id,payload_json,status,attempt_count,lease_generation,created_at,updated_at)
      VALUES('cmd_r','order_r','acct','{}','delivered',1,1,?,?)`).bind(now, now),
    db.prepare(`INSERT INTO platform_entitlements VALUES
      ('ent_r','acct','data_pack','active',?,?,?,?)`).bind(now, now, now, now),
  ]);
  const refunded = await handleRefundCheckout(
    userRequest("/v1/me/checkout/refund", { orderRef: "order_r" }, "refund-key-00001"), env, options);
  assert.equal(refunded.status, 200);
  const replay = await handleRefundCheckout(
    userRequest("/v1/me/checkout/refund", { orderRef: "order_r" }, "refund-key-00001"), env, options);
  assert.equal(replay.status, 200);
  assert.equal(replay.headers.get("idempotency-replayed"), "true");
  const lot = await db.prepare(
    "SELECT available_units, consumed_units FROM platform_coin_lots WHERE lot_ref='paid'").first();
  assert.deepEqual(lot, { available_units: 30, consumed_units: 0 });
  const entitlement = await db.prepare(
    "SELECT status FROM platform_entitlements WHERE id='ent_r'").first();
  assert.equal(entitlement.status, "revoked");
  // Accepted semantics: the commerce order status is not rewritten
  // by a refund; the refund record carries the fact.
  const order = await db.prepare(
    "SELECT payment_status FROM platform_coin_commerce_orders WHERE order_ref='order_r'").first();
  assert.equal(order.payment_status, "captured");
  const second = await handleRefundCheckout(
    userRequest("/v1/me/checkout/refund", { orderRef: "order_r" }, "refund-key-00002"), env, options);
  assert.equal(second.status, 409);
  assert.equal((await second.json()).error.code, "order_already_refunded");
});

test("legacy loaded order and receipt digests replay-hit under production codec", async (t) => {
  const { env, db } = await setup(t);
  const key = "synthetic-money-digest-key-00000001";
  env.MONEY_DIGEST_HMAC_KEY = key;
  const now = new Date().toISOString();
  const requestDigest = createHmac("sha256", "isolated fixtures only: not a migration key")
    .update("create_recharge_order\0acct\0recharge100").digest("hex");
  const orderDigest = await legacyLoadDigest({
    key, table: "platform_payment_orders",
    column: "create_idempotency_key", raw: "recharge-key-legacy",
  });
  await db.prepare(`INSERT INTO platform_payment_orders(payment_order_ref,
      account_id,offer_ref,create_idempotency_key_digest,create_request_digest,
      quote_version,expected_paid_coin_units,amount_minor,currency,
      currency_exponent,quote_digest,adapter_key,payment_method,
      merchant_binding_ref,status,expires_at,created_at,updated_at)
    VALUES('payorder_legacy','acct','recharge100',?,?,1,100,1000,'CNY',2,?,
      'xsd_v1','alipay','xsd_production_primary','created',?,?,?)`)
    .bind(orderDigest, requestDigest, "a".repeat(64), now, now, now).run();
  const replay = await handleCreateRechargeOrder(
    userRequest("/v1/me/recharge/orders", { offerRef: "recharge100" }, "recharge-key-legacy"),
    env, options);
  assert.equal(replay.status, 201);
  const legacyOrder = (await replay.json()).recharge.order;
  assert.equal(legacyOrder.orderRef, "payorder_legacy");
  assert.equal(legacyOrder.status, "expired");
  assert.equal(replay.headers.get("idempotency-replayed"), "true");

  const receiptDigest = await legacyLoadDigest({
    key, table: "platform_payment_receipts",
    column: "event_dedupe_key", raw: "evt-legacy",
  });
  await db.prepare(`INSERT INTO platform_payment_receipts(receipt_ref,
      payment_order_ref,attempt_ref,provider_request_ref,receipt_type,
      canonical_state,charge_certainty,provider_order_ref,provider_capture_ref,
      provider_event_ref,event_dedupe_key_digest,merchant_scope_digest,
      payload_digest,verification_result,amount_minor,currency,
      currency_exponent,expected_paid_coin_units,accepted_at)
    VALUES('payreceipt_legacy','payorder_legacy','attempt_callback:legacy',
      'xsd_callback_legacy','callback','payment_succeeded','confirmed_charged',
      'payorder_legacy','evt-legacy','evt-legacy',?,?,?,'verified',
      1000,'CNY',2,100,?)`)
    .bind(receiptDigest, "b".repeat(64), "c".repeat(64), now).run();
  const fields = {
    paymentOrderRef: "payorder_legacy", providerEventRef: "evt-legacy",
    amountMinor: 1000, currency: "CNY",
  };
  const before = await db.prepare(
    `SELECT coalesce(sum(available_units),0) AS units FROM platform_coin_lots
     WHERE wallet_ref='wallet' AND coin_type='paid_coins'`).first();
  const callbackReplay = await handleRechargeCallback(
    callbackRequest(fields, syntheticCallbackSignature(SECRET, fields)), env);
  assert.equal(callbackReplay.status, 200);
  assert.equal(callbackReplay.headers.get("idempotency-replayed"), "true");
  const after = await db.prepare(
    `SELECT coalesce(sum(available_units),0) AS units FROM platform_coin_lots
     WHERE wallet_ref='wallet' AND coin_type='paid_coins'`).first();
  assert.equal(after.units, before.units);
});

test("production recharge create: injected catalog + XSD entry, replay no re-call, missing config zero writes", async (t) => {
  const { env, db } = await setup(t);
  await db.prepare("DELETE FROM checkout_candidate_marker").run();
  const prod = { ...env,
    BUSINESS_WRITE_ISOLATION_MODE: "production",
    BUSINESS_WRITE_PRODUCTION_ENABLED: "true", MONEY_PAYMENT_PROVIDER: "xsd",
    RECHARGE_OFFER_CATALOG_JSON: JSON.stringify([
      { offerRef: "coins_10", coinUnits: 100, currency: "CNY", amountMinor: 1000, provider: "xsd" }]),
    XSD_MERCHANT_ID: "synthetic-merchant-1",
    XSD_CALLBACK_SECRET: "synthetic-xsd-secret-0001",
    XSD_PAYMENT_METHOD: "alipay",
    XSD_NOTIFY_URL: "https://agent-control.example.test/api/callback/v1/recharge/xsd",
    XSD_RETURN_URL: "https://portal.example.test/wallet",
  };
  let calls = 0; let seenBody = "";
  const fetchImpl = async (url, init) => {
    calls += 1; seenBody = init.body;
    // Workers fetch throws on redirect:"error" without the
    // fetch_redirect_error compat flag; must stay "manual".
    assert.equal(init.redirect, "manual");
    assert.equal(url, "https://www.xsd8866.com/api/gaia/unifiedorder");
    return new Response(JSON.stringify({ code: "200", error: "ok",
      datas: { code_url: "https://www.xsd8866.com/pay/synthetic-1" } }),
      { headers: { "content-type": "application/json" } });
  };
  const created = await handleCreateRechargeOrder(
    userRequest("/v1/me/recharge/orders", { offerRef: "coins_10" }, "recharge-prod-001"),
    prod, { ...options, fetchImpl });
  assert.equal(created.status, 201);
  const order = (await created.json()).recharge.order;
  assert.equal(order.status, "entry_ready");
  assert.equal(order.adapterKey, "xsd_v1");
  assert.equal(order.nextAction.url, "https://www.xsd8866.com/pay/synthetic-1");
  // 0055 + bonus-key gate: with RECHARGE_BONUS_ENABLED off (this
  // env) the create response stays the exact pre-0055 17-field
  // contract -- the pinned bonus snapshot lives only in the
  // stored row, never as an 18th key the exact-key-set
  // mobile/Android parsers would reject.
  assert.equal(Object.keys(order).length, 17);
  assert.equal("expectedBonusCoinUnits" in order, false);
  assert.match(seenBody, /channel=1917/);
  assert.match(seenBody, /amount=10\.00/);
  const receipt = await db.prepare(
    "SELECT * FROM platform_payment_receipts WHERE payment_order_ref=?")
    .bind(order.orderRef).first();
  assert.equal(receipt.receipt_type, "create");
  assert.equal(receipt.canonical_state, "entry_ready");
  assert.equal(receipt.next_action_type, null);
  assert.equal(receipt.next_action_url, null);
  const replay = await handleCreateRechargeOrder(
    userRequest("/v1/me/recharge/orders", { offerRef: "coins_10" }, "recharge-prod-001"),
    prod, { ...options, fetchImpl });
  assert.equal(replay.status, 201);
  assert.equal(calls, 1);
  const before = (await db.prepare(
    "SELECT count(*) AS n FROM platform_payment_orders").first()).n;
  const unconfigured = await handleCreateRechargeOrder(
    userRequest("/v1/me/recharge/orders", { offerRef: "coins_10" }, "recharge-prod-002"),
    { ...prod, RECHARGE_OFFER_CATALOG_JSON: undefined }, { ...options, fetchImpl });
  assert.equal(unconfigured.status, 503);
  assert.equal((await db.prepare(
    "SELECT count(*) AS n FROM platform_payment_orders").first()).n, before);
});

test("production recharge create with bonus switch on: order carries expectedBonusCoinUnits (18 fields)", async (t) => {
  const { env, db } = await setup(t);
  await db.prepare("DELETE FROM checkout_candidate_marker").run();
  const prod = { ...env,
    BUSINESS_WRITE_ISOLATION_MODE: "production",
    BUSINESS_WRITE_PRODUCTION_ENABLED: "true", MONEY_PAYMENT_PROVIDER: "xsd",
    RECHARGE_BONUS_ENABLED: "true",
    RECHARGE_OFFER_CATALOG_JSON: JSON.stringify([
      { offerRef: "coins_10", coinUnits: 100, currency: "CNY", amountMinor: 1000, provider: "xsd", bonusCoinUnits: 15 }]),
    XSD_MERCHANT_ID: "synthetic-merchant-1",
    XSD_CALLBACK_SECRET: "synthetic-xsd-secret-0001",
    XSD_PAYMENT_METHOD: "alipay",
    XSD_NOTIFY_URL: "https://agent-control.example.test/api/callback/v1/recharge/xsd",
    XSD_RETURN_URL: "https://portal.example.test/wallet",
  };
  const fetchImpl = async (url, init) => {
    assert.equal(init.redirect, "manual");
    assert.equal(url, "https://www.xsd8866.com/api/gaia/unifiedorder");
    return new Response(JSON.stringify({ code: "200", error: "ok",
      datas: { code_url: "https://www.xsd8866.com/pay/synthetic-bonus-on" } }),
      { headers: { "content-type": "application/json" } });
  };
  const created = await handleCreateRechargeOrder(
    userRequest("/v1/me/recharge/orders", { offerRef: "coins_10" }, "recharge-bonus-on-001"),
    prod, { ...options, fetchImpl });
  assert.equal(created.status, 201);
  const order = (await created.json()).recharge.order;
  assert.equal(order.status, "entry_ready");
  assert.equal(Object.keys(order).length, 18);
  assert.equal(order.expectedBonusCoinUnits, 15);
  // The projection value is the snapshot pinned in the stored row.
  const stored = await db.prepare(
    "SELECT expected_bonus_coin_units FROM platform_payment_orders WHERE payment_order_ref=?")
    .bind(order.orderRef).first();
  assert.equal(stored.expected_bonus_coin_units, 15);
  // Same-key replay projects the same 18-field shape.
  const replay = await handleCreateRechargeOrder(
    userRequest("/v1/me/recharge/orders", { offerRef: "coins_10" }, "recharge-bonus-on-001"),
    prod, { ...options, fetchImpl });
  assert.equal(replay.status, 201);
  const replayOrder = (await replay.json()).recharge.order;
  assert.equal(Object.keys(replayOrder).length, 18);
  assert.equal(replayOrder.expectedBonusCoinUnits, 15);
});

test("production recharge recovery: failed XSD entry leaves created, same-key replay obtains entry", async (t) => {
  const { env, db } = await setup(t);
  await db.prepare("DELETE FROM checkout_candidate_marker").run();
  const prod = { ...env,
    BUSINESS_WRITE_ISOLATION_MODE: "production",
    BUSINESS_WRITE_PRODUCTION_ENABLED: "true", MONEY_PAYMENT_PROVIDER: "xsd",
    RECHARGE_OFFER_CATALOG_JSON: JSON.stringify([
      { offerRef: "coins_10", coinUnits: 10, currency: "CNY", amountMinor: 1000, provider: "xsd" }]),
    XSD_MERCHANT_ID: "synthetic-merchant-1",
    XSD_CALLBACK_SECRET: "synthetic-xsd-secret-0001",
    XSD_PAYMENT_METHOD: "alipay",
    XSD_NOTIFY_URL: "https://agent-control.example.test/api/callback/v1/recharge/xsd",
    XSD_RETURN_URL: "https://portal.example.test/wallet",
  };
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    if (calls === 1) {
      return new Response(JSON.stringify({ code: "500", error: "synthetic provider failure", datas: {} }),
        { headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ code: "200", error: "ok",
      datas: { code_url: "https://www.xsd8866.com/pay/synthetic-recovery" } }),
      { headers: { "content-type": "application/json" } });
  };
  const first = await handleCreateRechargeOrder(
    userRequest("/v1/me/recharge/orders", { offerRef: "coins_10" }, "recharge-prod-recovery"),
    prod, { ...options, fetchImpl });
  assert.notEqual(first.status, 201);
  const stuck = await db.prepare(
    "SELECT status FROM platform_payment_orders").first();
  assert.equal(stuck.status, "created");
  const replay = await handleCreateRechargeOrder(
    userRequest("/v1/me/recharge/orders", { offerRef: "coins_10" }, "recharge-prod-recovery"),
    prod, { ...options, fetchImpl });
  assert.equal(replay.status, 201);
  assert.equal(calls, 2);
  const order = (await replay.json()).recharge.order;
  assert.equal(order.status, "entry_ready");
  assert.equal(order.nextAction.url, "https://www.xsd8866.com/pay/synthetic-recovery");
  assert.equal((await db.prepare(
    "SELECT count(*) AS n FROM platform_payment_orders").first()).n, 1);
});

// Circuit breaker vs idempotent replay (#1255 P1s): a
// committed order whose response was lost must still replay
// while its channel is circuit-open -- the replay is a pure
// read and never touches the channel. A new create on the
// open channel is refused 503 with zero writes, and a
// same-key request with a different shape keeps its definite
// 409 instead of being masked by the circuit 503.
const CIRCUIT_TABLE_DDL = `CREATE TABLE platform_payment_circuit_state (
  channel TEXT PRIMARY KEY CHECK (channel IN ('wechat_pay', 'alipay')),
  state TEXT NOT NULL CHECK (state IN ('open', 'closed')),
  opened_at TEXT,
  opened_source_kind TEXT CHECK (opened_source_kind IS NULL
    OR opened_source_kind IN ('payment_probe', 'payment_gateway')),
  closed_at TEXT,
  close_source TEXT,
  updated_at TEXT NOT NULL)`;

async function openAlipayCircuit(db) {
  const now = new Date().toISOString();
  await db.prepare(
    `INSERT INTO platform_payment_circuit_state
       (channel, state, opened_at, opened_source_kind, updated_at)
     VALUES ('alipay', 'open', ?, 'payment_probe', ?)`)
    .bind(now, now).run();
}

test("production recharge create: circuit open replays committed order, refuses new create", async (t) => {
  const { env, db } = await setup(t);
  await db.prepare("DELETE FROM checkout_candidate_marker").run();
  await db.prepare(CIRCUIT_TABLE_DDL).run();
  const prod = { ...env,
    BUSINESS_WRITE_ISOLATION_MODE: "production",
    BUSINESS_WRITE_PRODUCTION_ENABLED: "true", MONEY_PAYMENT_PROVIDER: "xsd",
    RECHARGE_OFFER_CATALOG_JSON: JSON.stringify([
      { offerRef: "coins_10", coinUnits: 100, currency: "CNY", amountMinor: 1000, provider: "xsd" },
      { offerRef: "coins_30", coinUnits: 300, currency: "CNY", amountMinor: 3000, provider: "xsd" }]),
    XSD_MERCHANT_ID: "synthetic-merchant-1",
    XSD_CALLBACK_SECRET: "synthetic-xsd-secret-0001",
    XSD_PAYMENT_METHOD: "alipay",
    XSD_NOTIFY_URL: "https://agent-control.example.test/api/callback/v1/recharge/xsd",
    XSD_RETURN_URL: "https://portal.example.test/wallet",
  };
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return new Response(JSON.stringify({ code: "200", error: "ok",
      datas: { code_url: "https://www.xsd8866.com/pay/synthetic-circuit" } }),
      { headers: { "content-type": "application/json" } });
  };
  const created = await handleCreateRechargeOrder(
    userRequest("/v1/me/recharge/orders", { offerRef: "coins_10" }, "recharge-circuit-001"),
    prod, { ...options, fetchImpl });
  assert.equal(created.status, 201);
  const order = (await created.json()).recharge.order;
  assert.equal(order.status, "entry_ready");
  assert.equal(calls, 1);
  // The alipay circuit opens AFTER the order committed.
  await openAlipayCircuit(db);
  // Same-key replay: pure read of the stored order -- no 503,
  // no new provider call.
  const replay = await handleCreateRechargeOrder(
    userRequest("/v1/me/recharge/orders", { offerRef: "coins_10" }, "recharge-circuit-001"),
    prod, { ...options, fetchImpl });
  assert.equal(replay.status, 201);
  assert.equal(replay.headers.get("idempotency-replayed"), "true");
  assert.equal((await replay.json()).recharge.order.orderRef, order.orderRef);
  assert.equal(calls, 1);
  // A new create on the open channel is refused before any
  // order row exists.
  const refused = await handleCreateRechargeOrder(
    userRequest("/v1/me/recharge/orders", { offerRef: "coins_10" }, "recharge-circuit-002"),
    prod, { ...options, fetchImpl });
  assert.equal(refused.status, 503);
  assert.equal((await refused.json()).error.code,
    "payment_channel_temporarily_unavailable");
  assert.equal(calls, 1);
  assert.equal((await db.prepare(
    "SELECT count(*) AS n FROM platform_payment_orders").first()).n, 1);
  // Same key, different request shape: the definite 409 wins
  // over the circuit 503.
  const reused = await handleCreateRechargeOrder(
    userRequest("/v1/me/recharge/orders", { offerRef: "coins_30" }, "recharge-circuit-001"),
    prod, { ...options, fetchImpl });
  assert.equal(reused.status, 409);
  assert.equal((await reused.json()).error.code, "idempotency_key_reused");
});

test("production recharge create: circuit open still refuses recovery that needs a provider entry", async (t) => {
  const { env, db } = await setup(t);
  await db.prepare("DELETE FROM checkout_candidate_marker").run();
  await db.prepare(CIRCUIT_TABLE_DDL).run();
  const prod = { ...env,
    BUSINESS_WRITE_ISOLATION_MODE: "production",
    BUSINESS_WRITE_PRODUCTION_ENABLED: "true", MONEY_PAYMENT_PROVIDER: "xsd",
    RECHARGE_OFFER_CATALOG_JSON: JSON.stringify([
      { offerRef: "coins_10", coinUnits: 10, currency: "CNY", amountMinor: 1000, provider: "xsd" }]),
    XSD_MERCHANT_ID: "synthetic-merchant-1",
    XSD_CALLBACK_SECRET: "synthetic-xsd-secret-0001",
    XSD_PAYMENT_METHOD: "alipay",
    XSD_NOTIFY_URL: "https://agent-control.example.test/api/callback/v1/recharge/xsd",
    XSD_RETURN_URL: "https://portal.example.test/wallet",
  };
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    if (calls === 1) {
      return new Response(JSON.stringify({ code: "500", error: "synthetic provider failure", datas: {} }),
        { headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ code: "200", error: "ok",
      datas: { code_url: "https://www.xsd8866.com/pay/synthetic-circuit-recovery" } }),
      { headers: { "content-type": "application/json" } });
  };
  const first = await handleCreateRechargeOrder(
    userRequest("/v1/me/recharge/orders", { offerRef: "coins_10" }, "recharge-circuit-recovery"),
    prod, { ...options, fetchImpl });
  assert.notEqual(first.status, 201);
  assert.equal((await db.prepare(
    "SELECT status FROM platform_payment_orders").first()).status, "created");
  await openAlipayCircuit(db);
  // This replay would re-request the provider entry, so the
  // circuit refusal still applies and no entry call is made.
  // The refusal carries the order-pending code, NOT the plain
  // circuit code: an order exists under this key, and the
  // client keys its intent handling off the code -- the plain
  // code would make it clear the intent and orphan the order.
  const refused = await handleCreateRechargeOrder(
    userRequest("/v1/me/recharge/orders", { offerRef: "coins_10" }, "recharge-circuit-recovery"),
    prod, { ...options, fetchImpl });
  assert.equal(refused.status, 503);
  assert.equal((await refused.json()).error.code,
    "payment_channel_unavailable_order_pending");
  assert.equal(calls, 1);
  // Circuit closes: the same-key recovery proceeds as before.
  const now = new Date().toISOString();
  await db.prepare(
    `UPDATE platform_payment_circuit_state
     SET state='closed', closed_at=?, close_source='probe_recovered'
     WHERE channel='alipay'`).bind(now).run();
  const recovered = await handleCreateRechargeOrder(
    userRequest("/v1/me/recharge/orders", { offerRef: "coins_10" }, "recharge-circuit-recovery"),
    prod, { ...options, fetchImpl });
  assert.equal(recovered.status, 201);
  assert.equal(calls, 2);
  assert.equal((await recovered.json()).recharge.order.status, "entry_ready");
});

// Parameterized circuit-refusal contract (#1290 P1 residual):
// the 503 code is the only signal the client has for whether
// an order exists under its idempotency key, so it must
// distinguish the replay kinds exactly -- "none" (no order;
// the client clears its intent and the next click takes a
// fresh key) vs "needs_entry" (an order committed but its
// entry is still owed; the client preserves the intent so the
// created order stays recoverable with the same key). Either
// refusal happens before any provider entry call and before
// any new order row.
for (const scenario of [
  {
    kind: "none",
    expectedCode: "payment_channel_temporarily_unavailable",
    expectedOrders: 0,
    expectedCalls: 0,
  },
  {
    kind: "needs_entry",
    expectedCode: "payment_channel_unavailable_order_pending",
    expectedOrders: 1,
    expectedCalls: 1,
  },
]) {
  test(`production recharge create: circuit refusal code distinguishes ${scenario.kind}`, async (t) => {
    const { env, db } = await setup(t);
    await db.prepare("DELETE FROM checkout_candidate_marker").run();
    await db.prepare(CIRCUIT_TABLE_DDL).run();
    const prod = { ...env,
      BUSINESS_WRITE_ISOLATION_MODE: "production",
      BUSINESS_WRITE_PRODUCTION_ENABLED: "true", MONEY_PAYMENT_PROVIDER: "xsd",
      RECHARGE_OFFER_CATALOG_JSON: JSON.stringify([
        { offerRef: "coins_10", coinUnits: 10, currency: "CNY", amountMinor: 1000, provider: "xsd" }]),
      XSD_MERCHANT_ID: "synthetic-merchant-1",
      XSD_CALLBACK_SECRET: "synthetic-xsd-secret-0001",
      XSD_PAYMENT_METHOD: "alipay",
      XSD_NOTIFY_URL: "https://agent-control.example.test/api/callback/v1/recharge/xsd",
      XSD_RETURN_URL: "https://portal.example.test/wallet",
    };
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      // The provider entry fails: a create commits its order
      // row but the order stays 'created' (the needs_entry
      // precondition).
      return new Response(JSON.stringify({ code: "500", error: "synthetic provider failure", datas: {} }),
        { headers: { "content-type": "application/json" } });
    };
    const key = `recharge-circuit-code-${scenario.kind}`;
    if (scenario.kind === "needs_entry") {
      const first = await handleCreateRechargeOrder(
        userRequest("/v1/me/recharge/orders", { offerRef: "coins_10" }, key),
        prod, { ...options, fetchImpl });
      assert.notEqual(first.status, 201);
      assert.equal((await db.prepare(
        "SELECT status FROM platform_payment_orders").first()).status, "created");
    }
    await openAlipayCircuit(db);
    const refused = await handleCreateRechargeOrder(
      userRequest("/v1/me/recharge/orders", { offerRef: "coins_10" }, key),
      prod, { ...options, fetchImpl });
    assert.equal(refused.status, 503);
    assert.equal((await refused.json()).error.code, scenario.expectedCode);
    assert.equal(calls, scenario.expectedCalls);
    assert.equal((await db.prepare(
      "SELECT count(*) AS n FROM platform_payment_orders").first()).n,
      scenario.expectedOrders);
  });
}

// Recovery retry must use a fresh suffixed provider ref (XSD
// answers a same-mch_order_no retry with 重复订单 and no entry),
// the FIRST failure diag must survive later retry failures, and
// the suffixed callback must map back to the internal order and
// credit exactly once. A callback naming the first attempt's ref
// (real mismatch against the stored recovery ref) still conflicts.
for (const method of ["alipay", "wechat_pay"]) {
  test(`production recharge recovery (${method}): suffixed provider ref, first diag kept, callback credits once`, async (t) => {
    const { env, db } = await setup(t);
    await db.prepare("DELETE FROM checkout_candidate_marker").run();
    const prod = { ...env,
      BUSINESS_WRITE_ISOLATION_MODE: "production",
      BUSINESS_WRITE_PRODUCTION_ENABLED: "true", MONEY_PAYMENT_PROVIDER: "xsd",
      RECHARGE_OFFER_CATALOG_JSON: JSON.stringify([
        { offerRef: "coins_30", coinUnits: 30, currency: "CNY", amountMinor: 3000, provider: "xsd" }]),
      XSD_MERCHANT_ID: "synthetic-merchant-1",
      XSD_CALLBACK_SECRET: "synthetic-xsd-secret-0001",
      XSD_MERCHANT_SCOPE_DIGEST: "d".repeat(64),
      XSD_PAYMENT_METHOD: method,
      XSD_NOTIFY_URL: "https://agent-control.example.test/api/callback/v1/recharge/xsd",
      XSD_RETURN_URL: "https://portal.example.test/wallet",
    };
    const mchRefs = [];
    let calls = 0;
    const fetchImpl = async (url, init) => {
      calls += 1;
      mchRefs.push(new URLSearchParams(init.body).get("mch_order_no"));
      if (calls === 1) {
        return new Response(JSON.stringify(
          { code: "400", error: "首次失败原因甲", datas: {} }),
          { headers: { "content-type": "application/json" } });
      }
      if (calls === 2) {
        return new Response(JSON.stringify(
          { code: "400", error: "重复订单", datas: {} }),
          { headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ code: "200", error: "ok",
        datas: { code_url: method === "wechat_pay"
          ? "weixin://wxpay/bizpayurl?pr=synthetic-recovery"
          : "https://www.xsd8866.com/pay/synthetic-recovery" } }),
        { headers: { "content-type": "application/json" } });
    };
    const key = `recharge-prod-recovery-suffix-${method}`;
    const body = { offerRef: "coins_30", paymentMethod: method };
    const first = await handleCreateRechargeOrder(
      userRequest("/v1/me/recharge/orders", body, key),
      prod, { ...options, fetchImpl });
    assert.notEqual(first.status, 201);
    const stuck1 = await db.prepare(
      "SELECT payment_order_ref, status, provider_order_ref FROM platform_payment_orders").first();
    assert.equal(stuck1.status, "created");
    assert.match(stuck1.provider_order_ref, /^diag-provider-code400-/);
    const firstDiag = stuck1.provider_order_ref;
    const second = await handleCreateRechargeOrder(
      userRequest("/v1/me/recharge/orders", body, key),
      prod, { ...options, fetchImpl });
    assert.notEqual(second.status, 201);
    const stuck2 = await db.prepare(
      "SELECT status, provider_order_ref FROM platform_payment_orders").first();
    assert.equal(stuck2.status, "created");
    // First diag survives the retry failure.
    assert.equal(stuck2.provider_order_ref, firstDiag);
    const third = await handleCreateRechargeOrder(
      userRequest("/v1/me/recharge/orders", body, key),
      prod, { ...options, fetchImpl });
    assert.equal(third.status, 201);
    const order = (await third.json()).recharge.order;
    assert.equal(order.status, "entry_ready");
    // First attempt used the internal ref; each recovery used a
    // distinct suffixed ref.
    assert.equal(mchRefs[0], stuck1.payment_order_ref);
    const suffixRe = new RegExp(
      `^${stuck1.payment_order_ref}-r[a-f0-9]{8}$`);
    assert.match(mchRefs[1], suffixRe);
    assert.match(mchRefs[2], suffixRe);
    assert.notEqual(mchRefs[1], mchRefs[2]);
    const ready = await db.prepare(
      "SELECT provider_order_ref FROM platform_payment_orders").first();
    assert.equal(ready.provider_order_ref, mchRefs[2]);
    assert.equal(order.providerOrderRef, mchRefs[2]);
    const paidBefore = (await db.prepare(
      `SELECT coalesce(sum(available_units),0) AS units FROM platform_coin_lots
       WHERE wallet_ref='wallet' AND coin_type='paid_coins'`).first()).units;
    const callback = (mchOrderNo, partnerOrderId) => {
      const fields = {
        mch_order_no: mchOrderNo, partnerorderid: partnerOrderId,
        status: "1", mchId: "synthetic-merchant-1", amount: "30.00",
      };
      fields.sign = xsdFormSignature(fields, "synthetic-xsd-secret-0001");
      return handleXsdRechargeCallback(new Request(
        "https://agent-control.example.test/v1/internal/recharge/callback/xsd",
        { method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams(fields).toString() }), prod);
    };
    // Callback for the first attempt's ref: real mismatch, zero credit.
    const mismatch = await callback(mchRefs[0], `evt-suffix-mismatch-${method}`);
    assert.equal(mismatch.status, 409);
    // Callback for the recovery ref credits the internal order once.
    const ok = await callback(mchRefs[2], `evt-suffix-ok-${method}`);
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), "SUCCESS");
    const credited = await db.prepare(
      "SELECT status, provider_order_ref FROM platform_payment_orders").first();
    assert.equal(credited.status, "credited");
    assert.equal(credited.provider_order_ref, mchRefs[2]);
    const paidAfter = (await db.prepare(
      `SELECT coalesce(sum(available_units),0) AS units FROM platform_coin_lots
       WHERE wallet_ref='wallet' AND coin_type='paid_coins'`).first()).units;
    assert.equal(paidAfter, paidBefore + 30);
    // Duplicate callback replay-hits, no double credit.
    const dup = await callback(mchRefs[2], `evt-suffix-ok-${method}`);
    assert.equal(dup.status, 200);
    const paidDup = (await db.prepare(
      `SELECT coalesce(sum(available_units),0) AS units FROM platform_coin_lots
       WHERE wallet_ref='wallet' AND coin_type='paid_coins'`).first()).units;
    assert.equal(paidDup, paidAfter);
  });
}

test("production refund gate: flag closed zero writes, flag open refunds once", async (t) => {
  const { env, db } = await setup(t);
  const now = new Date().toISOString();
  await db.batch([
    db.prepare(`UPDATE platform_coin_lots SET available_units=0, consumed_units=30,
      updated_at=? WHERE lot_ref='paid'`).bind(now),
    db.prepare(`INSERT INTO platform_coin_holds VALUES
      ('hold_p','wallet','product_purchase','order_p',30,'captured',?,?,?)`)
      .bind(now, now, now),
    db.prepare(`INSERT INTO platform_coin_hold_allocations VALUES
      ('alloc_p','hold_p','paid',1,30,?)`).bind(now),
    db.prepare(`INSERT INTO platform_coin_commerce_orders(order_ref,account_id,quote_ref,
      offer_version_ref,hold_ref,amount_units,offer_snapshot_json,allocation_snapshot_json,
      payment_status,cancel_until,created_at,updated_at)
      VALUES('order_p','acct','quotea','offerv1','hold_p',30,'{}','[]','captured',?,?,?)`)
      .bind(now, now, now),
  ]);
  await db.prepare("DELETE FROM checkout_candidate_marker").run();
  const prod = { ...env,
    BUSINESS_WRITE_ISOLATION_MODE: "production",
    BUSINESS_WRITE_PRODUCTION_ENABLED: "true", MONEY_PAYMENT_PROVIDER: "xsd",
    MONEY_DIGEST_HMAC_KEY: "synthetic-money-digest-key-00000001",
  };
  // Domain switch absent (default closed): 503, zero writes.
  const closed = await handleRefundCheckout(
    userRequest("/v1/me/checkout/refund", { orderRef: "order_p" }, "refund-prod-00001"),
    prod, options);
  assert.equal(closed.status, 503);
  assert.equal((await closed.json()).error.code, "business_write_not_enabled");
  assert.equal((await db.prepare(
    "SELECT count(*) AS n FROM platform_coin_commerce_refunds").first()).n, 0);
  // Switch open but no digest key: fail closed, still zero writes.
  const noCodec = await handleRefundCheckout(
    userRequest("/v1/me/checkout/refund", { orderRef: "order_p" }, "refund-prod-00001"),
    { ...prod, REFUND_WRITE_PRODUCTION_ENABLED: "true",
      MONEY_DIGEST_HMAC_KEY: undefined }, options);
  assert.equal(noCodec.status, 503);
  assert.equal((await db.prepare(
    "SELECT count(*) AS n FROM platform_coin_commerce_refunds").first()).n, 0);
  // Switch open: refund lands once, replay hits, digest is not the
  // fixture construction.
  const open = { ...prod, REFUND_WRITE_PRODUCTION_ENABLED: "true" };
  const refunded = await handleRefundCheckout(
    userRequest("/v1/me/checkout/refund", { orderRef: "order_p" }, "refund-prod-00001"),
    open, options);
  assert.equal(refunded.status, 200);
  const replay = await handleRefundCheckout(
    userRequest("/v1/me/checkout/refund", { orderRef: "order_p" }, "refund-prod-00001"),
    open, options);
  assert.equal(replay.status, 200);
  assert.equal(replay.headers.get("idempotency-replayed"), "true");
  const lot = await db.prepare(
    "SELECT available_units, consumed_units FROM platform_coin_lots WHERE lot_ref='paid'").first();
  assert.deepEqual(lot, { available_units: 30, consumed_units: 0 });
  const row = await db.prepare(
    "SELECT idempotency_key_digest FROM platform_coin_commerce_refunds").first();
  const fixtureDigest = createHmac("sha256", "isolated fixtures only: not a migration key")
    .update("refund_key\0refund-prod-00001").digest("hex");
  assert.notEqual(row.idempotency_key_digest, fixtureDigest);
  assert.match(row.idempotency_key_digest, /^[a-f0-9]{64}$/);
});

test("wechat recharge: channel 1923, aggregate QR page + sibling jump, bad method 400", async (t) => {
  const { env, db } = await setup(t);
  await db.prepare("DELETE FROM checkout_candidate_marker").run();
  const prod = { ...env,
    BUSINESS_WRITE_ISOLATION_MODE: "production",
    BUSINESS_WRITE_PRODUCTION_ENABLED: "true", MONEY_PAYMENT_PROVIDER: "xsd",
    RECHARGE_OFFER_CATALOG_JSON: JSON.stringify([
      { offerRef: "coins_30", coinUnits: 30, currency: "CNY", amountMinor: 3000, provider: "xsd" }]),
    XSD_MERCHANT_ID: "synthetic-merchant-1",
    XSD_CALLBACK_SECRET: "synthetic-xsd-secret-0001",
    XSD_PAYMENT_METHOD: "alipay",
    XSD_NOTIFY_URL: "https://agent-control.example.test/api/callback/v1/recharge/xsd",
    XSD_RETURN_URL: "https://portal.example.test/wallet",
    MONEY_DIGEST_HMAC_KEY: "synthetic-money-digest-key-00000001",
  };
  const bodies = [];
  const seenMchOrderNos = new Set();
  // Real provider shapes: alipay returns an XSD-hosted https
  // page, WeChat native returns a weixin:// QR payload. The
  // old fixture returned https for both, which hid the
  // production rejection of every WeChat entry. XSD also
  // registers each mch_order_no: a second unifiedorder with
  // the same number answers code 400 重复订单 with no entry
  // (2026-12-26 aggregate same-method white screen). The old
  // fixture always succeeded, which hid that too.
  const fetchImpl = async (url, init) => {
    bodies.push(init.body);
    const mchOrderNo = new URLSearchParams(init.body).get("mch_order_no");
    if (seenMchOrderNos.has(mchOrderNo)) {
      return new Response(JSON.stringify({ code: "400", error: "重复订单" }),
        { headers: { "content-type": "application/json" } });
    }
    seenMchOrderNos.add(mchOrderNo);
    const codeUrl = init.body.includes("channel=1923")
      ? "weixin://wxpay/bizpayurl?pr=synthetic-pr-token-1"
      : "https://www.xsd8866.com/pay/synthetic-agg";
    return new Response(JSON.stringify({ code: "200", error: "ok",
      datas: { code_url: codeUrl } }),
      { headers: { "content-type": "application/json" } });
  };
  const bad = await handleCreateRechargeOrder(
    userRequest("/v1/me/recharge/orders",
      { offerRef: "coins_30", paymentMethod: "paypal" }, "recharge-wechat-bad"),
    prod, { ...options, fetchImpl });
  assert.equal(bad.status, 400);
  const created = await handleCreateRechargeOrder(
    userRequest("/v1/me/recharge/orders",
      { offerRef: "coins_30", paymentMethod: "wechat_pay" }, "recharge-wechat-001"),
    prod, { ...options, fetchImpl });
  assert.equal(created.status, 201);
  const order = (await created.json()).recharge.order;
  assert.equal(order.paymentMethod, "wechat_pay");
  assert.equal(order.status, "entry_ready");
  assert.equal(order.nextAction.url,
    "weixin://wxpay/bizpayurl?pr=synthetic-pr-token-1");
  assert.match(bodies.at(-1), /channel=1923/);
  assert.ok(order.nextAction.aggregateUrl.startsWith("https://agent-control.flinkvpn.com/pay/recharge/" + order.orderRef + "?t="));
  const agg = new URL(order.nextAction.aggregateUrl);
  const pageRes = await handleAggregatePay(
    new Request("https://worker.test" + agg.pathname + agg.search),
    prod, order.orderRef, { fetchImpl });
  assert.equal(pageRes.status, 200);
  const html = await pageRes.text();
  assert.match(html, /微信支付/);
  assert.match(html, /支付宝支付/);
  const forged = await handleAggregatePay(
    new Request("https://worker.test" + agg.pathname + "?t=" + "0".repeat(40)),
    prod, order.orderRef, { fetchImpl });
  assert.equal(forged.status, 403);
  // WeChat scan on a wechat order: same-method must NOT
  // re-call XSD with the registered mch_order_no (重复订单);
  // a sibling wechat order carries a fresh number and the
  // redirect is the strict weixin:// native payload.
  const jump = await handleAggregatePay(
    new Request("https://worker.test" + agg.pathname + agg.search + "&m=wechat_pay"),
    prod, order.orderRef, { fetchImpl });
  assert.equal(jump.status, 302);
  assert.equal(jump.headers.get("location"),
    "weixin://wxpay/bizpayurl?pr=synthetic-pr-token-1");
  // Alipay scan: sibling alipay order, channel 1917.
  const cross = await handleAggregatePay(
    new Request("https://worker.test" + agg.pathname + agg.search + "&m=alipay"),
    prod, order.orderRef, { fetchImpl });
  assert.equal(cross.status, 302);
  assert.match(bodies.at(-1), /channel=1917/);
  const sibling = await db.prepare(
    `SELECT payment_method, status FROM platform_payment_orders
     WHERE payment_order_ref<>? AND payment_method='alipay'`)
    .bind(order.orderRef).first();
  assert.equal(sibling.payment_method, "alipay");
  assert.equal(sibling.status, "entry_ready");
  // Repeat scan: the replayed sibling has no stored entry URL,
  // so it chains to a fresh sibling instead of re-calling XSD
  // with a registered number. Still 302, never 支付暂不可用.
  const crossAgain = await handleAggregatePay(
    new Request("https://worker.test" + agg.pathname + agg.search + "&m=alipay"),
    prod, order.orderRef, { fetchImpl });
  assert.equal(crossAgain.status, 302);
  assert.equal(crossAgain.headers.get("location"),
    "https://www.xsd8866.com/pay/synthetic-agg");
  // Scans 3-7 on the same channel: traversing the existing
  // sibling chain must not eat the budget for the next link
  // (a 4-attempt cap white-screened scan 5). All 302.
  for (let scan = 3; scan <= 7; scan += 1) {
    const again = await handleAggregatePay(
      new Request("https://worker.test" + agg.pathname + agg.search + "&m=alipay"),
      prod, order.orderRef, { fetchImpl });
    assert.equal(again.status, 302, `alipay scan ${scan}`);
  }
  // Original + wechat sibling + 7 alipay siblings; every XSD
  // call carried a distinct mch_order_no (the mock 400s
  // duplicates, so reaching here proves none was reused).
  assert.equal((await db.prepare(
    "SELECT count(*) AS n FROM platform_payment_orders").first()).n, 9);
  assert.equal(seenMchOrderNos.size, bodies.length);
  // #1182 P1: the Portal polls the ORIGINAL order; a credited
  // aggregate sibling must read back as credited on it, for
  // either channel, or settlement feedback never completes.
  const detail = async (ref) => {
    const res = await handleMyRechargeOrder(
      new Request("https://worker.test/v1/me/recharge/orders/" + ref, {
        headers: { authorization: `Bearer ${jwt()}` },
      }), prod, options, ref);
    assert.equal(res.status, 200);
    return (await res.json()).recharge.order;
  };
  assert.equal((await detail(order.orderRef)).status, "entry_ready");
  const creditSibling = async (method, lotRef) => {
    await db.prepare(
      `UPDATE platform_payment_orders SET status='credited',
         latest_receipt_ref=?, wallet_operation_ref=?,
         wallet_lot_ref=?, provider_order_ref=?
       WHERE payment_order_ref = (
         SELECT payment_order_ref FROM platform_payment_orders
          WHERE payment_order_ref<>? AND payment_method=?
          ORDER BY rowid DESC LIMIT 1)`)
      .bind("rcpt-" + lotRef, "wop-" + lotRef, lotRef,
        "prov-" + lotRef, order.orderRef, method).run();
  };
  await creditSibling("wechat_pay", "lot-sib-wechat");
  const wechatPaid = await detail(order.orderRef);
  assert.equal(wechatPaid.status, "credited");
  assert.equal(wechatPaid.orderRef, order.orderRef);
  assert.equal(wechatPaid.paymentMethod, "wechat_pay");
  assert.equal(wechatPaid.walletLotRef, "lot-sib-wechat");
  // Deepest alipay link credited too: chain walk reaches it
  // and it wins (alipay chain is resolved first).
  await creditSibling("alipay", "lot-sib-alipay");
  const alipayPaid = await detail(order.orderRef);
  assert.equal(alipayPaid.status, "credited");
  assert.equal(alipayPaid.orderRef, order.orderRef);
  assert.equal(alipayPaid.paymentMethod, "alipay");
  assert.equal(alipayPaid.walletLotRef, "lot-sib-alipay");
  // Exact linkage only: a fresh unrelated order stays unpaid
  // despite the credited siblings above.
  const other = await handleCreateRechargeOrder(
    userRequest("/v1/me/recharge/orders",
      { offerRef: "coins_30", paymentMethod: "alipay" }, "recharge-agg-other-001"),
    prod, { ...options, fetchImpl });
  assert.equal(other.status, 201);
  const otherOrder = (await other.json()).recharge.order;
  assert.equal((await detail(otherOrder.orderRef)).status, "entry_ready");
});

test("relay aggregate pay route: token query canonical, junk rejected", () => {
  const token = "a".repeat(40);
  const ok = resolveRelayMoneyRoute("/pay/recharge/payorder_1", `?m=wechat_pay&t=${token}`);
  assert.equal(ok.kind, "aggregate_pay");
  assert.equal(ok.workerPath, `/pay/recharge/payorder_1?t=${token}&m=wechat_pay`);
  assert.equal(resolveRelayMoneyRoute("/pay/recharge/payorder_1", "?t=short"), null);
  assert.equal(resolveRelayMoneyRoute("/pay/recharge/payorder_1", `?t=${token}&m=paypal`), null);
  assert.equal(resolveRelayMoneyRoute("/pay/recharge/payorder_1", `?t=${token}&x=1`), null);
  assert.deepEqual(
    relayForwardHeaders("aggregate_pay", { "user-agent": "MicroMessenger", cookie: "x" }),
    { "user-agent": "MicroMessenger" });
});

test("relay aggregate pay handler: no ingress key, page + redirect headers pass", async () => {
  const token = "b".repeat(40);
  // No AGENT_FRONT_SECRET configured and none sent: the scanner
  // carries only the HMAC token, which the Worker verifies.
  const env = {
    CF_ACCESS_CLIENT_ID: "synthetic-access-id",
    CF_ACCESS_CLIENT_SECRET: "synthetic-access-secret",
    WORKER_ORIGIN: "https://worker.example.test",
  };
  const seen = [];
  const page = createRelayMoneyHandler({ env, fetchImpl: async (url) => {
    seen.push(String(url));
    return new Response("<html>pay</html>", { status: 200, headers: {
      "content-type": "text/html; charset=utf-8",
      "referrer-policy": "no-referrer",
      "x-upstream-internal": "must-not-pass",
    } });
  } });
  const pageRes = await page(new Request(
    `https://relay.example.test/pay/recharge/payorder_1?t=${token}`));
  assert.equal(pageRes.status, 200);
  assert.equal(pageRes.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(pageRes.headers.get("referrer-policy"), "no-referrer");
  assert.equal(pageRes.headers.get("x-upstream-internal"), null);
  assert.equal(seen[0],
    `https://worker.example.test/pay/recharge/payorder_1?t=${token}`);
  const jump = createRelayMoneyHandler({ env, fetchImpl: async () =>
    new Response(null, { status: 302, headers: {
      location: "https://www.xsd8866.com/pay/synthetic-agg",
      "referrer-policy": "no-referrer",
    } }) });
  const jumpRes = await jump(new Request(
    `https://relay.example.test/pay/recharge/payorder_1?t=${token}&m=alipay`));
  assert.equal(jumpRes.status, 302);
  assert.equal(jumpRes.headers.get("location"),
    "https://www.xsd8866.com/pay/synthetic-agg");
  assert.equal(jumpRes.headers.get("referrer-policy"), "no-referrer");
});

test("xsdEntryUrl: wechat payload only for wechat_pay, hosted https on xsd host family", () => {
  const wechat = "weixin://wxpay/bizpayurl?pr=AbC123._~%=-xyz";
  assert.equal(xsdEntryUrl(wechat, "wechat_pay"), wechat);
  assert.equal(xsdEntryUrl(wechat, "alipay"), null);
  assert.equal(xsdEntryUrl(wechat, undefined), null);
  // Production payload differs from the first fix's assumed
  // exact shape (2026-12-24: still 12/12 rejected after #1170):
  // extra parameters, broader token charset, fragment, and
  // cashier subdomains are accepted within safety bounds.
  for (const ok of [
    "weixin://wxpay/bizpayurl?pr=abc&extra=1",
    "weixin://wxpay/bizpayurl?pr=ab+cd/ef==",
    "weixin://wxpay/bizpayurl?pr=abc#frag",
    "https://pay.xsd8866.com/cashier/1",
    "https://www.xsd8866.com/pay/1#/route",
  ]) {
    assert.equal(xsdEntryUrl(ok, "wechat_pay"), ok, ok);
  }
  const hosted = "https://www.xsd8866.com/pay/synthetic-1";
  assert.equal(xsdEntryUrl(hosted, "alipay"), hosted);
  assert.equal(xsdEntryUrl(hosted, "wechat_pay"), hosted);
  for (const bad of [
    "weixin://wxpay/bizpayurl",
    "weixin://wxpay/bizpayurl?pr=",
    "weixin://wxpay/bizpayurl?x=abc",
    "weixin://wxpay/other?pr=abc",
    "weixin://evil.example/bizpayurl?pr=abc",
    "weixin://user@wxpay/bizpayurl?pr=abc",
    "weixin://wxpay:443/bizpayurl?pr=abc",
    "weixin://wxpay/bizpayurl?pr=ab c",
    "weixin://wxpay/bizpayurl?pr=ab\"c",
    "https://evil.example/pay/1",
    "https://xsd8866.com.evil.example/pay/1",
    "https://evilxsd8866.com/pay/1",
    "http://www.xsd8866.com/pay/1",
    "javascript:alert(1)",
    "",
    null,
    42,
  ]) {
    assert.equal(xsdEntryUrl(bad, "wechat_pay"), null, String(bad));
    assert.equal(xsdEntryUrl(bad, "alipay"), null, String(bad));
  }
});

test("xsdEntryFailureShape carries provider error text hex-encoded", () => {
  const shape = xsdEntryFailureShape("provider",
    { code: "400", error: "商户号不对" }, null);
  assert.match(shape, /^diag-provider-code400-none-none-none-qnone-len0-e[0-9a-f]+$/);
  const hex = shape.split("-e").at(-1);
  assert.equal(Buffer.from(hex, "hex").toString("utf8"), "商户号不对");
});

// #1171 P1: a diag-* failure shape stored in provider_order_ref is
// diagnostics, not provider identity. A legitimate callback after a
// local create timeout/parse failure must still credit, settlement
// must overwrite the diag value with the real provider ref, and the
// diag value must never be projected as providerOrderRef. A real
// mismatched provider ref still conflicts.
for (const diagRef of [
  "diag-provider-code400-weixin-wxpay-bizpayurl-qpr-len42-enone",
  "diag-fetch-codeTypeError-none-none-none-qnone-len0-enone",
]) {
  test(`callback credits despite stored diag provider ref (${diagRef.slice(0, 24)}...)`, async (t) => {
    const { env, db } = await setup(t);
    const key = `recharge-key-diag-${diagRef.length}`;
    const created = await handleCreateRechargeOrder(
      userRequest("/v1/me/recharge/orders", { offerRef: "recharge100" }, key),
      env, options);
    assert.equal(created.status, 201);
    const paymentOrder = (await created.json()).recharge.order;
    await db.prepare(
      "UPDATE platform_payment_orders SET provider_order_ref=? WHERE payment_order_ref=?")
      .bind(diagRef, paymentOrder.orderRef).run();
    const replay = await handleCreateRechargeOrder(
      userRequest("/v1/me/recharge/orders", { offerRef: "recharge100" }, key),
      env, options);
    assert.equal(replay.status, 201);
    assert.equal((await replay.json()).recharge.order.providerOrderRef, null);
    const fields = {
      paymentOrderRef: paymentOrder.orderRef,
      providerEventRef: `evt-diag-${diagRef.length}`,
      amountMinor: 1000, currency: "CNY",
    };
    const good = await handleRechargeCallback(
      callbackRequest(fields, syntheticCallbackSignature(SECRET, fields)), env);
    assert.equal(good.status, 200);
    assert.equal((await good.json()).paymentOrder.status, "credited");
    const row = await db.prepare(
      "SELECT status, provider_order_ref FROM platform_payment_orders WHERE payment_order_ref=?")
      .bind(paymentOrder.orderRef).first();
    assert.equal(row.status, "credited");
    assert.equal(row.provider_order_ref, paymentOrder.orderRef);
    const paid = await db.prepare(
      `SELECT sum(available_units) AS units FROM platform_coin_lots
       WHERE wallet_ref='wallet' AND coin_type='paid_coins'`).first();
    assert.equal(paid.units, 130);
  });
}

test("callback still conflicts on a real mismatched provider ref", async (t) => {
  const { env, db } = await setup(t);
  const created = await handleCreateRechargeOrder(
    userRequest("/v1/me/recharge/orders", { offerRef: "recharge100" },
      "recharge-key-diag-mismatch"), env, options);
  const paymentOrder = (await created.json()).recharge.order;
  await db.prepare(
    "UPDATE platform_payment_orders SET provider_order_ref=? WHERE payment_order_ref=?")
    .bind("payorder_someone_else", paymentOrder.orderRef).run();
  const fields = {
    paymentOrderRef: paymentOrder.orderRef, providerEventRef: "evt-diag-mismatch",
    amountMinor: 1000, currency: "CNY",
  };
  const conflict = await handleRechargeCallback(
    callbackRequest(fields, syntheticCallbackSignature(SECRET, fields)), env);
  assert.equal(conflict.status, 409);
  const row = await db.prepare(
    "SELECT status, provider_order_ref FROM platform_payment_orders WHERE payment_order_ref=?")
    .bind(paymentOrder.orderRef).first();
  assert.equal(row.status, "created");
  assert.equal(row.provider_order_ref, "payorder_someone_else");
});

test("wechat amount policy: 10/100 rejected before order row + provider, alipay 10 ok, aggregate hides wechat", async (t) => {
  const { env, db } = await setup(t);
  await db.prepare("DELETE FROM checkout_candidate_marker").run();
  const prod = { ...env,
    BUSINESS_WRITE_ISOLATION_MODE: "production",
    BUSINESS_WRITE_PRODUCTION_ENABLED: "true", MONEY_PAYMENT_PROVIDER: "xsd",
    RECHARGE_OFFER_CATALOG_JSON: JSON.stringify([10, 30, 50, 100].map((units) => ({
      offerRef: `coins_${units}`, coinUnits: units, currency: "CNY",
      amountMinor: units * 100, provider: "xsd" }))),
    XSD_MERCHANT_ID: "synthetic-merchant-1",
    XSD_CALLBACK_SECRET: "synthetic-xsd-secret-0001",
    XSD_PAYMENT_METHOD: "alipay",
    XSD_NOTIFY_URL: "https://agent-control.example.test/api/callback/v1/recharge/xsd",
    XSD_RETURN_URL: "https://portal.example.test/wallet",
    MONEY_DIGEST_HMAC_KEY: "synthetic-money-digest-key-00000001",
  };
  const bodies = [];
  const fetchImpl = async (url, init) => {
    bodies.push(init.body);
    const codeUrl = init.body.includes("channel=1923")
      ? "weixin://wxpay/bizpayurl?pr=synthetic-pr-token-2"
      : "https://www.xsd8866.com/pay/synthetic-agg-2";
    return new Response(JSON.stringify({ code: "200", error: "ok",
      datas: { code_url: codeUrl } }),
      { headers: { "content-type": "application/json" } });
  };
  for (const units of [10, 100]) {
    const rejected = await handleCreateRechargeOrder(
      userRequest("/v1/me/recharge/orders",
        { offerRef: `coins_${units}`, paymentMethod: "wechat_pay" },
        `recharge-wechat-amount-${units}`),
      prod, { ...options, fetchImpl });
    assert.equal(rejected.status, 400);
    const body = await rejected.json();
    assert.equal(body.error.code, "wechat_amount_not_supported");
    assert.match(body.error.message, /微信支付仅支持30\/50元/);
  }
  // Zero order rows, zero provider calls for the rejected amounts.
  assert.equal((await db.prepare(
    "SELECT count(*) AS n FROM platform_payment_orders").first()).n, 0);
  assert.equal(bodies.length, 0);
  // WeChat 30/50 and Alipay 10 all pass.
  for (const [units, method] of [[30, "wechat_pay"], [50, "wechat_pay"], [10, "alipay"]]) {
    const created = await handleCreateRechargeOrder(
      userRequest("/v1/me/recharge/orders",
        { offerRef: `coins_${units}`, paymentMethod: method },
        `recharge-amount-ok-${units}-${method}`),
      prod, { ...options, fetchImpl });
    assert.equal(created.status, 201, `${method} ${units}`);
    assert.equal((await created.json()).recharge.order.status, "entry_ready");
  }
  // Aggregate page of the 10 CNY Alipay order: no WeChat button,
  // no WeChat auto-jump, direct wechat jump refused readably.
  const alipayOrder = await db.prepare(
    "SELECT payment_order_ref FROM platform_payment_orders WHERE amount_minor=1000").first();
  const { aggregatePayUrl } = await import("../src/aggregate-pay.mjs");
  const row = await db.prepare(
    "SELECT expires_at FROM platform_payment_orders WHERE payment_order_ref=?")
    .bind(alipayOrder.payment_order_ref).first();
  const aggUrl = await aggregatePayUrl(prod, "https://agent-control.flinkvpn.com", {
    orderRef: alipayOrder.payment_order_ref, expiresAt: row.expires_at,
    status: "entry_ready", nextAction: { url: "https://www.xsd8866.com/pay/x" } });
  const agg = new URL(aggUrl);
  const pageRes = await handleAggregatePay(
    new Request("https://worker.test" + agg.pathname + agg.search),
    prod, alipayOrder.payment_order_ref, { fetchImpl });
  assert.equal(pageRes.status, 200);
  const html = await pageRes.text();
  assert.match(html, /支付宝支付/);
  assert.match(html, /微信支付仅支持30\/50元/);
  assert.doesNotMatch(html, /m=wechat_pay/);
  const jump = await handleAggregatePay(
    new Request("https://worker.test" + agg.pathname + agg.search + "&m=wechat_pay"),
    prod, alipayOrder.payment_order_ref, { fetchImpl });
  assert.equal(jump.status, 400);
  assert.match(await jump.text(), /微信支付仅支持30\/50元/);
  // No sibling WeChat order was created by the refused jump.
  assert.equal((await db.prepare(
    "SELECT count(*) AS n FROM platform_payment_orders WHERE amount_minor=1000 AND payment_method='wechat_pay'").first()).n, 0);
});
