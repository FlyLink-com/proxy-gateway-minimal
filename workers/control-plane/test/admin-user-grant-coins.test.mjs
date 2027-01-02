// Admin user coin grant against a real Miniflare D1 with the real
// migrations (incl. 0015 wallet core and 0057 grant audit) applied.
// Session injected; writes run in synthetic_only gate mode. No
// deployment, no remote resources, no production data, no real
// account is ever credited -- fixture accounts only.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { Miniflare } from "miniflare";
import { splitMigrationStatements } from "./helpers.mjs";
import { handleAdminBackend } from "../src/admin-backend-routes.mjs";
import { resolveRelayMoneyRoute } from "../src/relay-money-entry.mjs";

const NOW = Date.parse("2027-01-02T12:00:00.000Z");
const DAY_MS = 86_400_000;
const MIGRATIONS = [
  "0001_accounts_slice.sql", "0002_write_idempotency.sql",
  "0003_agent_protocol_slice.sql", "0004_identity_bindings_slice.sql",
  "0005_writer_authority_guard_slice.sql",
  "0006_writer_authority_insert_guard_slice.sql",
  "0007_c1_delta_progress_guard_slice.sql",
  "0008_cognito_identity_bindings_slice.sql",
  "0011_admin_cognito_binding_per_surface.sql",
  "0015_coin_wallet_core_slice.sql",
  "0020_writer_authority_global_slice.sql",
  "0034_desktop_web_login_slice.sql",
  "0044_account_admin_audit.sql",
  "0057_account_coin_grants.sql",
];

const FIXTURE_DDL = [
  `CREATE TABLE checkout_candidate_marker (
     singleton INTEGER PRIMARY KEY, mode TEXT NOT NULL)`,
  `INSERT INTO checkout_candidate_marker VALUES (1, 'synthetic_only')`,
];

const ACCT = (id, status, metadata) =>
  `('${id}','owner-${id}','${status}','2026-12-01T00:00:00.000Z',`
  + `'2026-12-01T00:00:00.000Z','${JSON.stringify(metadata)}')`;

const SEED = [
  `INSERT INTO platform_accounts VALUES
     ${ACCT("acct-user-1", "active", { registrationSource: "self_service_portal" })},
     ${ACCT("acct-actor", "active", { support_role: "super_admin" })}`,
  `INSERT INTO platform_writer_authority_global
     (singleton, authority, phase, epoch, changed_at, receipt_ref)
   VALUES (1, 'BWH', 'FROZEN', 20, '2027-01-02T00:00:00.000Z', 'synth')`,
  `UPDATE platform_writer_authority_global
      SET authority='D1', phase='D1_ACTIVE', epoch=21,
          changed_at='2027-01-02T00:00:01.000Z' WHERE singleton=1`,
];

const ROOT = "/api/admin/platform/user-monitor/accounts";

