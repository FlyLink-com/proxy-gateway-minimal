import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { fixture } from "./fixtures/checkout-fixture.mjs";
import {
  loadRechargeOffers, projectRechargeOffers,
} from "../src/recharge-offer-projection.mjs";
import {
  effectiveBonusCoinUnits, loadRechargeBonusOverrides,
  publishRechargeBonusPolicyIsolated, RECHARGE_BONUS_VALIDITY_DAYS,
} from "../src/recharge-bonus-policy.mjs";
import { handleAdminRechargeBonusPolicy } from "../src/admin-recharge-bonus-routes.mjs";
import {
  acceptRechargeCallbackIsolated, createRechargeOrderIsolated,
  syntheticCallbackSignature,
} from "../src/commerce/recharge-referral-refund-isolated.mjs";
import { expireGiftcardBonusLots } from "../src/giftcard-fulfillment.mjs";

globalThis.crypto ??= webcrypto;

// Recharge bonus ladder (0055): projection + master switch,
// Admin policy override, order snapshot, split crediting
// (paid + bonus in one epoch-fenced batch), replay idempotency,
// 90-day bonus lot expiry sweep. Synthetic fixture D1 only.

const SECRET = "synthetic-callback-secret-0001";
const LADDER = [[10, 0], [30, 3], [50, 5], [100, 15], [200, 40], [300, 60]];
const CATALOG_JSON = JSON.stringify(LADDER.map(([units, bonus]) => ({
  offerRef: `coins_${units}`, coinUnits: units, currency: "CNY",
  amountMinor: units * 100, provider: "xsd", bonusCoinUnits: bonus,
})));

const adminOptions = {
  sessionValidator: async () => ({
    actor: { surface: "admin", subject: "synthetic-admin", scopes: ["wallet.write"] },
  }),
};

