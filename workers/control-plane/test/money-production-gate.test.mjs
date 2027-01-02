import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { fixture } from "./fixtures/checkout-fixture.mjs";
import { resolveMoneyWriteGate } from "../src/business-write-gate.mjs";
import { verifyXsdCallback, xsdFormSignature } from "../src/xsd-callback.mjs";
import {
  handleIssueQuote, handleSchedulerTick, handleSubscriptionDistribute, handleXsdRechargeCallback, handleRechargeReconcile,
} from "../src/business-write-routes.mjs";

globalThis.crypto ??= webcrypto;

// Money batch (Yi ruling 2026-12-08): production gate fail-closed,
// XSD callback verification/idempotency, entitlement command stays
// pending. Synthetic fixture D1 + synthetic secrets only.

const MERCHANT = "synthetic-merchant-1";
const SECRET = "synthetic-xsd-secret-0001";

function fakeDb({ global = { authority: "D1", phase: "D1_ACTIVE", epoch: 21 },
  agent = { authority: "D1", phase: "D1_ACTIVE", epoch: 3 }, marker = null } = {}) {
  return {
    prepare(sql) {
      return {
        bind() { return this; },
        async first() {
          // The money gate reads the GLOBAL row now (batch 4): the
          // fake answers the global table with epoch 21 and keeps
          // the old Agent row at 3, so every assertion below proves
          // the gate takes the global value, not the Agent one.
          if (sql.includes("platform_writer_authority_global")) {
            if (global === "missing-table") throw new Error("no such table");
            return global;
          }
          if (sql.includes("platform_writer_authority")) return agent;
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
  // Global row D1/D1_ACTIVE/21 is injected; the old Agent row (3)
  // is never read.
  const gate = await resolveMoneyWriteGate(prodEnv(fakeDb()), { allowProduction: true });
  assert.deepEqual(gate, { mode: "production", epoch: 21 });
  // No marker table at all (real D1 shape) is also production-clean.
  const gate2 = await resolveMoneyWriteGate(
    prodEnv(fakeDb({ marker: "missing-table" })), { allowProduction: true });
  assert.equal(gate2.mode, "production");
  assert.equal(gate2.epoch, 21);
});

test("production gate: half-open / mis-open fails closed", async () => {
  const cases = [
    prodEnv(fakeDb(), { BUSINESS_WRITE_PRODUCTION_ENABLED: undefined }),
    prodEnv(fakeDb(), { BUSINESS_WRITE_PRODUCTION_ENABLED: "1" }),
    prodEnv(fakeDb(), { MONEY_PAYMENT_PROVIDER: "chaojipay" }),
    prodEnv(fakeDb(), { MONEY_PAYMENT_PROVIDER: undefined }),
    prodEnv(fakeDb(), { BUSINESS_WRITE_ISOLATION_MODE: "Production" }),
    prodEnv(fakeDb(), { BUSINESS_WRITE_ISOLATION_MODE: undefined }),
    prodEnv(fakeDb({ global: { authority: "BWH", phase: "BWH_ACTIVE", epoch: 21 } })),
    prodEnv(fakeDb({ global: { authority: "D1", phase: "FROZEN", epoch: 21 } })),
    prodEnv(fakeDb({ global: { authority: "D1", phase: "RECOVERY", epoch: 22 } })),
    prodEnv(fakeDb({ marker: "synthetic_only" })),
    prodEnv(fakeDb({ marker: "unknown_mode" })),
    // Empty global table (takeover not done): no default epoch, refuse.
    prodEnv(fakeDb({ global: null })),
    // Global table missing entirely (migration 0020 not applied): refuse.
    prodEnv(fakeDb({ global: "missing-table" })),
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
  // D6: the env epoch pin no longer exists. A stale, wrong, or
  // non-numeric BUSINESS_WRITE_EXPECTED_EPOCH is ignored outright;
  // the row value (21) is injected whatever the env says.
  for (const pin of ["3", "4", "21", "999", "x", ""]) {
    const gate = await resolveMoneyWriteGate(
      prodEnv(fakeDb(), { BUSINESS_WRITE_EXPECTED_EPOCH: pin }), { allowProduction: true });
    assert.equal(gate.epoch, 21);
  }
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
  const scope = "d".repeat(64);
  const fact = verifyXsdCallback({
    rawBody: xsdBody(), merchantId: MERCHANT, merchantSecret: SECRET,
    merchantScopeDigest: scope });
  assert.equal(fact.paymentOrderRef, "payorder_test1");
  assert.equal(fact.providerOrderRef, "payorder_test1");
  assert.equal(fact.providerCaptureRef, "xsd-event-1");
  assert.equal(fact.providerEventRef, "xsd-event-1");
  assert.match(fact.eventDedupeKey, /^xsd_[a-f0-9]{64}$/);
  assert.equal(fact.merchantScopeDigest, scope);
  assert.match(fact.payloadDigest, /^[a-f0-9]{64}$/);
  assert.equal(fact.amountMinor, 1000);
  assert.equal(fact.currency, "CNY");
  assert.equal(fact.currencyExponent, 2);
  // Missing merchant scope digest fails closed before crediting.
  assert.throws(
    () => verifyXsdCallback({
      rawBody: xsdBody(), merchantId: MERCHANT, merchantSecret: SECRET }),
    (error) => error.code === "callback_secret_required");
  const tampered = xsdBody().replace("amount=10.00", "amount=99.00");
  assert.throws(
    () => verifyXsdCallback({ rawBody: tampered, merchantId: MERCHANT, merchantSecret: SECRET, merchantScopeDigest: scope }),
    (error) => error.code === "callback_signature_invalid");
  assert.throws(
    () => verifyXsdCallback({ rawBody: xsdBody({ status: "-1" }), merchantId: MERCHANT, merchantSecret: SECRET, merchantScopeDigest: scope }),
    (error) => error.code === "payment_not_succeeded");
  // Query-interface success status "3" is not a callback success.
  assert.throws(
    () => verifyXsdCallback({ rawBody: xsdBody({ status: "3" }), merchantId: MERCHANT, merchantSecret: SECRET, merchantScopeDigest: scope }),
    (error) => error.code === "payment_reconciliation_required");
  assert.throws(
    () => verifyXsdCallback({ rawBody: xsdBody({ mchId: "other-merchant" }), merchantId: MERCHANT, merchantSecret: SECRET, merchantScopeDigest: scope }),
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
      create_idempotency_key_digest TEXT NOT NULL, create_request_digest TEXT NOT NULL
        CHECK (length(create_request_digest)=64),
      quote_version INTEGER NOT NULL CHECK (quote_version>0),
      expected_paid_coin_units INTEGER NOT NULL CHECK (expected_paid_coin_units>0),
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
      payload_digest TEXT, next_action_type TEXT, next_action_expires_at TEXT,
      verification_result TEXT NOT NULL CHECK (verification_result IN
        ('not_applicable','verified')),
      amount_minor INTEGER NOT NULL CHECK (amount_minor>0),
      currency TEXT NOT NULL, currency_exponent INTEGER NOT NULL,
      expected_paid_coin_units INTEGER NOT NULL CHECK (expected_paid_coin_units>0),
      accepted_at TEXT NOT NULL,
      UNIQUE(provider_request_ref, receipt_type),
      CHECK ((verification_result='not_applicable'
          AND event_dedupe_key_digest IS NULL AND merchant_scope_digest IS NULL
          AND payload_digest IS NULL)
        OR (verification_result='verified'
          AND canonical_state='payment_succeeded'
          AND provider_order_ref IS NOT NULL AND provider_capture_ref IS NOT NULL
          AND event_dedupe_key_digest IS NOT NULL
          AND length(merchant_scope_digest)=64 AND length(payload_digest)=64)))`,
    `CREATE TRIGGER platform_payment_orders_status_transition
      BEFORE UPDATE OF status ON platform_payment_orders
      WHEN new.status <> old.status BEGIN
        SELECT CASE
          WHEN old.status='created' AND new.status IN
            ('entry_ready','pending','failed_no_charge','reconciliation_required','expired') THEN NULL
          WHEN old.status='entry_ready' AND new.status IN
            ('pending','payment_verified','failed_no_charge','reconciliation_required','expired') THEN NULL
          WHEN old.status='pending' AND new.status IN
            ('payment_verified','failed_no_charge','reconciliation_required','expired') THEN NULL
          WHEN old.status='payment_verified' AND new.status IN
            ('credited','reconciliation_required') THEN NULL
          WHEN old.status='credited' AND new.status='reconciliation_required' THEN NULL
          ELSE RAISE(ABORT,'payment_order_status_transition') END;
      END`,
  ]) await f.db.prepare(sql).run();
  await f.db.prepare(
    `INSERT INTO platform_payment_orders(payment_order_ref,account_id,offer_ref,
       create_idempotency_key_digest,create_request_digest,quote_version,
       expected_paid_coin_units,amount_minor,currency,currency_exponent,
       quote_digest,adapter_key,payment_method,merchant_binding_ref,status,
       expires_at,created_at,updated_at)
     VALUES('payorder_test1','acct','offer1','key-1',?,1,100,1000,'CNY',2,?,
       'xsd_v1','alipay','xsd_production_primary','created',?,?,?)`)
    .bind("e".repeat(64), "f".repeat(64), now, now, now).run();
  // Production-bound D1 carries no synthetic marker.
  await f.db.prepare("DELETE FROM checkout_candidate_marker").run();
  return f;
}
const xsdEnv = (db, over = {}) => prodEnv(db, {
  XSD_MERCHANT_ID: MERCHANT, XSD_CALLBACK_SECRET: SECRET,
  XSD_MERCHANT_SCOPE_DIGEST: "d".repeat(64), XSD_PAYMENT_METHOD: "alipay",
  ...over });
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

  const noScope = await handleXsdRechargeCallback(
    xsdRequest(xsdBody()), xsdEnv(f.db, { XSD_MERCHANT_SCOPE_DIGEST: "" }));
  assert.equal(noScope.status, 503);
  assert.equal(await paidUnits(f.db), before);

  const ok = await handleXsdRechargeCallback(xsdRequest(xsdBody()), xsdEnv(f.db));
  assert.equal(ok.status, 200);
  assert.equal(await paidUnits(f.db), before + 100);
  const receiptRow = await f.db.prepare(
    "SELECT * FROM platform_payment_receipts WHERE payment_order_ref='payorder_test1'")
    .first();
  assert.equal(receiptRow.provider_capture_ref, "xsd-event-1");
  assert.equal(receiptRow.verification_result, "verified");
  assert.equal(receiptRow.charge_certainty, "confirmed_charged");
  assert.equal(receiptRow.expected_paid_coin_units, 100);
  assert.match(receiptRow.provider_request_ref, /^xsd_callback_[a-f0-9]{64}$/);
  const orderRow = await f.db.prepare(
    "SELECT provider_order_ref FROM platform_payment_orders WHERE payment_order_ref='payorder_test1'")
    .first();
  assert.equal(orderRow.provider_order_ref, "payorder_test1");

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

test("xsd callback idempotency matrix: mismatch, orphan, concurrent, 10x replay, out-of-order pending", async (t) => {
  const f = await paymentFixture(t);
  const before = await paidUnits(f.db);
  // Signed but amount differs from the order snapshot: zero credit.
  const mismatch = await handleXsdRechargeCallback(
    xsdRequest(xsdBody({ partnerorderid: "xsd-event-mismatch", amount: "11.00" })),
    xsdEnv(f.db));
  assert.equal(mismatch.status, 409);
  assert.equal(await paidUnits(f.db), before);
  // Signed orphan (no such order): zero credit, no order created.
  const orphan = await handleXsdRechargeCallback(
    xsdRequest(xsdBody({ mch_order_no: "payorder_missing", partnerorderid: "xsd-event-orphan" })),
    xsdEnv(f.db));
  assert.equal(orphan.status, 404);
  assert.equal(await paidUnits(f.db), before);
  // Concurrent identical callbacks: exactly one credit, every
  // response is the provider SUCCESS ack.
  const concurrent = await Promise.all([0, 1, 2, 3].map(() =>
    handleXsdRechargeCallback(xsdRequest(xsdBody()), xsdEnv(f.db))));
  for (const res of concurrent) {
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /text\/plain/);
    assert.equal(await res.text(), "SUCCESS");
  }
  assert.equal(await paidUnits(f.db), before + 100);
  // Ten further replays: still one credit, SUCCESS ack each time.
  for (let i = 0; i < 10; i++) {
    const replay = await handleXsdRechargeCallback(xsdRequest(xsdBody()), xsdEnv(f.db));
    assert.equal(replay.status, 200);
    assert.equal(await replay.text(), "SUCCESS");
  }
  assert.equal(await paidUnits(f.db), before + 100);
  const receipts = await f.db.prepare(
    `SELECT count(*) AS n FROM platform_payment_receipts
     WHERE payment_order_ref='payorder_test1' AND receipt_type='callback'`).first();
  assert.equal(receipts.n, 1);
  // Out-of-order pending after success: terminal state never
  // regresses and nothing credits twice.
  const pending = await handleXsdRechargeCallback(
    xsdRequest(xsdBody({ status: "-1", partnerorderid: "xsd-event-pending" })),
    xsdEnv(f.db));
  assert.equal(pending.status, 409);
  assert.equal(await paidUnits(f.db), before + 100);
  const order = await f.db.prepare(
    "SELECT status FROM platform_payment_orders WHERE payment_order_ref='payorder_test1'")
    .first();
  assert.equal(order.status, "credited");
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

test("xsd query reconcile credits once; repeat tick and late callback replay", async (t) => {
  const f = await paymentFixture(t);
  await f.db.prepare(
    "UPDATE platform_payment_orders SET status='entry_ready' WHERE payment_order_ref='payorder_test1'").run();
  const before = await paidUnits(f.db);
  const queryFetch = (status, signOver = {}) => async (url, init) => {
    assert.equal(url, "https://www.xsd8866.com/api/gaia/query");
    const sent = Object.fromEntries(new URLSearchParams(init.body));
    assert.equal(sent.mch_order_no, "payorder_test1");
    assert.equal(sent.sign, xsdFormSignature(
      { mch_order_no: sent.mch_order_no, mchId: sent.mchId }, SECRET));
    const datas = {
      mch_order_no: "payorder_test1", partnerorderid: "xsd-event-1",
      amount: "10.00", status, ...signOver,
    };
    datas.sign = xsdFormSignature(datas, SECRET);
    return new Response(JSON.stringify({ code: "200", error: "ok", datas }),
      { headers: { "content-type": "application/json" } });
  };
  const env = xsdEnv(f.db, { CONTROL_PLANE_WRITE_TOKEN: "synthetic-write-token-0001" });
  const reconcile = (fetchImpl) => handleRechargeReconcile(new Request(
    "https://worker.invalid/v1/internal/recharge/reconcile",
    { method: "POST", headers: { authorization: "Bearer synthetic-write-token-0001" },
      body: JSON.stringify({ paymentOrderRef: "payorder_test1" }) }),
    env, { fetchImpl });
  // Pending query state credits zero.
  const pending = await reconcile(queryFetch("00"));
  assert.equal(pending.status, 200);
  assert.deepEqual((await pending.json()).reconcile,
    { checked: 1, credited: 0, replayed: 0, pending: 1, failed: 0, walletUnavailable: 0 });
  assert.equal(await paidUnits(f.db), before);
  // Succeeded query state credits exactly once.
  const ok = await reconcile(queryFetch("3"));
  assert.equal(ok.status, 200);
  assert.deepEqual((await ok.json()).reconcile,
    { checked: 1, credited: 1, replayed: 0, pending: 0, failed: 0, walletUnavailable: 0 });
  assert.equal(await paidUnits(f.db), before + 100);
  // Repeat tick: order already credited, not selected, zero extra.
  const again = await reconcile(queryFetch("3"));
  assert.deepEqual((await again.json()).reconcile,
    { checked: 0, credited: 0, replayed: 0, pending: 0, failed: 0, walletUnavailable: 0 });
  assert.equal(await paidUnits(f.db), before + 100);
  // Late provider callback for the same capture replay-hits.
  const late = await handleXsdRechargeCallback(xsdRequest(xsdBody()), xsdEnv(f.db));
  assert.equal(late.status, 200);
  assert.equal(late.headers.get("idempotency-replayed"), "true");
  assert.equal(await paidUnits(f.db), before + 100);
});