async function setup(actorOverrides = {}) {
  const mf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response('ok'); } };",
    d1Databases: ["CONTROL_DB"],
  });
  const db = await mf.getD1Database("CONTROL_DB");
  try {
    for (const name of MIGRATIONS) {
      const sql = await readFile(
        new URL(`../migrations/${name}`, import.meta.url), "utf8");
      await db.batch(splitMigrationStatements(sql).map((s) => db.prepare(s)));
    }
    await db.batch([...FIXTURE_DDL, ...SEED].map((s) => db.prepare(s)));
  } catch (error) {
    await mf.dispose();
    throw error;
  }
  const env = {
    CONTROL_DB: db,
    BUSINESS_WRITE_ISOLATION_MODE: "synthetic_only",
  };
  const actor = {
    subject: "admin-subject-1", accountRef: "acct-actor",
    scopes: ["wallet.write"], supportRole: "super_admin",
    authTime: Math.floor(NOW / 1000) - 60,
    expiresAt: Math.floor(NOW / 1000) + 3600,
    ...actorOverrides,
  };
  const options = { now: NOW, sessionValidator: async () => ({ actor }) };
  const call = async (path, body, init = {}) => {
    const response = await handleAdminBackend(
      new Request(`https://admin.test${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        ...init,
      }),
      env, options,
    );
    return { status: response.status, body: await response.json() };
  };
  const rows = async (sql, ...args) =>
    (await db.prepare(sql).bind(...args).all()).results;
  return { mf, db, call, rows };
}

test("bonus grant: lot, ledger, audit land together; wallet auto-created; default expiry 90d", async (t) => {
  const { mf, call, rows } = await setup();
  t.after(() => mf.dispose());
  const res = await call(`${ROOT}/acct-user-1/grant-coins`, {
    amountUnits: 50, coinType: "bonus_coins", reason: "服务补偿",
    idempotencyKey: "grant-form-1",
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.replayed, false);
  assert.equal(res.body.coinType, "bonus_coins");
  assert.equal(res.body.amountUnits, 50);
  assert.equal(res.body.expiresAt,
    new Date(NOW + 90 * DAY_MS).toISOString());
  assert.equal(res.body.walletVersion, 1);

  const lots = await rows(
    "SELECT * FROM platform_coin_lots WHERE lot_ref = ?", res.body.lotRef);
  assert.equal(lots.length, 1);
  assert.equal(lots[0].coin_type, "bonus_coins");
  assert.equal(lots[0].available_units, 50);
  assert.equal(lots[0].issued_units, 50);
  assert.equal(lots[0].source_type, "admin_grant");
  assert.equal(lots[0].expires_at, res.body.expiresAt);

  const ledger = await rows(
    "SELECT * FROM platform_coin_ledger_entries WHERE lot_ref = ?",
    res.body.lotRef);
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].operation, "credit");
  assert.equal(ledger[0].amount_units, 50);
  assert.equal(ledger[0].actor_type, "admin");
  assert.equal(ledger[0].actor_ref, "acct-actor");

  const grants = await rows("SELECT * FROM platform_account_coin_grants");
  assert.equal(grants.length, 1);
  assert.equal(grants[0].grant_ref, res.body.grantRef);
  assert.equal(grants[0].account_id, "acct-user-1");
  assert.equal(grants[0].actor_account_ref, "acct-actor");
  assert.equal(grants[0].reason, "服务补偿");
  assert.equal(grants[0].expires_at, res.body.expiresAt);

  const wallets = await rows("SELECT * FROM platform_coin_wallets");
  assert.equal(wallets.length, 1);
  assert.equal(wallets[0].version, 1);
});

test("no-wallet account: grant creates the wallet in-flow, then credits", async (t) => {
  // Yi 2027-01-02 boundary: a registered account may have no
  // wallet yet ("尚未创建钱包" in the detail drawer). The grant
  // must open the wallet inside the same flow -- never fail with
  // wallet-missing, never send the operator elsewhere first.
  const { mf, call, rows } = await setup();
  t.after(() => mf.dispose());
  assert.equal((await rows("SELECT * FROM platform_coin_wallets")).length, 0);
  const res = await call(`${ROOT}/acct-user-1/grant-coins`, {
    amountUnits: 30, coinType: "bonus_coins", reason: "新用户补偿",
    idempotencyKey: "no-wallet-1",
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const wallets = await rows("SELECT * FROM platform_coin_wallets");
  assert.equal(wallets.length, 1);
  assert.equal(wallets[0].account_id, "acct-user-1");
  assert.equal(wallets[0].status, "active");
  assert.equal(wallets[0].version, 1);
  const lots = await rows(
    "SELECT * FROM platform_coin_lots WHERE wallet_ref = ?",
    wallets[0].wallet_ref);
  assert.equal(lots.length, 1);
  assert.equal(lots[0].available_units, 30);
  const ledger = await rows(
    "SELECT * FROM platform_coin_ledger_entries WHERE wallet_ref = ?",
    wallets[0].wallet_ref);
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].operation, "credit");
  assert.equal(ledger[0].amount_units, 30);
  const grants = await rows(
    "SELECT * FROM platform_account_coin_grants WHERE wallet_ref = ?",
    wallets[0].wallet_ref);
  assert.equal(grants.length, 1);
});

test("paid grant: expires_at stays NULL; preset and custom bonus expiry land", async (t) => {
  const { mf, call, rows } = await setup();
  t.after(() => mf.dispose());
  const paid = await call(`${ROOT}/acct-user-1/grant-coins`, {
    amountUnits: 100, coinType: "paid_coins", reason: "活动补发",
  });
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  assert.equal(paid.body.expiresAt, null);
  const paidLot = await rows(
    "SELECT * FROM platform_coin_lots WHERE lot_ref = ?", paid.body.lotRef);
  assert.equal(paidLot[0].coin_type, "paid_coins");
  assert.equal(paidLot[0].expires_at, null);

  const preset = await call(`${ROOT}/acct-user-1/grant-coins`, {
    amountUnits: 10, coinType: "bonus_coins", reason: "短期补偿",
    expiresInDays: 30,
  });
  assert.equal(preset.status, 200, JSON.stringify(preset.body));
  assert.equal(preset.body.expiresAt,
    new Date(NOW + 30 * DAY_MS).toISOString());

  const custom = await call(`${ROOT}/acct-user-1/grant-coins`, {
    amountUnits: 10, coinType: "bonus_coins", reason: "指定日期",
    expiresAt: "2027-06-01T00:00:00.000Z",
  });
  assert.equal(custom.status, 200, JSON.stringify(custom.body));
  assert.equal(custom.body.expiresAt, "2027-06-01T00:00:00.000Z");

  const wallet = await rows("SELECT version FROM platform_coin_wallets");
  assert.equal(wallet[0].version, 3);
});

test("authorization: support_agent and stale MFA are refused, nothing lands", async (t) => {
  const agent = await setup({ supportRole: "support_agent", scopes: [] });
  t.after(() => agent.mf.dispose());
  const denied = await agent.call(`${ROOT}/acct-user-1/grant-coins`, {
    amountUnits: 10, coinType: "bonus_coins", reason: "越权测试",
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.error, "user_admin_forbidden");
  assert.equal((await agent.rows("SELECT * FROM platform_coin_lots")).length, 0);

  const stale = await setup({
    authTime: Math.floor(NOW / 1000) - 31 * 60,
  });
  t.after(() => stale.mf.dispose());
  const staleRes = await stale.call(`${ROOT}/acct-user-1/grant-coins`, {
    amountUnits: 10, coinType: "bonus_coins", reason: "过期会话",
  });
  assert.equal(staleRes.status, 403);
  assert.equal(staleRes.body.error, "admin_fresh_mfa_required");
  assert.equal((await stale.rows("SELECT * FROM platform_coin_lots")).length, 0);
});

test("validation: bad amounts, paid expiry, blank reason, unknown account", async (t) => {
  const { mf, call, rows } = await setup();
  t.after(() => mf.dispose());
  for (const amountUnits of [0, -5, 301, 1.5, "50", null]) {
    const res = await call(`${ROOT}/acct-user-1/grant-coins`, {
      amountUnits, coinType: "bonus_coins", reason: "非法数量",
    });
    assert.equal(res.status, 400, `amount=${String(amountUnits)}`);
  }
  const paidExpiry = await call(`${ROOT}/acct-user-1/grant-coins`, {
    amountUnits: 10, coinType: "paid_coins", reason: "付费带过期",
    expiresInDays: 90,
  });
  assert.equal(paidExpiry.status, 400);
  assert.equal(paidExpiry.body.error, "grant_expiry_not_applicable");

  const blankReason = await call(`${ROOT}/acct-user-1/grant-coins`, {
    amountUnits: 10, coinType: "bonus_coins", reason: "   ",
  });
  assert.equal(blankReason.status, 400);

  const badType = await call(`${ROOT}/acct-user-1/grant-coins`, {
    amountUnits: 10, coinType: "reward_coins", reason: "类型外",
  });
  assert.equal(badType.status, 400);

  const missing = await call(`${ROOT}/acct-nope/grant-coins`, {
    amountUnits: 10, coinType: "bonus_coins", reason: "查无此人",
  });
  assert.equal(missing.status, 404);
  assert.equal((await rows("SELECT * FROM platform_coin_lots")).length, 0);
  assert.equal((await rows("SELECT * FROM platform_account_coin_grants")).length, 0);

  const get = await call(`${ROOT}/acct-user-1/grant-coins`, undefined,
    { method: "GET" });
  assert.equal(get.status, 405);
});

test("idempotency: same key + same request replays once; different request conflicts", async (t) => {
  const { mf, call, rows } = await setup();
  t.after(() => mf.dispose());
  const body = {
    amountUnits: 25, coinType: "bonus_coins", reason: "幂等验证",
    idempotencyKey: "dialog-abc",
  };
  const first = await call(`${ROOT}/acct-user-1/grant-coins`, body);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const replay = await call(`${ROOT}/acct-user-1/grant-coins`, body);
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.replayed, true);
  assert.equal(replay.body.grantRef, first.body.grantRef);
  assert.equal(replay.body.lotRef, first.body.lotRef);
  assert.equal((await rows("SELECT * FROM platform_coin_lots")).length, 1);
  assert.equal((await rows("SELECT * FROM platform_account_coin_grants")).length, 1);
  const wallet = await rows("SELECT version FROM platform_coin_wallets");
  assert.equal(wallet[0].version, 1);

  const conflict = await call(`${ROOT}/acct-user-1/grant-coins`, {
    ...body, amountUnits: 26,
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error, "grant_idempotency_conflict");
  assert.equal((await rows("SELECT * FROM platform_coin_lots")).length, 1);
});

test("relay whitelist: grant-coins entry only, exact shape", () => {
  const route = resolveRelayMoneyRoute(
    "/api/write/v1/admin/platform/user-monitor/accounts/acct-1/grant-coins",
    "");
  assert.deepEqual(route, {
    workerPath: "/api/admin/platform/user-monitor/accounts/acct-1/grant-coins",
    kind: "user_admin_write", method: "POST",
  });
  assert.equal(resolveRelayMoneyRoute(
    "/api/write/v1/admin/platform/user-monitor/accounts/acct-1/grant-coins",
    "?x=1"), null);
  assert.equal(resolveRelayMoneyRoute(
    "/api/read/v1/admin/platform/user-monitor/accounts/acct-1/grant-coins",
    ""), null);
});
