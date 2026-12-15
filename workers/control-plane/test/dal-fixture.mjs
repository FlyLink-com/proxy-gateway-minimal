// DAL contract-test fixture: builds the schema both backends share,
// from the same DDL sources, so one contract suite runs identical
// scenarios against Miniflare D1 and better-sqlite3 :memory:.
//
// D1 side: createWorker() (real migrations 0001-0010, 0011_admin,
// 0011_refund, 0012-0019 + the 12-account seed) plus the synthetic
// checkout schema (53 statements: wallet / commerce tables +
// immutability triggers + indexes), the entitlements +
// access_requests tables from rc0000, and the payment orders /
// receipts + referral tables verbatim from the recharge and
// referral-entry test setups. Since S2-A landed (migrations
// 0015-0019), most of those fixture tables already exist when
// createWorker() returns, so each fixture statement is applied only
// when its table / index / trigger does not exist yet (see
// applyDdlIfAbsent). The migration definitions are the authority:
// S2-A derived them from the same sources, and the wallet / commerce
// / entitlements / access_requests definitions are identical.
//
// SQLite side: the same DDL list via db.exec, with the five
// digest-column renames of DAL_COLUMN_MAPPING applied — the only
// schema difference between the two backends (runbook Appendix E) —
// plus the real migration files verbatim (0001 / 0004 / 0009 / 0010 /
// 0011_refund / 0012 / 0013 / 0014 / 0015-0018, renames applied), so
// both backends run the strict S2-A schema. Migration 0019 (the 0011
// contents check) is not applied on the SQLite side: it requires the
// 0011_admin index, which the SQLite fixture does not install.
// Account seeds mirror FIXTURE_ACCOUNTS so both sides hold the same
// rows. Writes on the SQLite side are fenced by assertWritable inside
// the repositories; the fixture installs no authority row — the first
// repository write auto-installs BWH_ACTIVE.

import { readFile } from "node:fs/promises";
import Database from "better-sqlite3";
import { createWorker, splitMigrationStatements, FIXTURE_ACCOUNTS } from "./helpers.mjs";
import { DAL_COLUMN_MAPPING } from "../../../shared/domain/dal/repository-contracts.mjs";

// Column renames, longest D1 name first so create_idempotency_key_digest
// is renamed before the idempotency_key_digest substring inside it.
const SERVER_RENAMES = Object.values(DAL_COLUMN_MAPPING)
  .flatMap((columns) => Object.entries(columns))
  .sort((a, b) => b[0].length - a[0].length);

export function toServerSql(sql) {
  let out = sql;
  for (const [d1, server] of SERVER_RENAMES) out = out.replaceAll(d1, server);
  return out;
}

// Verbatim from workers/control-plane/rehearsal-plan50/
// rc0000_plan50_commerce_baseline.sql (entitlements + access_requests).
// issuance_requests already exists via migration 0009, so it is not
// repeated here. The recharge test's simplified entitlements DDL is
// NOT used: the subscription repository inserts max_artifacts /
// max_devices / traffic_limit_bytes, which only rc0000 carries.
const RC0000_DDL = [
  `CREATE TABLE platform_entitlements (
      id text primary key,
      account_id text not null references platform_accounts(id) on delete cascade,
      plan text not null,
      status text not null check (status in ('active', 'expired', 'revoked', 'suspended')),
      valid_from text not null,
      valid_until text not null,
      max_artifacts integer not null default 1,
      max_devices integer not null default 1,
      traffic_limit_bytes integer not null default 0,
      created_at text not null,
      updated_at text not null
    )`,
  `CREATE TABLE platform_portal_access_requests (
      id text primary key,
      portal_user_ref text not null,
      plan text not null check (plan in ('trial', 'monthly', 'yearly')),
      client_target text not null check (client_target in ('clash', 'karing')),
      duration_days integer not null check (duration_days > 0),
      quantity integer not null check (quantity > 0),
      status text not null check (status in (
        'pending_admin_review',
        'approved_pending_delivery',
        'delivered',
        'issued',
        'rejected',
        'disabled'
      )),
      next_action text not null,
      note_provided integer not null default 0 check (note_provided in (0, 1)),
      prior_trial_state text not null,
      submitted_at text not null,
      updated_at text not null,
      reviewed_at text,
      reviewed_by_ref text,
      safe_reason_code text,
      expires_at text,
      valid_until text,
      entitlement_ref text,
      access_grant_ref text,
      tenant_id text,
      artifact_id text,
      subscription_url text,
      edge_channel_ref text,
      edge_credential_ref text,
      edge_material_digest text,
      edge_lifecycle_mutation integer not null default 0 check (edge_lifecycle_mutation in (0, 1)),
      event_json text not null default '{}'
    )`,
];