async function setup(t) {
  const f = await fixture(t);
  const ddl = [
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
      receipt_type TEXT NOT NULL, canonical_state TEXT NOT NULL,
      charge_certainty TEXT NOT NULL,
      provider_order_ref TEXT, provider_capture_ref TEXT, provider_event_ref TEXT,
      event_dedupe_key_digest TEXT UNIQUE, merchant_scope_digest TEXT,
      payload_digest TEXT, next_action_type TEXT, next_action_url TEXT,
      next_action_expires_at TEXT, verification_result TEXT NOT NULL,
      amount_minor INTEGER NOT NULL, currency TEXT NOT NULL,
      currency_exponent INTEGER NOT NULL,
      expected_paid_coin_units INTEGER NOT NULL,
      accepted_at TEXT NOT NULL,
      UNIQUE(provider_request_ref, receipt_type))`,
    `CREATE TABLE platform_recharge_bonus_policy (
      policy_ref TEXT NOT NULL, offer_ref TEXT NOT NULL,
      version INTEGER NOT NULL CHECK (version > 0),
      bonus_coin_units INTEGER NOT NULL CHECK (bonus_coin_units >= 0),
      updated_by TEXT, created_at TEXT NOT NULL,
      PRIMARY KEY (offer_ref, version))`,
  ];
  for (const sql of ddl) await f.db.prepare(sql).run();
  const env = {
    CONTROL_DB: f.db,
    BUSINESS_WRITE_ISOLATION_MODE: "synthetic_only",
    RECHARGE_OFFER_CATALOG_JSON: CATALOG_JSON,
  };
  return { ...f, env };
}

test("projection: switch off omits the bonus key entirely (pre-ladder shape)", () => {
  const offers = projectRechargeOffers(CATALOG_JSON);
  assert.equal(offers.length, 6);
  for (const offer of offers) assert.equal("bonusCoinUnits" in offer, false);
  assert.deepEqual(offers[0], {
    offerRef: "coins_10", coinUnits: 10, currency: "CNY", amountMinor: 1000,
    provider: "xsd", quoteVersion: 1, paidCoinUnits: 10, currencyExponent: 2,
    paymentMethods: ["alipay"],
  });
});

test("projection: switch on emits the ladder, policy override wins, missing counts 0", () => {
  const offers = projectRechargeOffers(CATALOG_JSON, { bonusEnabled: true });
  assert.deepEqual(offers.map((o) => [o.coinUnits, o.bonusCoinUnits]), LADDER);
  const overridden = projectRechargeOffers(CATALOG_JSON, {
    bonusEnabled: true, bonusOverrides: new Map([["coins_100", 20]]),
  });
  assert.equal(overridden.find((o) => o.offerRef === "coins_100").bonusCoinUnits, 20);
  assert.equal(overridden.find((o) => o.offerRef === "coins_30").bonusCoinUnits, 3);
  const bare = projectRechargeOffers(JSON.stringify([
    { offerRef: "coins_10", coinUnits: 10, currency: "CNY", amountMinor: 1000, provider: "xsd" },
  ]), { bonusEnabled: true });
  assert.equal(bare[0].bonusCoinUnits, 0);
  assert.equal(effectiveBonusCoinUnits(15, 20), 20);
  assert.equal(effectiveBonusCoinUnits(15, null), 15);
  assert.equal(effectiveBonusCoinUnits(undefined, undefined), 0);
});

test("projection: malformed bonus fails the whole catalog closed", () => {
  for (const bad of [-1, 1.5, "3", null]) {
    const catalog = JSON.stringify([{
      offerRef: "coins_10", coinUnits: 10, currency: "CNY",
      amountMinor: 1000, provider: "xsd", bonusCoinUnits: bad,
    }]);
    assert.equal(projectRechargeOffers(catalog, { bonusEnabled: true }), null);
    assert.equal(projectRechargeOffers(catalog), null);
  }
});

test("admin policy: PUT versions, GET resolves effective, write is live for projection", async (t) => {
  const { env, db } = await setup(t);
  const put = (body) => handleAdminRechargeBonusPolicy(
    new Request("https://worker.test/v1/admin/user-commerce/recharge-bonus-policy", {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }), env, adminOptions);
  const first = await put({ offerRef: "coins_100", bonusCoinUnits: 20 });
  assert.equal(first.status, 200);
  assert.equal((await first.json()).rechargeBonusPolicy.version, 1);
  const second = await put({ offerRef: "coins_100", bonusCoinUnits: 25 });
  assert.equal((await second.json()).rechargeBonusPolicy.version, 2);
  const invalid = await put({ offerRef: "coins_100", bonusCoinUnits: -1 });
  assert.equal(invalid.status, 400);
  const extraKey = await put({ offerRef: "coins_100", bonusCoinUnits: 1, x: 1 });
  assert.equal(extraKey.status, 400);
  const forbidden = await handleAdminRechargeBonusPolicy(
    new Request("https://worker.test/v1/admin/user-commerce/recharge-bonus-policy", {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ offerRef: "coins_100", bonusCoinUnits: 1 }),
    }), env, {
      sessionValidator: async () => ({ response: new Response("{}", { status: 403 }) }),
    });
  assert.equal(forbidden.status, 403);

  const get = await handleAdminRechargeBonusPolicy(
    new Request("https://worker.test/v1/admin/user-commerce/recharge-bonus-policy"),
    env, adminOptions);
  assert.equal(get.status, 200);
  const { entries } = (await get.json()).rechargeBonusPolicy;
  const e100 = entries.find((e) => e.offerRef === "coins_100");
  assert.deepEqual(
    [e100.envBonusCoinUnits, e100.policyBonusCoinUnits, e100.effectiveBonusCoinUnits],
    [15, 25, 25]);
  const e30 = entries.find((e) => e.offerRef === "coins_30");
  assert.deepEqual(
    [e30.envBonusCoinUnits, e30.policyBonusCoinUnits, e30.effectiveBonusCoinUnits],
    [3, null, 3]);

  // Same resolution through the request-scoped catalog loader:
  // switch on -> policy wins immediately; switch off -> no key,
  // and the Admin surface above stayed reachable while off.
  const on = await loadRechargeOffers({ ...env, RECHARGE_BONUS_ENABLED: "true" });
  assert.equal(on.find((o) => o.offerRef === "coins_100").bonusCoinUnits, 25);
  assert.equal(on.find((o) => o.offerRef === "coins_200").bonusCoinUnits, 40);
  const off = await loadRechargeOffers(env);
  for (const offer of off) assert.equal("bonusCoinUnits" in offer, false);
  const overrides = await loadRechargeBonusOverrides(db);
  assert.equal(overrides.get("coins_100"), 25);
});

async function createAndCredit(db, { offerRef, coinUnits, bonusCoinUnits, key, eventRef }) {
  const catalogOffer = {
    offerRef, coinUnits, amountMinor: coinUnits * 100, currency: "CNY",
    provider: "xsd",
    ...(bonusCoinUnits !== undefined ? { bonusCoinUnits } : {}),
  };
  const created = await createRechargeOrderIsolated({
    db, epoch: 21, gateMode: "production", accountId: "acct",
    offerRef, idempotencyKey: key, catalogOffer,
    // Mirror the route: it passes rechargeBonusEnabled(env), and
    // the resolved catalog offer carries a bonusCoinUnits key
    // exactly when that switch is on.
    bonusEnabled: bonusCoinUnits !== undefined,
    paymentConfig: { adapterKey: "xsd_v1", paymentMethod: "alipay",
      merchantBindingRef: "xsd_production_primary" },
    createEntry: async () => ({ url: "https://www.xsd8866.com/pay/synthetic-bonus" }),
  });
  const fields = {
    paymentOrderRef: created.paymentOrderRef, providerEventRef: eventRef,
    amountMinor: coinUnits * 100, currency: "CNY",
  };
  const result = await acceptRechargeCallbackIsolated({
    db, epoch: 21, gateMode: "production", ...fields,
    signature: syntheticCallbackSignature(SECRET, fields), secret: SECRET,
  });
  return { created, result, fields };
}

test("snapshot + split credit: paid and bonus lots, 90-day expiry, version +2, replay idempotent", async (t) => {
  const { db } = await setup(t);
  // Production gate mode rejects a synthetic marker row.
  await db.prepare("DELETE FROM checkout_candidate_marker").run();
  const before = await db.prepare(
    "SELECT version FROM platform_coin_wallets WHERE account_id='acct'").first();
  const { created, result } = await createAndCredit(db, {
    offerRef: "coins_100", coinUnits: 100, bonusCoinUnits: 15,
    key: "bonus-order-1", eventRef: "evt-bonus-1",
  });
  assert.equal(created.order.expectedBonusCoinUnits, 15);
  assert.equal(Object.keys(created.order).length, 18);
  assert.equal(result.status, "credited");
  const order = await db.prepare(
    "SELECT * FROM platform_payment_orders WHERE payment_order_ref=?")
    .bind(created.paymentOrderRef).first();
  assert.equal(order.expected_bonus_coin_units, 15);
  assert.ok(order.bonus_wallet_operation_ref);
  assert.ok(order.bonus_wallet_lot_ref);

  const lots = (await db.prepare(
    `SELECT * FROM platform_coin_lots WHERE wallet_ref='wallet'
       AND source_type IN ('verified_payment_capture','recharge_bonus_grant')
     ORDER BY coin_type`).all()).results;
  assert.equal(lots.length, 2);
  const bonusLot = lots.find((l) => l.coin_type === "bonus_coins");
  const paidLot = lots.find((l) => l.coin_type === "paid_coins");
  assert.equal(paidLot.available_units, 100);
  assert.equal(bonusLot.available_units, 15);
  assert.equal(bonusLot.source_type, "recharge_bonus_grant");
  assert.equal(bonusLot.lot_ref, order.bonus_wallet_lot_ref);
  const expiryMs = Date.parse(bonusLot.expires_at) - Date.parse(bonusLot.created_at);
  assert.ok(Math.abs(expiryMs - RECHARGE_BONUS_VALIDITY_DAYS * 86_400_000) < 5000,
    `bonus lot expiry ${expiryMs}ms`);
  assert.equal(paidLot.expires_at, null);

  const ledger = (await db.prepare(
    `SELECT * FROM platform_coin_ledger_entries WHERE wallet_ref='wallet'
       AND operation='credit' AND lot_ref IN (?,?)`)
    .bind(paidLot.lot_ref, bonusLot.lot_ref).all()).results;
  assert.equal(ledger.length, 2);
  const after = await db.prepare(
    "SELECT version FROM platform_coin_wallets WHERE account_id='acct'").first();
  assert.equal(after.version, before.version + 2);

  // Policy change after creation must not rewrite the snapshot:
  // publish a new override, then replay the callback -- still
  // exactly one bonus lot of 15, no second credit of any kind.
  await publishRechargeBonusPolicyIsolated({
    db, epoch: 21, gateMode: "production", offerRef: "coins_100",
    bonusCoinUnits: 99, actorRef: "synthetic-admin",
  });
  const fields = {
    paymentOrderRef: created.paymentOrderRef, providerEventRef: "evt-bonus-1",
    amountMinor: 10000, currency: "CNY",
  };
  const replay = await acceptRechargeCallbackIsolated({
    db, epoch: 21, gateMode: "production", ...fields,
    signature: syntheticCallbackSignature(SECRET, fields), secret: SECRET,
  });
  assert.equal(replay.replayed, true);
  const lotsAfter = (await db.prepare(
    "SELECT count(*) AS n FROM platform_coin_lots WHERE wallet_ref='wallet' AND coin_type='bonus_coins' AND source_type='recharge_bonus_grant'").first());
  assert.equal(lotsAfter.n, 1);
  const versionAfter = await db.prepare(
    "SELECT version FROM platform_coin_wallets WHERE account_id='acct'").first();
  assert.equal(versionAfter.version, after.version);
});

test("bonus = 0: credit batch stays the pre-ladder shape (one lot, version +1, bonus refs NULL)", async (t) => {
  const { db } = await setup(t);
  await db.prepare("DELETE FROM checkout_candidate_marker").run();
  const before = await db.prepare(
    "SELECT version FROM platform_coin_wallets WHERE account_id='acct'").first();
  const { created, result } = await createAndCredit(db, {
    offerRef: "coins_10", coinUnits: 10, key: "bonus-order-0", eventRef: "evt-bonus-0",
  });
  // Switch off: the projection omits the bonus key entirely
  // (exact pre-0055 17-field shape); the 0 lives only in the row.
  assert.equal("expectedBonusCoinUnits" in created.order, false);
  assert.equal(Object.keys(created.order).length, 17);
  assert.equal(result.status, "credited");
  assert.equal("bonusLotRef" in result, false);
  const order = await db.prepare(
    "SELECT * FROM platform_payment_orders WHERE payment_order_ref=?")
    .bind(created.paymentOrderRef).first();
  assert.equal(order.expected_bonus_coin_units, 0);
  assert.equal(order.bonus_wallet_operation_ref, null);
  assert.equal(order.bonus_wallet_lot_ref, null);
  const bonusLots = await db.prepare(
    "SELECT count(*) AS n FROM platform_coin_lots WHERE source_type='recharge_bonus_grant'").first();
  assert.equal(bonusLots.n, 0);
  const after = await db.prepare(
    "SELECT version FROM platform_coin_wallets WHERE account_id='acct'").first();
  // Fixture wallet starts with seed lots from other domains; the
  // recharge credit itself must add exactly one version step.
  assert.equal(after.version, before.version + 1);
});

test("expiry sweep books recharge_bonus_grant lots expired", async (t) => {
  const { db } = await setup(t);
  await db.prepare("DELETE FROM checkout_candidate_marker").run();
  const { created } = await createAndCredit(db, {
    offerRef: "coins_30", coinUnits: 30, bonusCoinUnits: 3,
    key: "bonus-order-exp", eventRef: "evt-bonus-exp",
  });
  const order = await db.prepare(
    "SELECT bonus_wallet_lot_ref FROM platform_payment_orders WHERE payment_order_ref=?")
    .bind(created.paymentOrderRef).first();
  // Lot expires_at is trigger-immutable; run the sweep as of
  // 91 days later instead, past the lot's real 90-day expiry.
  // The giftcard sweep's guard runs in synthetic gate mode.
  await db.prepare(
    "INSERT INTO checkout_candidate_marker VALUES(1,'synthetic_only')").run();
  const swept = await expireGiftcardBonusLots({
    db, gate: { mode: "synthetic", epoch: 21 },
    nowMs: Date.now() + 91 * 86_400_000,
  });
  assert.ok(swept.expiredLots >= 1, JSON.stringify(swept));
  const lot = await db.prepare(
    "SELECT available_units, expired_units FROM platform_coin_lots WHERE lot_ref=?")
    .bind(order.bonus_wallet_lot_ref).first();
  assert.deepEqual(lot, { available_units: 0, expired_units: 3 });
  const entry = await db.prepare(
    `SELECT source_type FROM platform_coin_ledger_entries
      WHERE lot_ref=? AND operation='available_to_expired'`)
    .bind(order.bonus_wallet_lot_ref).first();
  assert.equal(entry.source_type, "recharge_bonus_grant");
});
