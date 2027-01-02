import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { fixture } from "./fixtures/checkout-fixture.mjs";
import {
  acceptRechargeCallbackIsolated, accrueReferralIsolated,
  createRechargeOrderIsolated, syntheticCallbackSignature,
} from "../src/commerce/recharge-referral-refund-isolated.mjs";
import { runRechargeReconcileTick } from "../src/recharge-reconcile.mjs";
import {
  WalletRepository, buildEnsureWalletStatement, walletEnsureRef,
} from "../src/repositories/wallet-repository.mjs";

globalThis.crypto ??= webcrypto;

// Plan C wallet ensure (Yi 2027-01-02): registration creates the
// wallet (covered in registration-provision.test.mjs); here the
// credit paths -- a self-registered account with NO wallet must
// still be credited in full by its first recharge callback
// (paid + bonus), a wallet-less referrer must still accrue, and
// neither path may ever create a second wallet or double-credit.
// Synthetic fixture D1 only; no real payment traffic.

const SECRET = "synthetic-callback-secret-0001";
const PAYMENT_CONFIG = {
  adapterKey: "xsd_v1", paymentMethod: "alipay",
  merchantBindingRef: "xsd_production_primary",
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
    `CREATE TABLE platform_referral_profiles (
      account_id TEXT PRIMARY KEY, code TEXT NOT NULL UNIQUE, status TEXT NOT NULL,
      created_at TEXT NOT NULL)`,
    `CREATE TABLE platform_referral_bindings (
      account_id TEXT PRIMARY KEY, referrer_id TEXT, touch_digest TEXT,
      registered_at TEXT NOT NULL)`,
    `CREATE TABLE platform_referral_policies (
      policy_ref TEXT NOT NULL, version INTEGER NOT NULL, effective_at TEXT NOT NULL UNIQUE,
      policy_json TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(policy_ref, version))`,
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
  ];
  for (const sql of ddl) await f.db.prepare(sql).run();
  const now = new Date().toISOString();
  await f.db.batch([
    // Active accounts with deliberately NO wallet rows: the
    // pre-fix state of every self-registered user.
    f.db.prepare("INSERT INTO platform_accounts(id,status) VALUES('newbie','active')"),
    f.db.prepare("INSERT INTO platform_accounts(id,status) VALUES('newfan','active')"),
    f.db.prepare("INSERT INTO platform_accounts(id,status) VALUES('ghost','disabled')"),
  ]);
  return { ...f, now };
}

async function walletsOf(db, accountId) {
  return (await db.prepare(
    "SELECT * FROM platform_coin_wallets WHERE account_id=?",
  ).bind(accountId).all()).results;
}

async function createOrder(db, { accountId, key, bonusCoinUnits }) {
  return createRechargeOrderIsolated({
    db, epoch: 21, gateMode: "production", accountId,
    offerRef: "coins_100", idempotencyKey: key,
    catalogOffer: {
      offerRef: "coins_100", coinUnits: 100, amountMinor: 10000,
      currency: "CNY", provider: "xsd",
      ...(bonusCoinUnits !== undefined ? { bonusCoinUnits } : {}),
    },
    bonusEnabled: bonusCoinUnits !== undefined,
    paymentConfig: PAYMENT_CONFIG,
    createEntry: async () => ({ url: "https://www.xsd8866.com/pay/synthetic-ensure" }),
  });
}

async function credit(db, created, eventRef) {
  const fields = {
    paymentOrderRef: created.paymentOrderRef, providerEventRef: eventRef,
    amountMinor: 10000, currency: "CNY",
  };
  return acceptRechargeCallbackIsolated({
    db, epoch: 21, gateMode: "production", ...fields,
    signature: syntheticCallbackSignature(SECRET, fields), secret: SECRET,
  });
}

