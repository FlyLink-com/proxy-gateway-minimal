// Admin backend Worker routes (/api/admin/*, /api/admin-auth/*) against
// a real Miniflare D1 with the real migrations applied. Session is
// injected (sessionValidator); writes run in synthetic_only gate mode
// through the epoch-fenced batch. No deployment, no remote resources.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { Miniflare } from "miniflare";
import { splitMigrationStatements } from "./helpers.mjs";
import { handleAdminBackend } from "../src/admin-backend-routes.mjs";

const NOW = Date.parse("2026-12-10T12:00:00.000Z");
const MIGRATIONS = [
  "0001_accounts_slice.sql", "0002_write_idempotency.sql",
  "0003_agent_protocol_slice.sql", "0004_identity_bindings_slice.sql",
  "0005_writer_authority_guard_slice.sql",
  "0006_writer_authority_insert_guard_slice.sql",
  "0007_c1_delta_progress_guard_slice.sql",
  "0008_cognito_identity_bindings_slice.sql",
  "0009_subscription_metering_slice.sql",
  "0010_subscription_runtime_distribution.sql",
  "0011_admin_cognito_binding_per_surface.sql",
  "0013_usage_rollup_cycle_baseline.sql",
  "0014_admin_supply_desired.sql",
  // Worker fencing batch 1: global authority domain. The admin money
  // gate (batch 4) reads the global row, so this DB needs the table.
  "0020_writer_authority_global_slice.sql",
  "0037_subscription_first_pull_activation.sql",
];

// Tables the production D1 carries from the data load but that have no
// Worker migration; minimal columns the admin routes actually read.
const FIXTURE_DDL = [
  `CREATE TABLE checkout_candidate_marker (
     singleton INTEGER PRIMARY KEY, mode TEXT NOT NULL)`,
  `INSERT INTO checkout_candidate_marker VALUES (1, 'synthetic_only')`,
  `CREATE TABLE platform_entitlements (
     id TEXT PRIMARY KEY, account_id TEXT NOT NULL, plan TEXT, status TEXT,
     valid_from TEXT, valid_until TEXT, max_devices INTEGER,
     traffic_limit_bytes INTEGER, created_at TEXT, updated_at TEXT)`,
  `CREATE TABLE platform_coin_wallets (
     wallet_ref TEXT PRIMARY KEY, account_id TEXT NOT NULL,
     status TEXT NOT NULL, version INTEGER NOT NULL)`,
  `CREATE TABLE platform_coin_lots (
     lot_ref TEXT PRIMARY KEY, wallet_ref TEXT NOT NULL, coin_type TEXT,
     available_units INTEGER NOT NULL DEFAULT 0,
     pending_units INTEGER NOT NULL DEFAULT 0,
     held_units INTEGER NOT NULL DEFAULT 0,
     expires_at TEXT, source_type TEXT)`,
  `CREATE TABLE platform_coin_ledger_entries (
     entry_ref TEXT PRIMARY KEY, wallet_ref TEXT NOT NULL, lot_ref TEXT,
     operation TEXT, amount_units INTEGER, occurred_at TEXT, source_type TEXT)`,
  `CREATE TABLE platform_payment_orders (
     payment_order_ref TEXT PRIMARY KEY, account_id TEXT, status TEXT,
     amount_minor INTEGER, currency TEXT, currency_exponent INTEGER,
     created_at TEXT)`,
  `CREATE TABLE platform_coin_commerce_offer_versions (
     offer_version_ref TEXT PRIMARY KEY, delivery_kind TEXT)`,
  `CREATE TABLE platform_coin_commerce_orders (
     order_ref TEXT PRIMARY KEY, account_id TEXT, payment_status TEXT,
     amount_units INTEGER, offer_version_ref TEXT, created_at TEXT)`,
  `CREATE TABLE platform_referral_bindings (
     account_id TEXT PRIMARY KEY, referrer_id TEXT, registered_at TEXT)`,
  `CREATE TABLE platform_referral_origins (account_id TEXT PRIMARY KEY)`,
  `CREATE TABLE platform_referral_policies (
     effective_at TEXT, policy_json TEXT)`,
];

