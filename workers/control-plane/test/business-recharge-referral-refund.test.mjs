import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, createSign, generateKeyPairSync, webcrypto } from "node:crypto";
import { fixture } from "./fixtures/checkout-fixture.mjs";
import { resetCognitoJwksCacheForTests } from "../src/cognito-verifier.mjs";
import {
  handleCreateRechargeOrder, handleRechargeCallback, handleReferralStep,
  handleRefundCheckout,
} from "../src/business-write-routes.mjs";
import { syntheticCallbackSignature } from "../src/commerce/recharge-referral-refund-isolated.mjs";
import { legacyLoadDigest } from "../src/money-digest-construction.mjs";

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
      create_idempotency_key_digest TEXT NOT NULL, create_request_digest TEXT NOT NULL,
      expected_paid_coin_units INTEGER NOT NULL, amount_minor INTEGER NOT NULL,
      currency TEXT NOT NULL, status TEXT NOT NULL, latest_receipt_ref TEXT,
      wallet_operation_ref TEXT, wallet_lot_ref TEXT,
      expires_at TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE(account_id, create_idempotency_key_digest))`,
    `CREATE TABLE platform_payment_receipts (
      receipt_ref TEXT PRIMARY KEY, payment_order_ref TEXT NOT NULL,
      receipt_type TEXT NOT NULL, canonical_state TEXT NOT NULL,
      provider_event_ref TEXT, event_dedupe_key_digest TEXT UNIQUE,
      amount_minor INTEGER NOT NULL, currency TEXT NOT NULL, accepted_at TEXT NOT NULL)`,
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
  const { paymentOrder } = await created.json();
  const replay = await handleCreateRechargeOrder(
    userRequest("/v1/me/recharge/orders", { offerRef: "recharge100" }, "recharge-key-001"), env, options);
  assert.equal(replay.status, 200);

  const fields = {
    paymentOrderRef: paymentOrder.ref, providerEventRef: "evt-0001",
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
});

test("first-recharge referral accrues pending, settles available, refund reverses", async (t) => {
  const { env, db } = await setup(t);
  const created = await handleCreateRechargeOrder(
    userRequest("/v1/me/recharge/orders", { offerRef: "recharge100" }, "recharge-key-002"), env, options);
  const { paymentOrder } = await created.json();
  const fields = {
    paymentOrderRef: paymentOrder.ref, providerEventRef: "evt-0002",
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
  await db.prepare(`INSERT INTO platform_payment_orders VALUES
    ('payorder_legacy','acct','recharge100',?,?,100,1000,'CNY','created',
     NULL,NULL,NULL,?,?,?)`)
    .bind(orderDigest, requestDigest, now, now, now).run();
  const replay = await handleCreateRechargeOrder(
    userRequest("/v1/me/recharge/orders", { offerRef: "recharge100" }, "recharge-key-legacy"),
    env, options);
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).paymentOrder.ref, "payorder_legacy");
  assert.equal(replay.headers.get("idempotency-replayed"), "true");

  const receiptDigest = await legacyLoadDigest({
    key, table: "platform_payment_receipts",
    column: "event_dedupe_key", raw: "evt-legacy",
  });
  await db.prepare(`INSERT INTO platform_payment_receipts VALUES
    ('payreceipt_legacy','payorder_legacy','callback','payment_succeeded',
     'evt-legacy',?,1000,'CNY',?)`).bind(receiptDigest, now).run();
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