test("ensure statement: deterministic ref, existing wallet untouched", async (t) => {
  const { db, now } = await setup(t);
  assert.equal(walletEnsureRef("acct"), walletEnsureRef("acct"));
  assert.notEqual(walletEnsureRef("acct"), walletEnsureRef("newbie"));
  const stmt = buildEnsureWalletStatement({ accountId: "acct", at: now });
  assert.equal(stmt.walletRef, walletEnsureRef("acct"));
  // 'acct' already has the fixture wallet: the executing ensure
  // returns it unchanged and inserts nothing.
  const wallet = await new WalletRepository(db).ensureWalletByAccount({
    accountId: "acct", at: now,
  });
  assert.equal(wallet.walletRef, "wallet");
  assert.equal(wallet.version, 0);
  assert.equal((await walletsOf(db, "acct")).length, 1);
});

test("no-wallet payer: first callback ensures the wallet and credits paid + bonus in full", async (t) => {
  const { db } = await setup(t);
  // Production gate mode rejects a synthetic marker row.
  await db.prepare("DELETE FROM checkout_candidate_marker").run();
  assert.equal((await walletsOf(db, "newbie")).length, 0);

  const created = await createOrder(db, {
    accountId: "newbie", key: "ensure-order-1", bonusCoinUnits: 15,
  });
  const result = await credit(db, created, "evt-ensure-1");
  assert.equal(result.status, "credited");

  const wallets = await walletsOf(db, "newbie");
  assert.equal(wallets.length, 1);
  assert.equal(wallets[0].status, "active");
  assert.equal(wallets[0].wallet_ref, walletEnsureRef("newbie"));
  // Paid credit V0 -> V1, bonus credit V1 -> V2.
  assert.equal(wallets[0].version, 2);

  const lots = (await db.prepare(
    `SELECT * FROM platform_coin_lots WHERE wallet_ref=?
       AND source_type IN ('verified_payment_capture','recharge_bonus_grant')
     ORDER BY coin_type`).bind(wallets[0].wallet_ref).all()).results;
  assert.equal(lots.length, 2);
  const paid = lots.find((l) => l.coin_type === "paid_coins");
  const bonus = lots.find((l) => l.coin_type === "bonus_coins");
  assert.equal(paid.available_units, 100);
  assert.equal(bonus.available_units, 15);
  assert.ok(Date.parse(bonus.expires_at) > Date.now());

  const order = await db.prepare(
    "SELECT * FROM platform_payment_orders WHERE payment_order_ref=?",
  ).bind(created.paymentOrderRef).first();
  assert.equal(order.status, "credited");
  assert.equal(order.wallet_lot_ref, paid.lot_ref);
  assert.equal(order.bonus_wallet_lot_ref, bonus.lot_ref);

  // Replay of the same event: pure replay -- no second wallet,
  // no second credit, version frozen.
  const replay = await credit(db, created, "evt-ensure-1");
  assert.equal(replay.replayed, true);
  assert.equal((await walletsOf(db, "newbie")).length, 1);
  const after = await walletsOf(db, "newbie");
  assert.equal(after[0].version, 2);
  const lotCount = await db.prepare(
    "SELECT count(*) AS n FROM platform_coin_lots WHERE wallet_ref=?",
  ).bind(wallets[0].wallet_ref).first();
  assert.equal(lotCount.n, 2);

  // A second, separate recharge reuses the ensured wallet.
  const created2 = await createOrder(db, { accountId: "newbie", key: "ensure-order-2" });
  const result2 = await credit(db, created2, "evt-ensure-2");
  assert.equal(result2.status, "credited");
  const finalWallets = await walletsOf(db, "newbie");
  assert.equal(finalWallets.length, 1);
  assert.equal(finalWallets[0].version, 3);
});