const SEED = [
  `INSERT INTO platform_accounts VALUES
     ('acct-1','owner-1','active','2026-12-09T08:00:00.000Z','2026-12-09T08:00:00.000Z',
      '{"registrationSource":"self_service_portal","loginRef":"user@example.com"}'),
     ('acct-2','owner-2','suspended','2026-12-08T08:00:00.000Z','2026-12-08T08:00:00.000Z','{}')`,
  `INSERT INTO subscription_tenants
     (id,display_name,status,expires_at,node_id,credential_mode,token_hash,token_prefix,created_at,updated_at)
   VALUES
     ('t1','T1','active','2027-01-01T00:00:00.000Z','n1','shared-node','h1','p1','2026-12-01T00:00:00.000Z','2026-12-01T00:00:00.000Z'),
     ('t2','T2','active','2026-12-15T00:00:00.000Z','n1','shared-node','h2','p2','2026-12-01T00:00:00.000Z','2026-12-01T00:00:00.000Z'),
     ('t3','T3','disabled','2027-01-01T00:00:00.000Z','n1','shared-node','h3','p3','2026-12-01T00:00:00.000Z','2026-12-01T00:00:00.000Z'),
     ('t4','T4','active','2026-12-01T00:00:00.000Z','n1','shared-node','h4','p4','2026-11-01T00:00:00.000Z','2026-11-01T00:00:00.000Z'),
     ('t5','T5','active','2027-02-08T00:00:00.000Z','n1','shared-node','h5','p5','2026-12-10T00:00:00.000Z','2026-12-10T00:00:00.000Z'),
     ('t6','T6','active','2027-12-10T00:00:00.000Z','n1','shared-node','h6','p6','2026-12-10T00:00:00.000Z','2026-12-10T00:00:00.000Z')`,
  // t5: first-pull pending inside 90-day window; placeholder expiry
  // is future but must count as unactivated, never active (Yi 2026-12-28).
  `INSERT INTO platform_subscription_activations
     (link_id,tenant_id,entitlement_id,request_id,state,duration_days,
      generated_at,activation_deadline_at,activated_at,voided_at,created_at,updated_at)
   VALUES ('link-t5','t5','ent-t5','req-t5','pending',60,
     '2026-12-10T00:00:00.000Z','2027-03-10T00:00:00.000Z',NULL,NULL,
     '2026-12-10T00:00:00.000Z','2026-12-10T00:00:00.000Z'),
     ('link-t6','t6','ent-t6','req-t6','voided',365,
     '2026-08-01T00:00:00.000Z','2026-10-30T00:00:00.000Z',NULL,'2026-10-30T00:00:00.000Z',
     '2026-08-01T00:00:00.000Z','2026-10-30T00:00:00.000Z')`,
  `INSERT INTO platform_entitlements VALUES
     ('ent-1','acct-1','monthly_basic','active','2026-12-01T00:00:00.000Z','2027-01-01T00:00:00.000Z',3,1073741824,'2026-12-01T00:00:00.000Z','2026-12-01T00:00:00.000Z'),
     ('ent-2','acct-2','yearly','suspended','2026-12-01T00:00:00.000Z','2027-12-01T00:00:00.000Z',5,0,'2026-12-01T00:00:00.000Z','2026-12-01T00:00:00.000Z')`,
  `INSERT INTO platform_usage_rollups
     (edge_credential_ref,account_id,entitlement_id,request_id,channel_ref,upload_bytes,download_bytes,total_bytes,last_observed_at,updated_at)
   VALUES ('cred-1','acct-1','ent-1','req-1','channel-vultr-a-vless-reality-tcp',100,200,300,'2026-12-10T10:30:00.000Z','2026-12-10T10:30:00.000Z')`,
  `INSERT INTO platform_usage_samples
     (id,source_ref,channel_ref,edge_credential_ref,account_id,entitlement_id,request_id,observed_at,interval_started_at,interval_ended_at,upload_bytes,download_bytes,total_bytes,sample_digest,created_at)
   VALUES ('s1','full_metering_xray_cumulative_v1','channel-vultr-a-vless-reality-tcp','cred-1','acct-1','ent-1','req-1','2026-12-10T10:30:00.000Z','2026-12-10T10:00:00.000Z','2026-12-10T10:30:00.000Z',100,200,300,'digest-1','2026-12-10T10:30:00.000Z')`,
  `INSERT INTO platform_coin_wallets VALUES ('wallet-1','acct-1','active',3)`,
  `INSERT INTO platform_coin_lots VALUES
     ('lot-paid','wallet-1','paid_coins',500,0,0,NULL,'verified_payment_capture'),
     ('lot-bonus','wallet-1','bonus_coins',100,0,0,'2027-06-01T00:00:00.000Z','portal_registration_welcome_bonus'),
     ('lot-reward','wallet-1','reward_coins',50,0,0,NULL,'portal_first_recharge_reward')`,
  `INSERT INTO platform_coin_ledger_entries VALUES
     ('entry-1','wallet-1','lot-paid','credit',500,'2026-12-09T10:00:00.000Z','verified_payment_capture'),
     ('entry-2','wallet-1','lot-paid','held_to_consumed',20,'2026-12-10T09:00:00.000Z','spend')`,
  `INSERT INTO platform_payment_orders VALUES
     ('pay-1','acct-1','credited',1999,'USD',2,'2026-12-09T10:00:00.000Z')`,
  `INSERT INTO platform_coin_commerce_offer_versions VALUES ('ver-1','subscription_plan')`,
  `INSERT INTO platform_coin_commerce_orders VALUES
     ('ord-1','acct-1','captured',300,'ver-1','2026-12-09T11:00:00.000Z')`,
  `INSERT INTO platform_referral_bindings VALUES ('acct-2','acct-1','2026-12-08T10:00:00.000Z')`,
  `INSERT INTO platform_referral_origins VALUES ('acct-2')`,
  `INSERT INTO platform_referral_policies VALUES
     ('2026-12-01T00:00:00.000Z','{"rateBps":1000,"effectiveAt":"2026-12-01T00:00:00.000Z"}')`,
  // Writer authority: BWH_ACTIVE epoch1 -> FROZEN epoch2 -> D1_ACTIVE epoch3.
  `UPDATE platform_writer_authority SET phase='FROZEN', epoch=2, changed_at='2026-12-10T00:00:00.000Z' WHERE singleton=1`,
  `UPDATE platform_writer_authority SET authority='D1', phase='D1_ACTIVE', epoch=3, changed_at='2026-12-10T00:00:00.000Z' WHERE singleton=1`,
  // Worker fencing batch 4: the money gate reads the GLOBAL row now,
  // so seed it in the post-takeover shape (FROZEN/20 receipted seed
  // -> D1_ACTIVE/21), same as the checkout fixture. The Agent row
  // above stays D1_ACTIVE/3.
  `INSERT INTO platform_writer_authority_global
     (singleton, authority, phase, epoch, changed_at, receipt_ref)
   VALUES (1, 'BWH', 'FROZEN', 20, '2026-12-10T00:00:00.000Z', 'synth-takeover-freeze-20')`,
  `UPDATE platform_writer_authority_global SET authority='D1', phase='D1_ACTIVE', epoch=21,
     changed_at='2026-12-10T00:00:01.000Z' WHERE singleton=1`,
];

async function setup() {
  const mf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response('ok'); } };",
    d1Databases: ["CONTROL_DB"],
  });
  const db = await mf.getD1Database("CONTROL_DB");
  try {
  for (const name of MIGRATIONS) {
    const sql = await readFile(new URL(`../migrations/${name}`, import.meta.url), "utf8");
    const statements = splitMigrationStatements(sql);
    await db.batch(statements.map((s) => db.prepare(s)));
  }
  await db.batch([...FIXTURE_DDL, ...SEED].map((s) => db.prepare(s)));
  } catch (error) {
    await mf.dispose();
    throw error;
  }
  const env = {
    CONTROL_DB: db,
    BUSINESS_WRITE_ISOLATION_MODE: "synthetic_only",
    THIRD_PARTY_SUBSCRIPTION_SECRET_KEY: "ab".repeat(32),
    SUBSCRIPTION_PROXY_CONFIG_JSON: JSON.stringify({
      servers: [
        { name: "Tokyo Node 1", protocol: "vless", countryCode: "JP", host: "jp.example.com", port: 443 },
        { name: "SG Node 1", protocol: "hysteria2", countryCode: "SG", host: "sg.example.com", port: 443 },
      ],
    }),
  };
  const actor = {
    subject: "admin-subject-1", accountRef: "cognito-admin:admin-subject-1",
    scopes: ["admin"], authTime: Math.floor(NOW / 1000) - 60,
    expiresAt: Math.floor(NOW / 1000) + 3600,
  };
  const options = { now: NOW, sessionValidator: async () => ({ actor }) };
  const call = async (path, init = {}, envOverride, optionsOverride) => {
    const response = await handleAdminBackend(
      new Request(`https://admin.test${path}`, init),
      envOverride ?? env,
      optionsOverride ?? options,
    );
    return { status: response.status, body: await response.json() };
  };
  return { mf, db, env, options, call };
}

test("unauthenticated is 401, session shape, logout", async (t) => {
  const { mf, call } = await setup();
  t.after(() => mf.dispose());
  const denied = await call("/api/admin/overview", {}, undefined, {
    now: NOW,
    sessionValidator: async () => ({
      response: new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }),
    }),
  });
  assert.equal(denied.status, 401);
  const session = await call("/api/admin-auth/session");
  assert.equal(session.status, 200);
  assert.equal(session.body.authenticated, true);
  assert.equal(session.body.session.authMethod, "totp");
  assert.equal(session.body.session.status, "active");
  assert.equal(session.body.mfaFresh, true);
  const logout = await call("/api/admin-auth/logout", { method: "POST" });
  assert.deepEqual(logout.body, { loggedOut: true, ok: true });
  const unknown = await call("/api/admin/nope");
  assert.equal(unknown.status, 404);
});

test("overview and dashboard summary are honest about missing sources", async (t) => {
  const { mf, call } = await setup();
  t.after(() => mf.dispose());
  const overview = await call("/api/admin/overview");
  assert.equal(overview.status, 200);
  assert.deepEqual(overview.body.counts, {
    total: 6, active: 1, expiring: 1, disabledOrExpired: 3, unactivated: 1,
  });
  assert.deepEqual(overview.body.nodes, []);
  assert.equal(overview.body.distribution.ready, false);
  const dash = await call("/api/admin/operations/dashboard-summary");
  assert.equal(dash.status, 200);
  assert.equal(dash.body.schemaVersion, "operations-dashboard-summary/v1");
  assert.equal(dash.body.freshness, "partial");
  assert.equal(dash.body.data.subscriptions.total, 6);
  assert.equal(dash.body.data.registrationGrowth.availability, "ready");
  assert.equal(dash.body.data.registrationGrowth.registeredCount, 1);
  assert.equal(dash.body.data.registrationGrowth.otherCreatedCount, 1);
  assert.equal(dash.body.data.trafficCollector.availability, "not_connected");
  assert.equal(dash.body.data.platformHealth.availability, "not_connected");
  assert.ok(dash.body.warnings.some((w) => w.code === "source_partial"));
});

