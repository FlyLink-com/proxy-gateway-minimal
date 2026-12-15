import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { fixture } from "./fixtures/checkout-fixture.mjs";
import { resolveMoneyWriteGate } from "../src/business-write-gate.mjs";
import { handleReferralStep } from "../src/business-write-routes.mjs";
import {
  handleAdminRewardClawback, handleAdminSettlementRate,
} from "../src/admin-money-routes.mjs";
import { runReferralTickIsolated } from "../src/commerce/recharge-referral-refund-isolated.mjs";

globalThis.crypto ??= webcrypto;

// Referral batch 1 (default-off): domain production switch,
// Admin money writes (settlement rate + clawback), referral tick.
// Synthetic fixture D1 only; no production write is opened here.

const adminOptions = {
  sessionValidator: async () => ({
    actor: { surface: "admin", subject: "synthetic-admin", scopes: ["wallet.write"] },
  }),
};

async function setup(t) {
  const f = await fixture(t);
  const now = new Date().toISOString();
  const ddl = [
    `CREATE TABLE platform_payment_orders (
      payment_order_ref TEXT PRIMARY KEY, account_id TEXT NOT NULL,
      status TEXT NOT NULL, wallet_lot_ref TEXT, expected_paid_coin_units INTEGER,
      created_at TEXT, updated_at TEXT)`,
    `CREATE TABLE platform_referral_policies (
      policy_ref TEXT NOT NULL, version INTEGER NOT NULL, effective_at TEXT NOT NULL UNIQUE,
      policy_json TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(policy_ref, version))`,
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
  ];
  for (const sql of ddl) await f.db.prepare(sql).run();
  await f.db.batch([
    f.db.prepare("INSERT INTO platform_accounts(id,status) VALUES('referrer','active')"),
    f.db.prepare("INSERT INTO platform_coin_wallets VALUES('wallet_ref','referrer','active',0,?,?)")
      .bind(now, now),
    f.db.prepare(`INSERT INTO platform_referral_policies VALUES('policy1',1,'2026-01-01T00:00:00.000Z',?,'digest')`)
      .bind(JSON.stringify({ rateBps: 1000, confirmationDays: 0, attributionDays: 30 })),
    f.db.prepare(`INSERT INTO platform_coin_credit_origins(credit_origin_ref,wallet_ref,coin_type,source_type,source_ref,source_digest,operation_ref,lot_ref,created_at)
      VALUES('origin_reward1','wallet_ref','reward_coins','portal_first_recharge_reward','referral_origin_x','digest','seedcredit','reward_lot1',?)`)
      .bind(now),
    f.db.prepare(`INSERT INTO platform_coin_lots(lot_ref,wallet_ref,coin_type,credit_origin_ref,issued_units,pending_units,available_units,held_units,
        consumed_units,reversed_units,expired_units,source_type,source_ref,policy_ref,policy_version,expires_at,created_at,updated_at)
      VALUES('reward_lot1','wallet_ref','reward_coins','origin_reward1',10,10,0,0,0,0,0,'portal_first_recharge_reward','referral_origin_x','policy1',1,NULL,?,?)`)
      .bind(now, now),
    f.db.prepare(`INSERT INTO platform_referral_origins VALUES('acct','paid_lot1','payorder1','referrer',100,?,?,?)`)
      .bind(now, JSON.stringify({ rateBps: 1000 }), now),
    f.db.prepare(`INSERT INTO platform_referral_accruals VALUES('acct',10,'reward_lot1',?,0,0,0,'pending',?)`)
      .bind(now, now),
  ]);
  const env = {
    CONTROL_DB: f.db,
    BUSINESS_WRITE_ISOLATION_MODE: "synthetic_only",
    CONTROL_PLANE_WRITE_TOKEN: "synthetic-write-token-0001",
  };
  return { ...f, env };
}