test("concurrent callbacks for one wallet-less account converge on a single wallet", async (t) => {
  const { db } = await setup(t);
  await db.prepare("DELETE FROM checkout_candidate_marker").run();
  const first = await createOrder(db, { accountId: "newbie", key: "ensure-race-1" });
  const second = await createOrder(db, { accountId: "newbie", key: "ensure-race-2" });
  const settled = await Promise.allSettled([
    credit(db, first, "evt-race-1"),
    credit(db, second, "evt-race-2"),
  ]);
  // The ensures must converge on one wallet. The credits
  // themselves keep the pre-existing same-account version-race
  // semantics (identical for an account that already had a
  // wallet): a loser fails transiently with
  // recharge_callback_not_accepted and the reconcile tick's retry
  // lands it. Retry any loser once, sequentially, and require
  // full convergence.
  for (const [index, outcome] of settled.entries()) {
    if (outcome.status === "fulfilled") {
      assert.equal(outcome.value.status, "credited");
      continue;
    }
    assert.equal(outcome.reason?.code, "recharge_callback_not_accepted");
    const retry = await credit(
      db, index === 0 ? first : second, index === 0 ? "evt-race-1" : "evt-race-2");
    assert.equal(retry.status, "credited");
  }
  const wallets = await walletsOf(db, "newbie");
  assert.equal(wallets.length, 1);
  const paid = await db.prepare(
    `SELECT sum(available_units) AS units FROM platform_coin_lots
      WHERE wallet_ref=? AND coin_type='paid_coins'`,
  ).bind(wallets[0].wallet_ref).first();
  assert.equal(paid.units, 200);
  assert.equal(wallets[0].version, 2);
});

test("concurrent direct ensures return the same wallet and insert one row", async (t) => {
  const { db, now } = await setup(t);
  const repo = new WalletRepository(db);
  const [a, b] = await Promise.all([
    repo.ensureWalletByAccount({ accountId: "newfan", at: now }),
    repo.ensureWalletByAccount({ accountId: "newfan", at: now }),
  ]);
  assert.equal(a.walletRef, b.walletRef);
  assert.equal(a.walletRef, walletEnsureRef("newfan"));
  assert.equal((await walletsOf(db, "newfan")).length, 1);
});

test("no-wallet referrer: accrual ensures the wallet and lands the pending reward", async (t) => {
  const { db, now } = await setup(t);
  // The referred account 'acct' has a credited first order whose
  // paid lot is the fixture lot; the referrer 'newfan' has no
  // wallet (pre-fix accrual died on wallet_unavailable here).
  await db.batch([
    db.prepare(`INSERT INTO platform_payment_orders(
      payment_order_ref,account_id,offer_ref,create_idempotency_key_digest,
      create_request_digest,quote_version,expected_paid_coin_units,
      expected_bonus_coin_units,amount_minor,currency,currency_exponent,
      quote_digest,adapter_key,payment_method,merchant_binding_ref,status,
      latest_receipt_ref,wallet_operation_ref,wallet_lot_ref,provider_order_ref,
      expires_at,created_at,updated_at)
      VALUES('pay-acct-1','acct','recharge100',?, ?,1,100,0,1000,'CNY',2,?,
      'synthetic_fixture','alipay','synthetic_fixture','credited',
      'rcpt-1','op-1','paid','pay-acct-1',?,?,?)`)
      .bind("a".repeat(64), "b".repeat(64), "c".repeat(64), now, now, now),
    db.prepare("INSERT INTO platform_referral_profiles VALUES('newfan','code-newfan','active',?)")
      .bind(now),
    db.prepare("INSERT INTO platform_referral_bindings VALUES('acct','newfan','touchdigest',?)")
      .bind(now),
    db.prepare(`INSERT INTO platform_referral_policies VALUES('policy1',1,'2026-01-01T00:00:00.000Z',?,'digest')`)
      .bind(JSON.stringify({ rateBps: 1000, confirmationDays: 0 })),
  ]);
  assert.equal((await walletsOf(db, "newfan")).length, 0);

  const accrued = await accrueReferralIsolated({
    db, epoch: 21, accountId: "acct", gateMode: "synthetic",
  });
  assert.equal(accrued.status, "pending");
  assert.equal(accrued.rewardUnits, 10);

  const wallets = await walletsOf(db, "newfan");
  assert.equal(wallets.length, 1);
  const lot = await db.prepare(
    `SELECT * FROM platform_coin_lots WHERE wallet_ref=? AND coin_type='reward_coins'`,
  ).bind(wallets[0].wallet_ref).first();
  assert.ok(lot);
  assert.equal(lot.pending_units, 10);
  assert.equal(lot.available_units, 0);

  const replay = await accrueReferralIsolated({
    db, epoch: 21, accountId: "acct", gateMode: "synthetic",
  });
  assert.equal(replay.replayed, true);
  assert.equal((await walletsOf(db, "newfan")).length, 1);
});