test("platform accounts, entitlements, usage monitor, collector", async (t) => {
  const { mf, call } = await setup();
  t.after(() => mf.dispose());
  const accounts = await call("/api/admin/platform/accounts");
  assert.equal(accounts.status, 200);
  assert.equal(accounts.body.items.length, 2);
  const first = accounts.body.items.find((i) => i.id === "acct-1");
  assert.equal(first.entitlementCount, 1);
  assert.equal(first.usableEntitlementCount, 1);
  assert.equal(first.email, "u***@example.com");
  const ents = await call("/api/admin/platform/entitlements?accountId=acct-1");
  assert.equal(ents.body.items.length, 1);
  assert.equal(ents.body.items[0].usable, true);
  assert.equal(ents.body.items[0].plan, "monthly_basic");
  const monitor = await call("/api/admin/platform/subscription-usage-monitor");
  assert.equal(monitor.status, 200);
  const item = monitor.body.monitor.items.find((i) => i.entitlementId === "ent-1");
  assert.equal(item.usedBytes, 300);
  assert.equal(item.usageStatus, "measured");
  const idle = monitor.body.monitor.items.find((i) => i.entitlementId === "ent-2");
  assert.equal(idle.usageStatus, "not_collected");
  assert.equal(monitor.body.monitor.series.points.length, 1);
  const collector = await call("/api/admin/platform/traffic-collector-status");
  assert.equal(collector.body.collectorStatus.availability, "not_configured");
  assert.deepEqual(collector.body.collectorStatus.collectors, []);
});

test("user monitor growth, accounts, coins, traffic, ledger summary", async (t) => {
  const { mf, call } = await setup();
  t.after(() => mf.dispose());
  const range = "from=2026-12-08T00:00:00.000Z&to=2026-12-10T00:00:00.000Z";
  const growth = await call(`/api/admin/platform/user-monitor/growth?${range}`);
  assert.equal(growth.status, 200);
  assert.equal(growth.body.registeredCount, 1);
  assert.equal(growth.body.otherCreatedCount, 1);
  // Asia/Shanghai days intersecting the UTC range: 12-08/09/10.
  assert.equal(growth.body.timezone, "Asia/Shanghai");
  assert.deepEqual(growth.body.points.map((point) => point.day),
    ["2026-12-08", "2026-12-09", "2026-12-10"]);
  assert.equal(growth.body.points[1].registeredCount, 1);
  assert.equal(growth.body.points[0].otherCreatedCount, 1);
  const accounts = await call("/api/admin/platform/user-monitor/accounts?limit=1");
  assert.equal(accounts.body.items.length, 1);
  assert.equal(accounts.body.items[0].id, "acct-1");
  assert.ok(accounts.body.nextCursor);
  const page2 = await call(
    `/api/admin/platform/user-monitor/accounts?limit=1&cursor=${encodeURIComponent(accounts.body.nextCursor)}`,
  );
  assert.equal(page2.body.items[0].id, "acct-2");
  const coins = await call("/api/admin/platform/user-monitor/accounts/acct-1/coins");
  assert.equal(coins.status, 200);
  assert.deepEqual(coins.body.wallet.balances, {
    paidCoins: 500, bonusCoins: 100, rewardCoins: 50,
  });
  assert.equal(coins.body.wallet.spendableUnits, 650);
  assert.equal(coins.body.entries.length, 2);
  assert.equal(coins.body.entries[0].category, "held_to_consumed");
  const noWallet = await call("/api/admin/platform/user-monitor/accounts/acct-2/coins");
  assert.equal(noWallet.body.wallet.status, "not_created");
  const missing = await call("/api/admin/platform/user-monitor/accounts/acct-9/coins");
  assert.equal(missing.status, 404);
  const traffic = await call(
    "/api/admin/platform/user-monitor/accounts/acct-1/traffic?from=2026-12-10T00:00:00.000Z&to=2026-12-11T00:00:00.000Z",
  );
  assert.equal(traffic.body.state, "measured");
  assert.equal(traffic.body.totalBytes, 300);
  const emptyTraffic = await call(
    "/api/admin/platform/user-monitor/accounts/acct-2/traffic?from=2026-12-10T00:00:00.000Z&to=2026-12-11T00:00:00.000Z",
  );
  assert.equal(emptyTraffic.body.state, "not_collected");
  assert.equal(emptyTraffic.body.totalBytes, null);
  const summary = await call("/api/admin/platform/user-monitor/usage-ledger-summary");
  assert.equal(summary.status, 200);
  assert.equal(summary.body.schemaVersion, "admin-usage-ledger/v1");
  assert.deepEqual(summary.body.windows.map((w) => w.id),
    ["all_time", "last_24h", "last_7d", "month_to_date"]);
  assert.equal(summary.body.windows[0].totalBytes, "300");
  assert.equal(
    summary.body.windows[0].sources.find((s) => s.category === "local_vless").totalBytes,
    "300",
  );
  assert.equal(summary.body.reconciliation.state, "totals_match");
});