// Verbatim from test/business-recharge-referral-refund.test.mjs
// (payment orders / receipts, referral policies / profiles /
// bindings / origins / accruals / events) and
// test/referral-entry.test.mjs (referral touches). The recharge
// setup's identity_bindings, entitlements and refunds tables are NOT
// repeated here: bindings come from migration 0004, entitlements
// from rc0000 above, refunds are out of scope for this batch.
const PAYMENT_AND_REFERRAL_DDL = [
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
  `CREATE TABLE platform_referral_touches (
      token_digest TEXT PRIMARY KEY, referrer_id TEXT NOT NULL,
      observed_at TEXT NOT NULL, expires_at TEXT NOT NULL)`,
];

// Real migration files the SQLite side applies verbatim (with the
// DAL_COLUMN_MAPPING renames); createWorker already applies these on
// the D1 side. 0019 is excluded (see the header comment).
const SQLITE_MIGRATION_FILES = [
  "0001_accounts_slice.sql",
  "0004_identity_bindings_slice.sql",
  "0009_subscription_metering_slice.sql",
  "0010_subscription_runtime_distribution.sql",
  "0011_refund_slice.sql",
  "0012_subscription_credential_materials.sql",
  "0013_usage_rollup_cycle_baseline.sql",
  "0014_admin_supply_desired.sql",
  "0015_coin_wallet_core_slice.sql",
  "0016_commerce_orders_slice.sql",
  "0017_plan50_slice.sql",
  "0018_payment_referral_slice.sql",
];

// The table / index / trigger a CREATE statement defines, or null
// for anything else. Used to skip fixture DDL the migrations
// already installed (S2-A: 0015-0019).
function ddlObjectName(sql) {
  const match = /^\s*CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|TRIGGER)\s+(?:IF\s+NOT\s+EXISTS\s+)?"?([A-Za-z_][A-Za-z0-9_]*)"?/i.exec(sql);
  return match ? match[1] : null;
}

// Apply each statement unless its object already exists. `existing`
// is a Set of sqlite_master names, updated as statements land, so a
// repeated statement in the list is also skipped. `run` executes one
// statement on the backend.
async function applyDdlIfAbsent(existing, statements, run) {
  for (const sql of statements) {
    const name = ddlObjectName(sql);
    if (name && existing.has(name)) continue;
    await run(sql);
    if (name) existing.add(name);
  }
}

async function loadDalStatements() {
  const synthetic = JSON.parse(
    await readFile(new URL("./fixtures/checkout-synthetic-schema.json", import.meta.url), "utf8"),
  );
  const migration0010 = await readFile(
    new URL("../migrations/0010_subscription_runtime_distribution.sql", import.meta.url), "utf8",
  );
  const d1 = [
    ...synthetic,
    ...splitMigrationStatements(migration0010),
    ...RC0000_DDL,
    ...PAYMENT_AND_REFERRAL_DDL,
  ];
  return { d1, server: d1.map(toServerSql) };
}

export async function createDalD1(t) {
  const { mf, db } = await createWorker();
  if (t) t.after(() => mf.dispose());
  const { d1 } = await loadDalStatements();
  const existing = new Set(
    (await db.prepare(
      "SELECT name FROM sqlite_master WHERE type IN ('table','index','trigger')",
    ).all()).results.map((row) => row.name),
  );
  await applyDdlIfAbsent(existing, d1, (sql) => db.prepare(sql).run());
  return { mf, db };
}

export async function createDalSqlite() {
  const { server } = await loadDalStatements();
  const db = new Database(":memory:");
  const existing = new Set(
    db.prepare(
      "SELECT name FROM sqlite_master WHERE type IN ('table','index','trigger')",
    ).all().map((row) => row.name),
  );
  for (const name of SQLITE_MIGRATION_FILES) {
    const sql = await readFile(new URL(`../migrations/${name}`, import.meta.url), "utf8");
    await applyDdlIfAbsent(
      existing,
      splitMigrationStatements(sql).map(toServerSql),
      (statement) => db.exec(statement),
    );
  }
  await applyDdlIfAbsent(existing, server, (sql) => db.exec(sql));
  const insert = db.prepare(
    `INSERT INTO platform_accounts (id, owner_ref, status, created_at, updated_at, metadata_json)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  FIXTURE_ACCOUNTS.forEach((row, index) => {
    insert.run(
      row.id,
      `owner-synth-${index + 1}`,
      row.status,
      row.createdAt,
      row.createdAt,
      '{"registrationSource":"self_service_portal"}',
    );
  });
  return db;
}