test("frozen existing wallet: callback still fails wallet_unavailable, no credit, no new wallet", async (t) => {
  const { db, now } = await setup(t);
  await db.prepare("DELETE FROM checkout_candidate_marker").run();
  await db.prepare(
    "INSERT INTO platform_accounts(id,status) VALUES('frozenfan','active')").run();
  await db.prepare(
    "INSERT INTO platform_coin_wallets VALUES('wallet_frozenfan','frozenfan','frozen',0,?,?)")
    .bind(now, now).run();
  const created = await createOrder(db, { accountId: "frozenfan", key: "ensure-frozen-1" });
  await assert.rejects(
    credit(db, created, "evt-frozen-1"),
    (error) => error?.code === "wallet_unavailable",
  );
  const wallets = await walletsOf(db, "frozenfan");
  assert.equal(wallets.length, 1);
  assert.equal(wallets[0].wallet_ref, "wallet_frozenfan");
  assert.equal(wallets[0].version, 0);
  const order = await db.prepare(
    "SELECT status FROM platform_payment_orders WHERE payment_order_ref=?",
  ).bind(created.paymentOrderRef).first();
  assert.notEqual(order.status, "credited");
});

test("reconcile tick counts wallet_unavailable separately and never credits a non-active account", async (t) => {
  const { db, now } = await setup(t);
  await db.prepare(`INSERT INTO platform_payment_orders(
    payment_order_ref,account_id,offer_ref,create_idempotency_key_digest,
    create_request_digest,quote_version,expected_paid_coin_units,
    expected_bonus_coin_units,amount_minor,currency,currency_exponent,
    quote_digest,adapter_key,payment_method,merchant_binding_ref,status,
    latest_receipt_ref,wallet_operation_ref,wallet_lot_ref,provider_order_ref,
    expires_at,created_at,updated_at)
    VALUES('pay-ghost-1','ghost','coins_100',?, ?,1,100,0,1000,'CNY',2,?,
    'xsd_v1','alipay','xsd_production_primary','entry_ready',
    NULL,NULL,NULL,'pay-ghost-1',?,?,?)`)
    .bind("a".repeat(64), "b".repeat(64), "c".repeat(64), now, now, now).run();
  const summary = await runRechargeReconcileTick({
    db, epoch: 21, gateMode: "synthetic", paymentOrderRef: "pay-ghost-1",
    queryOrder: async () => ({
      state: "succeeded", paymentOrderRef: "pay-ghost-1",
      providerEventRef: "evt-ghost-1", amountMinor: 1000, currency: "CNY",
      providerOrderRef: "pay-ghost-1", providerCaptureRef: "cap-ghost-1",
      merchantScopeDigest: "d".repeat(64), payloadDigest: "e".repeat(64),
      eventDedupeKey: "evt-ghost-1",
    }),
  });
  assert.equal(summary.checked, 1);
  assert.equal(summary.credited, 0);
  assert.equal(summary.failed, 1);
  assert.equal(summary.walletUnavailable, 1);
  // The ensure must not create a wallet for a disabled account,
  // and the paid order stays uncredited for a human to see.
  assert.equal((await walletsOf(db, "ghost")).length, 0);
  const order = await db.prepare(
    "SELECT status FROM platform_payment_orders WHERE payment_order_ref='pay-ghost-1'",
  ).first();
  assert.equal(order.status, "entry_ready");
});