test("user monitor accounts q search, source filter, masked email", async (t) => {
  const { mf, db, call } = await setup();
  t.after(() => mf.dispose());
  const account = (id, createdAt, metadata) => db.prepare(
    "INSERT INTO platform_accounts VALUES (?, ?, 'active', ?, ?, ?)",
  ).bind(id, id, createdAt, createdAt, JSON.stringify(metadata));
  await db.batch([
    account("acct-cognito", "2026-12-09T09:00:00.000Z", {
      registrationSource: "self_service_cognito",
      loginRef: "Cognito.User@Example.com",
      displayEmailMasked: "co***@example.com",
    }),
    account("acct-authority", "2026-12-09T10:00:00.000Z", {
      registrationSource: "authority_portal", loginRef: "auth@example.com",
    }),
    account("admin_generated_links", "2026-12-09T11:00:00.000Z", {
      source: "admin_generated_link",
    }),
    account("acct-issued", "2026-12-09T12:00:00.000Z", {
      source: "platform-issue-subscription",
    }),
    account("acct-percent", "2026-12-09T13:00:00.000Z", {
      loginRef: "pct%_user@example.com",
    }),
  ]);
  const base = "/api/admin/platform/user-monitor/accounts";
  const ids = (body) => body.items.map((item) => item.id);

  // excludeDisabled=1 filters in SQL before totalCount/pagination:
  // the newest account is disabled, yet limit=2 still returns a
  // full page and totalCount excludes it (contract with Admin
  // directory default-hide, 2026-12-31).
  await db.prepare(
    "INSERT INTO platform_accounts VALUES (?, ?, 'disabled', ?, ?, ?)",
  ).bind("acct-disabled", "acct-disabled",
    "2026-12-09T14:00:00.000Z", "2026-12-09T14:00:00.000Z",
    JSON.stringify({ loginRef: "disabled@example.com" })).run();
  const hidden = await call(`${base}?excludeDisabled=1&limit=2`);
  assert.equal(hidden.status, 200, JSON.stringify(hidden.body));
  assert.deepEqual(ids(hidden.body), ["acct-percent", "acct-issued"]);
  assert.equal(hidden.body.totalCount, 7);
  assert.ok(hidden.body.items.every((item) => item.status !== "disabled"));
  const shown = await call(`${base}?limit=2`);
  assert.deepEqual(ids(shown.body), ["acct-disabled", "acct-percent"]);
  assert.equal(shown.body.totalCount, 8);
  const onlyDisabled = await call(`${base}?status=disabled`);
  assert.deepEqual(ids(onlyDisabled.body), ["acct-disabled"]);
  const badExclude = await call(`${base}?excludeDisabled=yes`);
  assert.equal(badExclude.status, 400);
  assert.equal(badExclude.body.error, "invalid_query");

  // q matches the raw email server-side (case-insensitive substring);
  // only the masked label comes back.
  const byEmail = await call(`${base}?q=${encodeURIComponent("cognito.user@")}`);
  assert.equal(byEmail.status, 200, JSON.stringify(byEmail.body));
  assert.deepEqual(ids(byEmail.body), ["acct-cognito"]);
  assert.equal(byEmail.body.items[0].email, "co***@example.com");
  assert.equal(byEmail.body.items[0].source, "self_service");
  assert.equal(byEmail.body.items[0].registrationSource, "self_service_cognito");
  assert.doesNotMatch(JSON.stringify(byEmail.body), /cognito\.user/i);

  // q matches a partial account id.
  const byId = await call(`${base}?q=authority`);
  assert.deepEqual(ids(byId.body), ["acct-authority"]);
  assert.equal(byId.body.items[0].email, "au***@example.com");
  assert.equal(byId.body.items[0].source, "authority_portal");

  // LIKE wildcards in q are literal, not pattern operators.
  const literal = await call(`${base}?q=${encodeURIComponent("pct%_user")}`);
  assert.deepEqual(ids(literal.body), ["acct-percent"]);
  const wildcard = await call(`${base}?q=${encodeURIComponent("%")}`);
  assert.deepEqual(ids(wildcard.body), ["acct-percent"]);

  // Source filter covers every origin account creation writes.
  const selfService = await call(`${base}?source=self_service&limit=100`);
  assert.deepEqual(ids(selfService.body).sort(), ["acct-1", "acct-cognito"]);
  for (const [source, expected] of [
    ["authority_portal", ["acct-authority"]],
    ["admin_generated", ["admin_generated_links"]],
    ["system_issuance", ["acct-issued"]],
    ["other", ["acct-2", "acct-disabled", "acct-percent"]],
  ]) {
    const filtered = await call(`${base}?source=${source}&limit=100`);
    assert.equal(filtered.status, 200, source);
    assert.deepEqual(ids(filtered.body).sort(), expected.sort(), source);
    assert.ok(filtered.body.items.every((item) => item.source === source));
  }
  const noEmail = await call(`${base}?source=admin_generated`);
  assert.equal(noEmail.body.items[0].email, null);

  // q and source compose; bad values are invalid_query.
  const composed = await call(`${base}?q=acct-&source=self_service`);
  assert.deepEqual(ids(composed.body), ["acct-cognito", "acct-1"]);
  for (const bad of [
    `${base}?source=gift_card`,
    `${base}?q=${"x".repeat(129)}`,
    `${base}?q=a&q=b`,
  ]) {
    const rejected = await call(bad);
    assert.equal(rejected.status, 400, bad);
    assert.equal(rejected.body.error, "invalid_query");
  }

  // Platform accounts list: same server-side email search + source.
  const platform = await call(
    `/api/admin/platform/accounts?q=${encodeURIComponent("auth@example")}`);
  assert.equal(platform.status, 200, JSON.stringify(platform.body));
  assert.deepEqual(platform.body.items.map((item) => item.id),
    ["acct-authority"]);
  assert.equal(platform.body.items[0].source, "authority_portal");
  assert.doesNotMatch(JSON.stringify(platform.body), /auth@example\.com/);
  const platformSource = await call(
    "/api/admin/platform/accounts?source=system_issuance");
  assert.deepEqual(platformSource.body.items.map((item) => item.id),
    ["acct-issued"]);

  // Orders for the detail drawer: accountId alone defaults to the
  // trailing 366 days; a half range stays invalid.
  const orders = await call("/api/admin/user-commerce/orders?accountId=acct-1");
  assert.equal(orders.status, 200, JSON.stringify(orders.body));
  assert.equal(orders.body.orders.length, 2);
  const half = await call(
    "/api/admin/user-commerce/orders?accountId=acct-1&from=2026-12-01");
  assert.equal(half.status, 400);
  const ledgerNoRange = await call(
    "/api/admin/user-commerce/ledger?accountId=acct-1");
  assert.equal(ledgerNoRange.status, 400);
});

test("user monitor subscriptionName for issued accounts without email", async (t) => {
  const { mf, db, call } = await setup();
  t.after(() => mf.dispose());
  const account = (id, createdAt, metadata) => db.prepare(
    "INSERT INTO platform_accounts VALUES (?, ?, 'active', ?, ?, ?)",
  ).bind(id, id, createdAt, createdAt, JSON.stringify(metadata));
  const request = (id, accountId, status, createdAt) => db.prepare(
    `INSERT INTO platform_issuance_requests
       (id, account_id, entitlement_id, approval_ref, status, quantity,
        node_id, purpose, requested_by_ref, created_at, updated_at)
     VALUES (?, ?, 'ent-x', 'appr-x', ?, 1, 'n1', 'admin_link', 'admin', ?, ?)`,
  ).bind(id, accountId, status, createdAt, createdAt);
  const link = (id, requestId, createdAt) => db.prepare(
    `INSERT INTO platform_issued_subscription_links
       (id, request_id, tenant_ref, artifact_ref, status, created_at, updated_at)
     VALUES (?, ?, 'tenant-sub', 'art-x', 'active', ?, ?)`,
  ).bind(id, requestId, createdAt, createdAt);
  await db.batch([
    db.prepare(
      `INSERT INTO subscription_tenants
         (id, display_name, status, expires_at, node_id, credential_mode,
          token_hash, token_prefix, created_at, updated_at)
       VALUES ('tenant-sub', '生产验证-自有供给', 'active',
         '2027-01-01T00:00:00.000Z', 'n1', 'shared-node', 'hx', 'px',
         '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`),
    account("acct-subname", "2026-12-09T15:00:00.000Z",
      { source: "admin_generated_link" }),
    account("acct-issued-planned", "2026-12-09T16:00:00.000Z",
      { source: "platform-issue-subscription" }),
    request("req-sub", "acct-subname", "issued", "2026-12-09T15:30:00.000Z"),
    link("link-sub", "req-sub", "2026-12-09T15:30:00.000Z"),
    request("req-planned", "acct-issued-planned", "planned",
      "2026-12-09T16:30:00.000Z"),
    // Same tenant linked from accounts that must NOT expose the
    // name: a self-service account with an email, and an
    // other-source account without one (source gate).
    request("req-acct1", "acct-1", "issued", "2026-12-09T17:00:00.000Z"),
    link("link-acct1", "req-acct1", "2026-12-09T17:00:00.000Z"),
    request("req-acct2", "acct-2", "issued", "2026-12-09T17:30:00.000Z"),
    link("link-acct2", "req-acct2", "2026-12-09T17:30:00.000Z"),
  ]);
  const base = "/api/admin/platform/user-monitor/accounts";
  const directory = await call(`${base}?limit=100`);
  assert.equal(directory.status, 200, JSON.stringify(directory.body));
  const byId = new Map(directory.body.items.map((item) => [item.id, item]));

  const named = byId.get("acct-subname");
  assert.equal(named.email, null);
  assert.equal(named.source, "admin_generated");
  assert.equal(named.subscriptionName, "生产验证-自有供给");

  const planned = byId.get("acct-issued-planned");
  assert.equal(planned.email, null);
  assert.equal(planned.source, "system_issuance");
  assert.ok(!("subscriptionName" in planned));

  const withEmail = byId.get("acct-1");
  assert.ok(withEmail.email);
  assert.ok(!("subscriptionName" in withEmail));

  const otherSource = byId.get("acct-2");
  assert.equal(otherSource.email, null);
  assert.equal(otherSource.source, "other");
  assert.ok(!("subscriptionName" in otherSource));

  // Detail drawer follows the same rule.
  const detail = await call(`${base}/acct-subname/detail`);
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.equal(detail.body.account.email, null);
  assert.equal(detail.body.account.subscriptionName, "生产验证-自有供给");
  const detailPlanned = await call(`${base}/acct-issued-planned/detail`);
  assert.equal(detailPlanned.status, 200, JSON.stringify(detailPlanned.body));
  assert.ok(!("subscriptionName" in detailPlanned.body.account));
});