function request(path, method, body) {
  return new Request("https://worker.test" + path, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("referral production switch defaults closed while money gate is open", async () => {
  const db = {
    prepare(sql) {
      return {
        bind() { return this; },
        async first() {
          // The money gate reads the GLOBAL row now (batch 4): the
          // fake answers the global table with epoch 21 and keeps
          // the old Agent row at 3, so the test proves the gate
          // takes the global value, not the Agent one.
          if (sql.includes("platform_writer_authority_global")) {
            return { authority: "D1", phase: "D1_ACTIVE", epoch: 21 };
          }
          if (sql.includes("platform_writer_authority")) {
            return { authority: "D1", phase: "D1_ACTIVE", epoch: 3 };
          }
          throw new Error("no such table");
        },
      };
    },
    async batch() { return []; },
  };
  const env = {
    CONTROL_DB: db,
    BUSINESS_WRITE_ISOLATION_MODE: "production",
    BUSINESS_WRITE_PRODUCTION_ENABLED: "true",
    MONEY_PAYMENT_PROVIDER: "xsd",
  };
  await assert.rejects(
    resolveMoneyWriteGate(env, {
      allowProduction: true, productionFlag: "REFERRAL_WRITE_PRODUCTION_ENABLED",
    }),
    (error) => error.code === "business_write_not_enabled");
  const gate = await resolveMoneyWriteGate(
    { ...env, REFERRAL_WRITE_PRODUCTION_ENABLED: "true" },
    { allowProduction: true, productionFlag: "REFERRAL_WRITE_PRODUCTION_ENABLED" });
  assert.deepEqual(gate, { mode: "production", epoch: 21 });

  const closed = await handleReferralStep(
    request("/v1/internal/referral/settle", "POST", { accountId: "acct" }),
    env, "settle");
  assert.equal(closed.status, 503);
});

test("referral tick settles due pending reward exactly once", async (t) => {
  const { db } = await setup(t);
  const first = await runReferralTickIsolated({ db, epoch: 21 });
  assert.deepEqual(first, { accrued: 0, settled: 1, failed: 0 });
  const second = await runReferralTickIsolated({ db, epoch: 21 });
  assert.deepEqual(second, { accrued: 0, settled: 0, failed: 0 });
  const lot = await db.prepare(
    "SELECT pending_units, available_units FROM platform_coin_lots WHERE lot_ref='reward_lot1'")
    .first();
  assert.deepEqual(lot, { pending_units: 0, available_units: 10 });
});

test("admin settlement rate publishes next policy version, retroactive rejected", async (t) => {
  const { env, db } = await setup(t);
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const published = await handleAdminSettlementRate(
    request("/v1/admin/user-commerce/settlement-rate", "PUT",
      { ratePercent: 12.5, effectiveAt: tomorrow }),
    env, adminOptions);
  assert.equal(published.status, 200);
  const body = await published.json();
  assert.equal(body.settlementRate.version, 2);
  assert.equal(body.settlementRate.rateBps, 1250);
  const row = await db.prepare(
    "SELECT policy_json FROM platform_referral_policies WHERE version=2").first();
  assert.equal(JSON.parse(row.policy_json).attributionDays, 30);

  const retroactive = await handleAdminSettlementRate(
    request("/v1/admin/user-commerce/settlement-rate", "PUT",
      { ratePercent: 5, effectiveAt: "2026-01-01" }),
    env, adminOptions);
  assert.equal(retroactive.status, 409);

  const forbidden = await handleAdminSettlementRate(
    request("/v1/admin/user-commerce/settlement-rate", "PUT",
      { ratePercent: 5, effectiveAt: tomorrow }),
    env, {
      sessionValidator: async () => ({
        response: new Response("{}", { status: 403 }),
      }),
    });
  assert.equal(forbidden.status, 403);
});

test("admin clawback reverses available reward once, replay idempotent", async (t) => {
  const { env, db } = await setup(t);
  await runReferralTickIsolated({ db, epoch: 21 });
  const clawback = () => handleAdminRewardClawback(
    request("/v1/admin/user-commerce/reward-clawbacks", "POST", {
      accountId: "referrer", coins: "4", reason: "synthetic-test",
      idempotencyKey: "clawback-key-1",
    }), env, adminOptions);
  const first = await clawback();
  assert.equal(first.status, 200);
  assert.equal((await first.json()).clawback.replayed, false);
  const replay = await clawback();
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).clawback.replayed, true);
  const lot = await db.prepare(
    "SELECT available_units, reversed_units FROM platform_coin_lots WHERE lot_ref='reward_lot1'")
    .first();
  assert.deepEqual(lot, { available_units: 6, reversed_units: 4 });
  const accrual = await db.prepare(
    "SELECT reversed_units FROM platform_referral_accruals WHERE account_id='acct'").first();
  assert.equal(accrual.reversed_units, 4);

  const tooMuch = await handleAdminRewardClawback(
    request("/v1/admin/user-commerce/reward-clawbacks", "POST", {
      accountId: "referrer", coins: "99", reason: "synthetic-test",
      idempotencyKey: "clawback-key-2",
    }), env, adminOptions);
  assert.equal(tooMuch.status, 409);
});
