import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { fixture } from "./fixtures/checkout-fixture.mjs";
import { resolveMoneyWriteGate } from "../src/business-write-gate.mjs";
import { verifyXsdCallback, xsdFormSignature } from "../src/xsd-callback.mjs";
import {
  handleIssueQuote, handleSchedulerTick, handleSubscriptionDistribute, handleXsdRechargeCallback,
} from "../src/business-write-routes.mjs";

globalThis.crypto ??= webcrypto;

// Money batch (Yi ruling 2026-12-08): production gate fail-closed,
// XSD callback verification/idempotency, entitlement command stays
// pending. Synthetic fixture D1 + synthetic secrets only.

const MERCHANT = "synthetic-merchant-1";
const SECRET = "synthetic-xsd-secret-0001";

function fakeDb({ authority = "D1", phase = "D1_ACTIVE", epoch = 3, marker = null } = {}) {
  return {
    prepare(sql) {
      return {
        bind() { return this; },
        async first() {
          if (sql.includes("platform_writer_authority")) return { authority, phase, epoch };
          if (sql.includes("checkout_candidate_marker")) {
            if (marker === "missing-table") throw new Error("no such table");
            return marker ? { mode: marker } : null;
          }
          return null;
        },
      };
    },
    async batch() { return []; },
  };
}
const prodEnv = (db, over = {}) => ({
  CONTROL_DB: db,
  BUSINESS_WRITE_ISOLATION_MODE: "production",
  BUSINESS_WRITE_PRODUCTION_ENABLED: "true",
  MONEY_PAYMENT_PROVIDER: "xsd",
  ...over,
});

test("production gate: full configuration resolves production epoch", async () => {
  const gate = await resolveMoneyWriteGate(prodEnv(fakeDb()), { allowProduction: true });
  assert.deepEqual(gate, { mode: "production", epoch: 3 });
  // No marker table at all (real D1 shape) is also production-clean.
  const gate2 = await resolveMoneyWriteGate(
    prodEnv(fakeDb({ marker: "missing-table" })), { allowProduction: true });
  assert.equal(gate2.mode, "production");
});

test("production gate: half-open / mis-open fails closed", async () => {
  const cases = [
    prodEnv(fakeDb(), { BUSINESS_WRITE_PRODUCTION_ENABLED: undefined }),
    prodEnv(fakeDb(), { BUSINESS_WRITE_PRODUCTION_ENABLED: "1" }),
    prodEnv(fakeDb(), { MONEY_PAYMENT_PROVIDER: "chaojipay" }),
    prodEnv(fakeDb(), { MONEY_PAYMENT_PROVIDER: undefined }),
    prodEnv(fakeDb(), { BUSINESS_WRITE_ISOLATION_MODE: "Production" }),
    prodEnv(fakeDb(), { BUSINESS_WRITE_ISOLATION_MODE: undefined }),
    prodEnv(fakeDb({ authority: "BWH", phase: "BWH_ACTIVE" })),
    prodEnv(fakeDb({ phase: "FROZEN" })),
    prodEnv(fakeDb({ marker: "synthetic_only" })),
    prodEnv(fakeDb({ marker: "unknown_mode" })),
    prodEnv(fakeDb(), { BUSINESS_WRITE_EXPECTED_EPOCH: "4" }),
    prodEnv(fakeDb(), { BUSINESS_WRITE_EXPECTED_EPOCH: "x" }),
  ];
  for (const env of cases) {
    await assert.rejects(
      resolveMoneyWriteGate(env, { allowProduction: true }),
      (error) => typeof error.code === "string");
  }
  // Synthetic-only surfaces never accept the production gate.
  await assert.rejects(
    resolveMoneyWriteGate(prodEnv(fakeDb()), { allowProduction: false }),
    (error) => error.code === "business_write_not_enabled");
  // Matching epoch pin passes.
  const gate = await resolveMoneyWriteGate(
    prodEnv(fakeDb(), { BUSINESS_WRITE_EXPECTED_EPOCH: "3" }), { allowProduction: true });
  assert.equal(gate.epoch, 3);
});

test("synthetic gate still requires the synthetic marker", async () => {
  const env = { CONTROL_DB: fakeDb({ marker: "synthetic_only" }),
    BUSINESS_WRITE_ISOLATION_MODE: "synthetic_only" };
  assert.equal((await resolveMoneyWriteGate(env)).mode, "synthetic");
  await assert.rejects(
    resolveMoneyWriteGate({ ...env, CONTROL_DB: fakeDb() }),
    (error) => error.code === "checkout_isolation_required");
});

function xsdBody(over = {}) {
  const fields = {
    mch_order_no: "payorder_test1", partnerorderid: "xsd-event-1",
    status: "1", mchId: MERCHANT, amount: "10.00", ...over,
  };
  fields.sign = xsdFormSignature(fields, SECRET);
  return new URLSearchParams(fields).toString();
}