test("user commerce orders, ledger, share users, settlement", async (t) => {
  const { mf, call } = await setup();
  t.after(() => mf.dispose());
  const q = "accountId=acct-1&from=2026-12-01&to=2026-12-10";
  const orders = await call(`/api/admin/user-commerce/orders?${q}`);
  assert.equal(orders.status, 200);
  assert.equal(orders.body.orders.length, 2);
  const recharge = orders.body.orders.find((o) => o.kind === "recharge");
  assert.equal(recharge.amountLabel, "USD 19.99");
  assert.equal(recharge.createdAt, "2026-12-09T10:00:00Z");
  const subscription = orders.body.orders.find((o) => o.kind === "subscription");
  assert.equal(subscription.amountLabel, "300 Coins");
  const ledger = await call(`/api/admin/user-commerce/ledger?${q}`);
  assert.equal(ledger.body.entries.length, 2);
  assert.equal(ledger.body.entries.find((e) => e.direction === "credit").coins, "500");
  const share = await call(`/api/admin/user-commerce/share-users?${q}`);
  assert.equal(share.body.users.length, 1);
  assert.equal(share.body.users[0].firstRecharge, true);
  const settlement = await call("/api/admin/user-commerce/settlement");
  assert.deepEqual(settlement.body, {
    ratePercent: 10, effectiveAt: "2026-12-01", availableRewardCoins: "50",
  });
});

const YAML = [
  "proxies:",
  "  - name: HK ss",
  "    type: ss",
  "    server: 203.0.113.10",
  "    port: 8388",
  "    cipher: aes-256-gcm",
  "    password: synthetic-password",
  "  - name: JP vless",
  "    type: vless",
  "    server: 203.0.113.11",
  "    port: 443",
  "    uuid: 11111111-1111-4111-8111-111111111111",
  "    udp: true",
].join("\n");

test("third-party source lifecycle and distribution writes", async (t) => {
  const { mf, call, env } = await setup();
  t.after(() => mf.dispose());
  const json = (method, body) => ({
    method, headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  // Gate closed: zero writes, 503.
  const closed = await call("/api/admin/third-party-subscriptions/sources",
    json("POST", { name: "x", yamlContent: YAML, tiers: ["monthly_basic"], enabled: false }),
    { ...env, BUSINESS_WRITE_ISOLATION_MODE: undefined });
  assert.equal(closed.status, 503);
  const created = await call("/api/admin/third-party-subscriptions/sources",
    json("POST", { name: "测试来源", yamlContent: YAML, tiers: ["monthly_basic"], enabled: false }));
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.match(created.body.id, /^tpsrc_[0-9a-f]{32}$/);
  assert.equal(created.body.sourceKind, "inline-yaml");
  assert.equal(created.body.enabled, false);
  assert.equal(created.body.nodes.active, 2);
  const sourceId = created.body.id;
  const list = await call("/api/admin/third-party-subscriptions/sources");
  assert.equal(list.body.items.length, 1);
  const nodes = await call(`/api/admin/third-party-subscriptions/sources/${sourceId}/nodes`);
  assert.equal(nodes.status, 200);
  assert.equal(nodes.body.items.length, 2);
  assert.match(nodes.body.revision, /^[a-f0-9]{64}$/);
  // Rename one node via save (source still disabled).
  const renamed = nodes.body.items.map((item, index) => ({
    id: item.id, customName: index === 0 ? "香港节点" : null,
  }));
  const saved = await call(`/api/admin/third-party-subscriptions/sources/${sourceId}/nodes`,
    json("PUT", { revision: nodes.body.revision, nodes: renamed }));
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.ok(saved.body.items.some((i) => i.displayName.includes("香港节点")));
  // Stale revision conflicts.
  const stale = await call(`/api/admin/third-party-subscriptions/sources/${sourceId}/nodes`,
    json("PUT", { revision: nodes.body.revision, nodes: renamed }));
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error, "revision_conflict");
  // Enable, then save is blocked while enabled.
  const enabled = await call(`/api/admin/third-party-subscriptions/sources/${sourceId}/enable`,
    json("POST", { revision: saved.body.revision }));
  assert.equal(enabled.status, 200);
  assert.equal(enabled.body.enabled, true);
  const blocked = await call(`/api/admin/third-party-subscriptions/sources/${sourceId}/nodes`,
    json("PUT", { revision: enabled.body.revision, nodes: renamed }));
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.error, "source_enabled");
  // Distribution snapshot sees candidates and owned inventory.
  const dist = await call("/api/admin/third-party-subscriptions/distribution");
  assert.equal(dist.status, 200, JSON.stringify(dist.body));
  assert.equal(dist.body.candidates.length, 2);
  assert.equal(dist.body.owned.items.length, 2);
  assert.match(dist.body.owned.items[0].id, /^ownnode_[a-f0-9]{32}$/);
  assert.equal(dist.body.bwhSupply.state, "unavailable");
  const candidate = dist.body.candidates[0];
  const routes = dist.body.routes.map((route) => route.planId === "monthly_basic"
    ? { planId: route.planId, mode: "third-party", nodeIds: [candidate.id] }
    : { planId: route.planId, mode: "owned", nodeIds: [] });
  const routed = await call("/api/admin/third-party-subscriptions/distribution",
    json("PUT", { revision: dist.body.revision, routes }));
  assert.equal(routed.status, 200, JSON.stringify(routed.body));
  assert.equal(routed.body.routes.find((r) => r.planId === "monthly_basic").mode, "third-party");
  // Owned overrides.
  const ownedBody = {
    revision: routed.body.revision,
    enabled: true,
    nodes: routed.body.owned.items.map((item, index) => ({
      id: item.id, enabled: index === 0,
      customName: index === 0 ? "东京自有" : null, customCountryCode: null,
    })),
  };
  const ownedSaved = await call("/api/admin/third-party-subscriptions/distribution/owned",
    json("PUT", ownedBody));
  assert.equal(ownedSaved.status, 200, JSON.stringify(ownedSaved.body));
  assert.ok(ownedSaved.body.owned.items.some((i) => i.displayName.includes("东京自有")));
  // Supply: records desired state only, honestly transitioning.
  const supply = await call("/api/admin/third-party-subscriptions/distribution/supply",
    json("PUT", {
      revision: ownedSaved.body.revision,
      supplyRevision: ownedSaved.body.bwhSupply.revision,
      enabled: false,
    }));
  assert.equal(supply.status, 200, JSON.stringify(supply.body));
  assert.equal(supply.body.bwhSupply.state, "transitioning");
  assert.equal(supply.body.bwhSupply.observedAt, null);
  // Node disable + delete, source disable via PATCH.
  const current = await call(`/api/admin/third-party-subscriptions/sources/${sourceId}/nodes`);
  const target = current.body.items[0];
  const deleteEnabled = await call(
    `/api/admin/third-party-subscriptions/sources/${sourceId}/nodes/${target.id}`,
    json("DELETE", { revision: current.body.revision }));
  assert.equal(deleteEnabled.status, 409);
  assert.equal(deleteEnabled.body.error, "node_enabled");
  const disabledNode = await call(
    `/api/admin/third-party-subscriptions/sources/${sourceId}/nodes/${target.id}`,
    json("PATCH", { revision: current.body.revision, enabled: false }));
  assert.equal(disabledNode.status, 200, JSON.stringify(disabledNode.body));
  assert.equal(disabledNode.body.items.find((i) => i.id === target.id).enabled, false);
  const deleted = await call(
    `/api/admin/third-party-subscriptions/sources/${sourceId}/nodes/${target.id}`,
    json("DELETE", { revision: disabledNode.body.revision }));
  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.items.length, 1);
  const patched = await call(`/api/admin/third-party-subscriptions/sources/${sourceId}`,
    json("PATCH", { enabled: false }));
  assert.equal(patched.status, 200);
  assert.equal(patched.body.enabled, false);
});

test("user monitor registrations share/organic detail", async (t) => {
  const { mf, db, call } = await setup();
  t.after(() => mf.dispose());
  const account = (id, createdAt, metadata) => db.prepare(
    "INSERT INTO platform_accounts VALUES (?, ?, 'active', ?, ?, ?)",
  ).bind(id, id, createdAt, createdAt, JSON.stringify(metadata));
  const binding = (accountId, referrerId) => db.prepare(
    "INSERT INTO platform_referral_bindings VALUES (?, ?, '2026-12-09T00:00:00.000Z')",
  ).bind(accountId, referrerId);
  const portal = (extra) => ({ registrationSource: "self_service_portal", ...extra });
  await db.batch([
    account("acct-ref", "2026-11-01T00:00:00.000Z", { loginRef: "Ada@Example.com" }),
    account("acct-ref2", "2026-11-01T00:00:00.000Z", {}),
    account("acct-share-1", "2026-12-09T01:00:00.000Z",
      portal({ loginRef: "share+tag@example.com" })),
    account("acct-share-2", "2026-12-08T01:00:00.000Z", portal({})),
    account("acct-organic-1", "2026-12-09T02:00:00.000Z",
      portal({ loginRef: "organic@example.com" })),
    // Cognito-source registrations are part of the registered
    // population (phase-1 unified source set).
    account("acct-cognito-1", "2026-12-09T03:00:00.000Z",
      { registrationSource: "self_service_cognito", loginRef: "cog@example.com" }),
    binding("acct-share-1", "acct-ref"),
    binding("acct-share-2", "acct-ref2"),
    binding("acct-organic-1", null),
    binding("acct-cognito-1", "acct-ref"),
  ]);
  const range = "from=2026-12-08T00:00:00.000Z&to=2026-12-10T00:00:00.000Z";
  const base = "/api/admin/platform/user-monitor/registrations";

  const share = await call(`${base}?${range}&kind=share`);
  assert.equal(share.status, 200, JSON.stringify(share.body));
  assert.equal(share.body.schemaVersion, "admin-user-monitor/v1");
  assert.equal(share.body.kind, "share");
  assert.equal(share.body.attribution, "ready");
  assert.equal(share.body.total, 3);
  assert.equal(share.body.truncated, false);
  assert.deepEqual(share.body.links, [
    { label: "ad***@example.com", count: 2 },
    { label: "未记录邮箱", count: 1 },
  ]);
  assert.equal(
    share.body.links.reduce((sum, link) => sum + link.count, 0),
    share.body.total,
  );
  assert.deepEqual(share.body.accounts, [
    {
      email: "co***@example.com",
      createdAt: "2026-12-09T03:00:00.000Z",
      linkLabel: "ad***@example.com",
    },
    {
      email: "sh***@example.com",
      createdAt: "2026-12-09T01:00:00.000Z",
      linkLabel: "ad***@example.com",
    },
    {
      email: null,
      createdAt: "2026-12-08T01:00:00.000Z",
      linkLabel: "未记录邮箱",
    },
  ]);
  assert.doesNotMatch(JSON.stringify(share.body),
    /share\+tag|ada@example|acct-share|loginRef/i);

  // Organic = the rest of the growth registered population:
  // acct-organic-1 plus seeded acct-1 (no binding row).
  const organic = await call(`${base}?${range}&kind=organic`);
  assert.equal(organic.status, 200);
  assert.equal(organic.body.total, 2);
  assert.deepEqual(organic.body.links, []);
  assert.ok(organic.body.accounts.every((a) => a.linkLabel === null));
  assert.deepEqual(organic.body.accounts.map((a) => a.email),
    ["us***@example.com", "or***@example.com"]);

  // Day drill-down clips to that Asia/Shanghai day (start instant
  // 16:00Z of the previous UTC day).
  const day = await call(
    `${base}?${range}&kind=share&day=2026-12-08T16:00:00.000Z`);
  assert.equal(day.status, 200);
  assert.equal(day.body.from, "2026-12-08T16:00:00.000Z");
  assert.equal(day.body.to, "2026-12-09T16:00:00.000Z");
  assert.equal(day.body.total, 2);

  for (const bad of [
    `${base}?${range}`,
    `${base}?${range}&kind=paid`,
    `${base}?${range}&kind=share&day=2026-12-09T01:00:00.000Z`,
    `${base}?${range}&kind=share&day=2026-12-11T00:00:00.000Z`,
    `${base}?from=2026-11-01T00:00:00.000Z&to=2026-12-10T00:00:00.000Z&kind=share`,
    `${base}?${range}&kind=share&limit=10`,
    `${base}?kind=share`,
  ]) {
    const rejected = await call(bad);
    assert.equal(rejected.status, 400, bad);
    assert.equal(rejected.body.error, "invalid_query");
  }
  const post = await call(`${base}?${range}&kind=share`, { method: "POST" });
  assert.equal(post.status, 405);
  const denied = await call(`${base}?${range}&kind=share`, {}, undefined, {
    now: NOW,
    sessionValidator: async () => ({
      response: new Response(JSON.stringify({ error: "unauthorized" }),
        { status: 401 }),
    }),
  });
  assert.equal(denied.status, 401);

  // Accounts cap at 80 with truncated标记; total stays exact.
  const bulk = [];
  for (let i = 0; i < 85; i++) {
    bulk.push(account(`acct-bulk-${i}`, "2026-12-09T04:00:00.000Z",
      portal({ loginRef: `bulk${i}@example.com` })));
  }
  await db.batch(bulk);
  const capped = await call(`${base}?${range}&kind=organic`);
  assert.equal(capped.body.total, 87);
  assert.equal(capped.body.accounts.length, 80);
  assert.equal(capped.body.truncated, true);

  // Links cap at 40 distinct masked labels.
  const pairs = [];
  for (let i = 0; i < 45; i++) {
    const local = `${String.fromCharCode(97 + Math.floor(i / 26))}`
      + `${String.fromCharCode(97 + (i % 26))}x`;
    pairs.push(account(`acct-lref-${i}`, "2026-10-01T00:00:00.000Z",
      { loginRef: `${local}@example.com` }));
    pairs.push(account(`acct-lshare-${i}`, "2026-11-05T01:00:00.000Z",
      portal({ loginRef: `ls${i}@example.com` })));
    pairs.push(binding(`acct-lshare-${i}`, `acct-lref-${i}`));
  }
  await db.batch(pairs);
  const linkCapped = await call(
    `${base}?from=2026-11-05T00:00:00.000Z&to=2026-11-06T00:00:00.000Z&kind=share`);
  assert.equal(linkCapped.body.total, 45);
  assert.equal(linkCapped.body.links.length, 40);
  assert.equal(linkCapped.body.truncated, true);

  // No bindings table: attribution unavailable, empty set, no split.
  await db.prepare("DROP TABLE platform_referral_bindings").run();
  const unavailable = await call(`${base}?${range}&kind=share`);
  assert.equal(unavailable.status, 200);
  assert.equal(unavailable.body.attribution, "unavailable");
  assert.equal(unavailable.body.total, 0);
  assert.equal(unavailable.body.truncated, false);
  assert.deepEqual(unavailable.body.links, []);
  assert.deepEqual(unavailable.body.accounts, []);
});