test("xsd callback verification: good sign, bad sign, pending, wrong merchant", () => {
  const fact = verifyXsdCallback({
    rawBody: xsdBody(), merchantId: MERCHANT, merchantSecret: SECRET });
  assert.deepEqual(fact, {
    paymentOrderRef: "payorder_test1",
    providerEventRef: "xsd_callback_xsd-event-1",
    amountMinor: 1000, currency: "CNY",
  });
  const tampered = xsdBody().replace("amount=10.00", "amount=99.00");
  assert.throws(
    () => verifyXsdCallback({ rawBody: tampered, merchantId: MERCHANT, merchantSecret: SECRET }),
    (error) => error.code === "callback_signature_invalid");
  assert.throws(
    () => verifyXsdCallback({ rawBody: xsdBody({ status: "-1" }), merchantId: MERCHANT, merchantSecret: SECRET }),
    (error) => error.code === "payment_not_succeeded");
  // Query-interface success status "3" is not a callback success.
  assert.throws(
    () => verifyXsdCallback({ rawBody: xsdBody({ status: "3" }), merchantId: MERCHANT, merchantSecret: SECRET }),
    (error) => error.code === "payment_reconciliation_required");
  assert.throws(
    () => verifyXsdCallback({ rawBody: xsdBody({ mchId: "other-merchant" }), merchantId: MERCHANT, merchantSecret: SECRET }),
    (error) => error.code === "callback_body_invalid");
  assert.throws(
    () => verifyXsdCallback({ rawBody: xsdBody(), merchantId: MERCHANT, merchantSecret: "short" }),
    (error) => error.code === "callback_secret_required");
});

async function paymentFixture(t) {
  const f = await fixture(t);
  const now = new Date().toISOString();
  for (const sql of [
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
  ]) await f.db.prepare(sql).run();
  await f.db.prepare(
    `INSERT INTO platform_payment_orders VALUES
     ('payorder_test1','acct','offer1','key-1','digest',100,1000,'CNY','created',
      NULL,NULL,NULL,?,?,?)`).bind(now, now, now).run();
  // Production-bound D1 carries no synthetic marker.
  await f.db.prepare("DELETE FROM checkout_candidate_marker").run();
  return f;
}
const xsdEnv = (db, over = {}) => prodEnv(db, {
  XSD_MERCHANT_ID: MERCHANT, XSD_CALLBACK_SECRET: SECRET, ...over });
const xsdRequest = (body) => new Request(
  "https://worker.invalid/v1/internal/recharge/callback/xsd",
  { method: "POST", body, headers: { "content-type": "application/x-www-form-urlencoded" } });
const paidUnits = async (db) => (await db.prepare(
  `SELECT coalesce(sum(available_units),0) AS units FROM platform_coin_lots
   WHERE coin_type='paid_coins'`).first()).units;

test("xsd callback credits once in production gate; replay and bad sign credit zero", async (t) => {
  const f = await paymentFixture(t);
  const before = await paidUnits(f.db);
  const bad = await handleXsdRechargeCallback(
    xsdRequest(xsdBody().replace("amount=10.00", "amount=99.00")), xsdEnv(f.db));
  assert.equal(bad.status, 401);
  assert.equal(await paidUnits(f.db), before);

  const ok = await handleXsdRechargeCallback(xsdRequest(xsdBody()), xsdEnv(f.db));
  assert.equal(ok.status, 200);
  assert.equal(await paidUnits(f.db), before + 100);

  const replay = await handleXsdRechargeCallback(xsdRequest(xsdBody()), xsdEnv(f.db));
  assert.equal(replay.status, 200);
  assert.equal(replay.headers.get("idempotency-replayed"), "true");
  assert.equal(await paidUnits(f.db), before + 100);

  // Same provider event, different amount: conflict, zero extra credit.
  const conflict = await handleXsdRechargeCallback(
    xsdRequest(xsdBody({ amount: "11.00" })), xsdEnv(f.db));
  assert.equal(conflict.status, 409);
  assert.equal(await paidUnits(f.db), before + 100);
});

test("xsd callback half-open production gate credits zero", async (t) => {
  const f = await paymentFixture(t);
  const before = await paidUnits(f.db);
  for (const over of [
    { BUSINESS_WRITE_PRODUCTION_ENABLED: "false" },
    { MONEY_PAYMENT_PROVIDER: "paypal_sandbox" },
    { XSD_CALLBACK_SECRET: undefined },
  ]) {
    const res = await handleXsdRechargeCallback(xsdRequest(xsdBody()), xsdEnv(f.db, over));
    assert.equal(res.status, 503, JSON.stringify(over));
  }
  assert.equal(await paidUnits(f.db), before);
});

test("checkout and scheduler stay synthetic-only in production; subscription stays synthetic-only", async (t) => {
  const f = await paymentFixture(t);
  const env = prodEnv(f.db, { CONTROL_PLANE_WRITE_TOKEN: "synthetic-write-token-0001" });
  const tick = await handleSchedulerTick(new Request(
    "https://worker.invalid/v1/internal/checkout/scheduler/tick",
    { method: "POST", headers: { authorization: "Bearer synthetic-write-token-0001" } }),
    env, { notifier: { notify: async () => { throw new Error("must not deliver"); } } });
  // Capture still depends on synthetic fixture quote grants, so the
  // scheduler must not run under the production gate yet.
  assert.equal(tick.status, 503);

  const quote = await handleIssueQuote(new Request(
    "https://worker.invalid/v1/me/checkout/quote",
    { method: "POST", headers: { "idempotency-key": "quote-key-0000000001" },
      body: JSON.stringify({ offerRef: "offer1" }) }), env);
  assert.equal(quote.status, 503);

  const distribute = await handleSubscriptionDistribute(new Request(
    "https://worker.invalid/v1/internal/subscription/distribute",
    { method: "POST",
      headers: { authorization: "Bearer synthetic-write-token-0001",
        "idempotency-key": "distribute-key-0000001" },
      body: JSON.stringify({ accountId: "acct" }) }), env);
  assert.equal(distribute.status, 503);
});