test("user management phase1 views, stats, detail, commerce pagination", async (t) => {
  const { mf, db, call } = await setup();
  t.after(() => mf.dispose());
  const account = (id, createdAt, metadata, status = "active") => db.prepare(
    "INSERT INTO platform_accounts VALUES (?, ?, ?, ?, ?, ?)",
  ).bind(id, id, status, createdAt, createdAt, JSON.stringify(metadata));
  const entitlement = (id, accountId, validFrom, validUntil) => db.prepare(
    "INSERT INTO platform_entitlements VALUES (?, ?, 'monthly_basic', 'active', ?, ?, 3, 1073741824, ?, ?)",
  ).bind(id, accountId, validFrom, validUntil, validFrom, validFrom);
  await db.batch([
    // Two other-source accounts sharing one stored masked email and
    // no source marker: the pending-verification cohort (Yi 2026-12-29).
    account("acct-pending-1", "2026-12-09T14:00:00.000Z",
      { displayEmailMasked: "sa***@example.com" }),
    account("acct-pending-2", "2026-12-09T15:00:00.000Z",
      { displayEmailMasked: "sa***@example.com" }),
    // Registered, usable entitlement ending within 7 days, no successor.
    account("acct-expiring", "2026-12-10T00:30:00.000Z",
      { registrationSource: "self_service_cognito", loginRef: "exp@example.com" }),
    entitlement("ent-expiring", "acct-expiring",
      "2026-12-01T00:00:00.000Z", "2026-12-15T00:00:00.000Z"),
    // Registered, expiring entitlement but a confirmed successor.
    account("acct-successor", "2026-12-05T00:00:00.000Z",
      { registrationSource: "self_service_portal", loginRef: "suc@example.com" }),
    entitlement("ent-suc-1", "acct-successor",
      "2026-12-01T00:00:00.000Z", "2026-12-15T00:00:00.000Z"),
    entitlement("ent-suc-2", "acct-successor",
      "2026-12-15T00:00:00.000Z", "2027-01-15T00:00:00.000Z"),
    // Shanghai boundary: 2026-12-09T16:30Z is 2026-12-10 in Shanghai.
    account("acct-boundary", "2026-12-09T16:30:00.000Z",
      { registrationSource: "self_service_cognito", loginRef: "bnd@example.com" }),
  ]);
  const base = "/api/admin/platform/user-monitor/accounts";
  const ids = (body) => body.items.map((item) => item.id);

  const statsBefore = await call("/api/admin/platform/user-monitor/stats");
  assert.equal(statsBefore.status, 200, JSON.stringify(statsBefore.body));
  assert.equal(statsBefore.body.timezone, "Asia/Shanghai");
  assert.equal(statsBefore.body.registeredCount, 4);
  assert.equal(statsBefore.body.pendingVerificationCount, 2);
  assert.equal(statsBefore.body.todayNewRegisteredCount, 2);
  assert.equal(statsBefore.body.usableSubscriptionRegisteredCount, 3);
  assert.equal(statsBefore.body.expiringWithin7DaysRegisteredCount, 1);

  // Ten newer issued accounts must not change the registered count
  // nor make the registered first page false-empty.
  const issued = [];
  for (let i = 1; i <= 10; i++) {
    issued.push(account(`acct-issued-${String(i).padStart(2, "0")}`,
      `2026-12-10T${String(i).padStart(2, "0")}:00:00.000Z`,
      { source: "admin_generated_link" }));
  }
  await db.batch(issued);
  const statsAfter = await call("/api/admin/platform/user-monitor/stats");
  assert.equal(statsAfter.body.registeredCount, 4);
  assert.equal(statsAfter.body.issuedCount, 10);
  assert.equal(statsAfter.body.otherCount, 3);
  assert.equal(statsAfter.body.totalCount, 17);

  const registered = await call(`${base}?view=registered&limit=2`);
  assert.equal(registered.status, 200, JSON.stringify(registered.body));
  assert.equal(registered.body.totalCount, 4);
  assert.equal(registered.body.items.length, 2);
  assert.ok(registered.body.items.every((item) => item.view === "registered"));
  assert.ok(registered.body.items.every(
    (item) => item.pendingSourceVerification === false));
  assert.ok(registered.body.items[0].summary);

  const issuedView = await call(`${base}?view=issued&limit=100`);
  assert.equal(issuedView.body.totalCount, 10);
  assert.ok(ids(issuedView.body).every((id) => id.startsWith("acct-issued-")));

  const other = await call(`${base}?view=other&limit=100`);
  assert.deepEqual(ids(other.body).sort(),
    ["acct-2", "acct-pending-1", "acct-pending-2"]);
  for (const item of other.body.items) {
    assert.equal(item.pendingSourceVerification, item.id !== "acct-2", item.id);
  }

  // Masked-email search finds only-masked records inside their view,
  // and the same masked label opens two distinct accounts.
  const masked = await call(
    `${base}?view=other&q=${encodeURIComponent("sa***@example.com")}`);
  assert.deepEqual(ids(masked.body).sort(), ["acct-pending-1", "acct-pending-2"]);
  const maskedRegistered = await call(
    `${base}?view=registered&q=${encodeURIComponent("sa***@example.com")}`);
  assert.equal(maskedRegistered.body.totalCount, 0);
  // Exact ID crosses views.
  const exact = await call(`${base}?view=registered&accountId=acct-pending-1`);
  assert.deepEqual(ids(exact.body), ["acct-pending-1"]);
  assert.equal(exact.body.items[0].pendingSourceVerification, true);

  // Subscription filter applies before pagination, same conditions
  // as the stats counts above.
  const usable = await call(`${base}?view=registered&subscription=usable&limit=100`);
  assert.deepEqual(ids(usable.body).sort(),
    ["acct-1", "acct-expiring", "acct-successor"]);
  const expiring = await call(
    `${base}?view=registered&subscription=expiring_7d&limit=100`);
  assert.deepEqual(ids(expiring.body), ["acct-expiring"]);
  const noUsable = await call(
    `${base}?view=registered&subscription=no_usable&limit=100`);
  assert.deepEqual(ids(noUsable.body), ["acct-boundary"]);
  for (const bad of [`${base}?view=paid`, `${base}?subscription=online`]) {
    assert.equal((await call(bad)).status, 400, bad);
  }

  // Growth: the Shanghai 2026-12-10 day contains boundary+expiring.
  const growth = await call("/api/admin/platform/user-monitor/growth"
    + "?from=2026-12-09T16:00:00.000Z&to=2026-12-10T16:00:00.000Z");
  assert.equal(growth.body.points.length, 1);
  assert.equal(growth.body.points[0].day, "2026-12-10");
  assert.equal(growth.body.registeredCount, 2);

  // Detail drawer: split usability, three paid events, honest
  // unknown link/quota/online and unlinked Telegram.
  const detail = await call(`${base}/acct-1/detail`);
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.equal(detail.body.account.view, "registered");
  assert.equal(detail.body.usability.accountUsable, true);
  assert.equal(detail.body.usability.entitlementUsable, true);
  assert.equal(detail.body.usability.linkUsable, null);
  assert.equal(detail.body.usability.quotaState, "unknown");
  assert.equal(detail.body.usability.overall, "unknown_link_quota");
  assert.equal(detail.body.wallet.spendableUnits, 650);
  assert.equal(detail.body.usage.state, "measured");
  assert.equal(detail.body.usage.totalUsedBytes, 300);
  assert.equal(detail.body.usage.onlineState, "unknown");
  assert.equal(detail.body.paidEvents.rechargeReceived.count, 1);
  assert.equal(detail.body.paidEvents.planPurchasedWithCoins.count, 1);
  assert.equal(detail.body.paidEvents.entitlementGranted.count, 1);
  assert.equal(detail.body.support.telegram.availability, "not_linked");
  assert.equal(detail.body.subscriptions[0].usable, true);
  const detailPending = await call(`${base}/acct-pending-2/detail`);
  assert.equal(detailPending.body.account.id, "acct-pending-2");
  assert.equal(detailPending.body.account.email, "sa***@example.com");
  assert.equal(detailPending.body.account.pendingSourceVerification, true);
  const detailSuspended = await call(`${base}/acct-2/detail`);
  assert.equal(detailSuspended.body.usability.accountUsable, false);
  assert.equal(detailSuspended.body.usability.overall, "not_usable");
  assert.equal(detailSuspended.body.usage.state, "not_collected");
  assert.equal((await call(`${base}/acct-nope/detail`)).status, 404);

  // Commerce reads paginate instead of failing whole-request >100.
  const bulkOrders = [];
  const bulkLedger = [];
  const bulkShare = [];
  for (let i = 0; i < 105; i++) {
    const at = new Date(Date.parse("2026-12-01T00:00:00.000Z") + i * 60000)
      .toISOString();
    bulkOrders.push(db.prepare(
      "INSERT INTO platform_payment_orders VALUES (?, 'acct-1', 'credited', 100, 'USD', 2, ?)",
    ).bind(`pay-bulk-${String(i).padStart(3, "0")}`, at));
    bulkLedger.push(db.prepare(
      "INSERT INTO platform_coin_ledger_entries VALUES (?, 'wallet-1', 'lot-paid', 'credit', 1, ?, 'verified_payment_capture')",
    ).bind(`entry-bulk-${String(i).padStart(3, "0")}`, at));
    bulkShare.push(db.prepare(
      "INSERT INTO platform_referral_bindings VALUES (?, 'acct-1', ?)",
    ).bind(`share-bulk-${String(i).padStart(3, "0")}`, at));
  }
  await db.batch([...bulkOrders, ...bulkLedger, ...bulkShare]);

  const orders1 = await call("/api/admin/user-commerce/orders?accountId=acct-1");
  assert.equal(orders1.status, 200, JSON.stringify(orders1.body));
  assert.equal(orders1.body.orders.length, 100);
  assert.ok(orders1.body.nextCursor);
  const orders2 = await call("/api/admin/user-commerce/orders?accountId=acct-1"
    + `&cursor=${encodeURIComponent(orders1.body.nextCursor)}`);
  assert.equal(orders2.body.orders.length, 7);
  assert.equal(orders2.body.nextCursor, null);
  const orderRefs = [...orders1.body.orders, ...orders2.body.orders]
    .map((order) => order.orderRef);
  assert.equal(new Set(orderRefs).size, 107);

  const range = "accountId=acct-1&from=2026-11-01&to=2026-12-10";
  const ledger1 = await call(`/api/admin/user-commerce/ledger?${range}`);
  assert.equal(ledger1.body.entries.length, 100);
  const ledger2 = await call(`/api/admin/user-commerce/ledger?${range}`
    + `&cursor=${encodeURIComponent(ledger1.body.nextCursor)}`);
  assert.equal(ledger2.body.entries.length, 7);
  assert.equal(ledger2.body.nextCursor, null);

  const share1 = await call(`/api/admin/user-commerce/share-users?${range}`);
  assert.equal(share1.body.users.length, 100);
  const share2 = await call(`/api/admin/user-commerce/share-users?${range}`
    + `&cursor=${encodeURIComponent(share1.body.nextCursor)}`);
  assert.equal(share2.body.users.length, 6);
  assert.equal(share2.body.nextCursor, null);

  // R1: a full 100-account page must stay inside the D1 bound
  // parameter budget (summary queries chunk ids at 90), and the
  // detail entitlement projection must cover all rows, not the
  // first 100 detail rows.
  const bulkAccounts = [];
  for (let i = 0; i < 100; i++) {
    bulkAccounts.push(db.prepare(
      "INSERT INTO platform_accounts VALUES (?, ?, 'active', ?, ?, '{}')",
    ).bind(`acct-bulk-${i}`, `owner-bulk-${i}`,
      "2026-12-01T00:00:00.000Z", "2026-12-01T00:00:00.000Z"));
  }
  await db.batch(bulkAccounts);
  const fullPage = await call(`${base}?view=all&limit=100`);
  assert.equal(fullPage.status, 200, JSON.stringify(fullPage.body));
  assert.equal(fullPage.body.items.length, 100);

  await db.prepare(
    "INSERT INTO platform_accounts VALUES ('acct-r1','owner-r1','active',"
    + "'2026-12-01T00:00:00.000Z','2026-12-01T00:00:00.000Z','{}')",
  ).run();
  const bulkEnts = [db.prepare(
    "INSERT INTO platform_entitlements VALUES ('ent-r1-usable','acct-r1',"
    + "'yearly','active','2026-01-01T00:00:00.000Z',"
    + "'2027-06-01T00:00:00.000Z',5,0,'2026-01-01T00:00:00.000Z',"
    + "'2026-01-01T00:00:00.000Z')",
  )];
  for (let i = 0; i < 100; i++) {
    bulkEnts.push(db.prepare(
      "INSERT INTO platform_entitlements VALUES (?, 'acct-r1', 'monthly',"
      + "'active','2026-11-01T00:00:00.000Z','2026-12-01T00:00:00.000Z',"
      + "3,0,'2026-11-01T00:00:00.000Z','2026-11-01T00:00:00.000Z')",
    ).bind(`ent-r1-expired-${i}`));
  }
  await db.batch(bulkEnts);
  const detailR1 = await call(`${base}/acct-r1/detail`);
  assert.equal(detailR1.status, 200, JSON.stringify(detailR1.body));
  assert.equal(detailR1.body.usability.entitlementCount, 101);
  assert.equal(detailR1.body.usability.usableEntitlementCount, 1);
  assert.equal(detailR1.body.usability.entitlementUsable, true);
  assert.equal(detailR1.body.usability.lastUsableExpiryAt,
    "2027-06-01T00:00:00.000Z");
  assert.equal(detailR1.body.paidEvents.entitlementGranted.count, 101);
  assert.equal(detailR1.body.subscriptions.length, 100);
});
