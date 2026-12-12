// #1098 P1 regression: every SQLite repository write must run the
// single-writer fence (assertWritable) as the first statement INSIDE
// the same transaction as the business mutation, per the contract in
// single-writer-authority.mjs. A fence checked outside the transaction
// can be bypassed by a freeze landing between the check and the write.
//
// Parameterized over every write method of the commerce, metering,
// referral and subscription SQLite repositories. The fence is observed
// directly: the authority singleton read (the fence's phase check) is
// recorded together with db.inTransaction at prepare time. Under
// FROZEN the write must throw WriterAuthorityError and leave zero
// partial writes.
//
// All fixtures are synthetic in-memory SQLite databases.

import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";

import {
  ensureWriterAuthority,
  isWriterAuthorityError,
  transitionWriterAuthority,
} from "../services/platform/single-writer-authority.mjs";
import { CommerceRepository } from "../services/platform/repositories/commerce-repository.mjs";
import { MeteringRepository } from "../services/platform/repositories/metering-repository.mjs";
import { ReferralRepository } from "../services/platform/repositories/referral-repository.mjs";
import { SubscriptionRepository } from "../services/platform/repositories/subscription-repository.mjs";

const NOW = "2026-12-12T00:00:00.000Z";

// Wrap the handle so every prepare of the fence's authority-singleton
// read records whether a transaction was open at that moment.
function instrument(db, fenceReads) {
  return {
    prepare(sql) {
      if (/from main\.platform_writer_authority\b/.test(sql)) {
        fenceReads.push({ inTransaction: db.inTransaction });
      }
      return db.prepare(sql);
    },
    transaction(fn) {
      return db.transaction(fn);
    },
    get inTransaction() {
      return db.inTransaction;
    },
  };
}

function snapshot(db, tables) {
  return JSON.stringify(
    tables.map((table) => [
      table,
      db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
    ]),
  );
}

const CASES = [
  {
    name: "commerce.markOrderEntryReady",
    repo: (db) => new CommerceRepository(db),
    tables: ["platform_payment_receipts", "platform_payment_orders"],
    setup(db) {
      db.exec(`
        CREATE TABLE platform_payment_receipts(
          receipt_ref TEXT, payment_order_ref TEXT, attempt_ref TEXT,
          provider_request_ref TEXT, receipt_type TEXT, canonical_state TEXT,
          charge_certainty TEXT, provider_order_ref TEXT,
          provider_capture_ref TEXT, provider_event_ref TEXT,
          event_dedupe_key TEXT, merchant_scope_digest TEXT,
          payload_digest TEXT, next_action_type TEXT,
          next_action_expires_at TEXT, verification_result TEXT,
          amount_minor INTEGER, currency TEXT, currency_exponent INTEGER,
          expected_paid_coin_units INTEGER, accepted_at TEXT);
        CREATE TABLE platform_payment_orders(
          payment_order_ref TEXT, status TEXT, latest_receipt_ref TEXT,
          provider_order_ref TEXT, updated_at TEXT);
        INSERT INTO platform_payment_orders VALUES('po_1','created',NULL,NULL,'${NOW}');
      `);
    },
    invoke: (repo) => repo.markOrderEntryReady({
      paymentOrderRef: "po_1", amountMinor: 100, currency: "CNY",
      expectedPaidCoinUnits: 10, acceptedAt: NOW,
      guardSql: "1=1", guardArgs: [],
    }),
  },
  {
    name: "commerce.releaseCommandLease",
    repo: (db) => new CommerceRepository(db),
    tables: ["platform_coin_commerce_fulfillment_commands"],
    setup(db) {
      db.exec(`
        CREATE TABLE platform_coin_commerce_fulfillment_commands(
          command_ref TEXT, status TEXT, lease_generation INTEGER,
          lease_token TEXT, lease_until TEXT, safe_failure_code TEXT,
          updated_at TEXT);
        INSERT INTO platform_coin_commerce_fulfillment_commands
          VALUES('cmd_1','processing',3,'tok_1','${NOW}','x','${NOW}');
      `);
    },
    invoke: (repo) => repo.releaseCommandLease({
      commandRef: "cmd_1", leaseGeneration: 3, leaseTokenHash: "tok_1",
    }),
  },
  {
    name: "commerce.failCommand",
    repo: (db) => new CommerceRepository(db),
    tables: [
      "platform_coin_commerce_fulfillment_commands",
      "platform_coin_commerce_order_events",
    ],
    setup(db) {
      db.exec(`
        CREATE TABLE platform_coin_commerce_fulfillment_commands(
          command_ref TEXT, status TEXT, lease_generation INTEGER,
          lease_token TEXT, lease_until TEXT, safe_failure_code TEXT,
          updated_at TEXT);
        CREATE TABLE platform_coin_commerce_order_events(
          event_ref TEXT, order_ref TEXT, event_type TEXT, safe_code TEXT,
          actor_type TEXT, actor_ref TEXT, occurred_at TEXT);
        INSERT INTO platform_coin_commerce_fulfillment_commands
          VALUES('cmd_1','processing',3,'tok_1','${NOW}',NULL,'${NOW}');
      `);
    },
    invoke: (repo) => repo.failCommand({
      commandRef: "cmd_1", orderRef: "ord_1", leaseGeneration: 3,
      leaseTokenHash: "tok_1", safeCode: "boom",
    }),
  },
  {
    name: "metering.moveRollupEntitlement",
    repo: (db) => new MeteringRepository(db),
    tables: ["platform_usage_rollups"],
    setup(db) {
      db.exec(`
        CREATE TABLE platform_usage_rollups(
          account_id TEXT, entitlement_id TEXT, upload_bytes INTEGER,
          download_bytes INTEGER, total_bytes INTEGER,
          cycle_started_at TEXT, cycle_baseline_upload_bytes INTEGER,
          cycle_baseline_download_bytes INTEGER,
          cycle_baseline_total_bytes INTEGER, updated_at TEXT);
        INSERT INTO platform_usage_rollups
          VALUES('acc_1','ent_old',10,20,30,'${NOW}',0,0,0,'${NOW}');
      `);
    },
    invoke: (repo) => repo.moveRollupEntitlement({
      accountId: "acc_1", oldEntitlementId: "ent_old",
      newEntitlementId: "ent_new", cycleStartedAt: NOW, now: NOW,
    }),
  },
  {
    name: "referral.createProfileIfAbsent",
    repo: (db) => new ReferralRepository(db),
    tables: ["platform_referral_profiles"],
    setup(db) {
      db.exec(`
        CREATE TABLE platform_accounts(id TEXT, status TEXT);
        CREATE TABLE platform_referral_profiles(
          account_id TEXT, code TEXT, status TEXT, created_at TEXT);
        INSERT INTO platform_accounts VALUES('acc_1','active');
      `);
    },
    invoke: (repo) => repo.createProfileIfAbsent({
      accountId: "acc_1", code: "CODE1", now: NOW,
    }),
  },
  {
    name: "referral.recordTouch",
    repo: (db) => new ReferralRepository(db),
    tables: ["platform_referral_touches"],
    setup(db) {
      db.exec(`
        CREATE TABLE platform_accounts(id TEXT, status TEXT);
        CREATE TABLE platform_referral_profiles(
          account_id TEXT, code TEXT, status TEXT, created_at TEXT);
        CREATE TABLE platform_referral_touches(
          token_digest TEXT, referrer_id TEXT, observed_at TEXT,
          expires_at TEXT);
        INSERT INTO platform_accounts VALUES('acc_1','active');
        INSERT INTO platform_referral_profiles
          VALUES('acc_1','CODE1','active','${NOW}');
      `);
    },
    invoke: (repo) => repo.recordTouch({
      tokenDigest: "digest_1", code: "CODE1",
      observedAt: NOW, expiresAt: NOW,
    }),
  },
  {
    name: "referral.recordPolicyMissingAccrual",
    repo: (db) => new ReferralRepository(db),
    tables: ["platform_referral_origins", "platform_referral_accruals"],
    setup(db) {
      db.exec(`
        CREATE TABLE platform_referral_origins(
          account_id TEXT, lot_ref TEXT, payment_order_ref TEXT,
          referrer_id TEXT, paid_units INTEGER, credited_at TEXT,
          policy_json TEXT, created_at TEXT);
        CREATE TABLE platform_referral_accruals(
          account_id TEXT, reward_units INTEGER, reward_lot_ref TEXT,
          confirmation_at TEXT, risk_approved INTEGER,
          refunded_paid_units INTEGER, reversed_units INTEGER,
          status TEXT, updated_at TEXT);
      `);
    },
    invoke: (repo) => repo.recordPolicyMissingAccrual({
      accountId: "acc_1", paidLotRef: "lot_1", paymentOrderRef: "po_1",
      referrerId: "acc_2", paidUnits: 10, creditedAt: NOW, at: NOW,
      guardSql: "1=1", guardArgs: [],
    }),
  },
  {
    name: "subscription.createEntitlementIfAbsent",
    repo: (db) => new SubscriptionRepository(db),
    tables: ["platform_entitlements"],
    setup(db) {
      db.exec(`
        CREATE TABLE platform_entitlements(
          id TEXT, account_id TEXT, plan TEXT, status TEXT,
          valid_from TEXT, valid_until TEXT, max_artifacts INTEGER,
          max_devices INTEGER, traffic_limit_bytes INTEGER,
          created_at TEXT, updated_at TEXT);
      `);
    },
    invoke: (repo) => repo.createEntitlementIfAbsent({
      entitlementRef: "ent_1", accountId: "acc_1", plan: "pro",
      validFrom: NOW, validUntil: NOW, trafficLimitBytes: 100, at: NOW,
      guardSql: "1=1", guardArgs: [],
    }),
  },
  {
    name: "subscription.rebindAccessRequestEntitlement",
    repo: (db) => new SubscriptionRepository(db),
    tables: ["platform_portal_access_requests"],
    setup(db) {
      db.exec(`
        CREATE TABLE platform_portal_access_requests(
          id TEXT, entitlement_ref TEXT, valid_until TEXT,
          expires_at TEXT, updated_at TEXT);
        INSERT INTO platform_portal_access_requests
          VALUES('req_1','ent_old','${NOW}','${NOW}','${NOW}');
      `);
    },
    invoke: (repo) => repo.rebindAccessRequestEntitlement({
      requestId: "req_1", oldRef: "ent_old", newRef: "ent_new",
      validUntil: "2027-01-01T00:00:00.000Z", now: NOW,
      guardSql: "1=1", guardArgs: [],
    }),
  },
  {
    name: "subscription.rebindIssuanceEntitlement",
    repo: (db) => new SubscriptionRepository(db),
    tables: ["platform_issuance_requests"],
    setup(db) {
      db.exec(`
        CREATE TABLE platform_issuance_requests(
          account_id TEXT, entitlement_id TEXT, status TEXT,
          updated_at TEXT);
        INSERT INTO platform_issuance_requests
          VALUES('acc_1','ent_old','issued','${NOW}');
      `);
    },
    invoke: (repo) => repo.rebindIssuanceEntitlement({
      accountId: "acc_1", oldRef: "ent_old", newRef: "ent_new", now: NOW,
    }),
  },
  {
    name: "subscription.extendTenantAndAccessRequestExpiry",
    repo: (db) => new SubscriptionRepository(db),
    tables: ["subscription_tenants", "platform_portal_access_requests"],
    setup(db) {
      db.exec(`
        CREATE TABLE subscription_tenants(
          id TEXT, expires_at TEXT, updated_at TEXT);
        CREATE TABLE platform_portal_access_requests(
          portal_user_ref TEXT, status TEXT, tenant_id TEXT,
          valid_until TEXT, expires_at TEXT, updated_at TEXT);
        INSERT INTO subscription_tenants VALUES('ten_1','${NOW}','${NOW}');
        INSERT INTO platform_portal_access_requests
          VALUES('acc_1','delivered','ten_1','${NOW}','${NOW}','${NOW}');
      `);
    },
    invoke: (repo) => repo.extendTenantAndAccessRequestExpiry({
      accountId: "acc_1", validUntil: "2027-01-01T00:00:00.000Z", now: NOW,
    }),
  },
];

for (const testCase of CASES) {
  test(`${testCase.name}: fence runs inside the write transaction`, () => {
    const db = new Database(":memory:");
    try {
      ensureWriterAuthority(db);
      testCase.setup(db);
      const before = snapshot(db, testCase.tables);
      const fenceReads = [];
      testCase.invoke(testCase.repo(instrument(db, fenceReads)));
      assert.ok(fenceReads.length >= 1, "fence authority read observed");
      assert.ok(
        fenceReads.every((read) => read.inTransaction),
        `every fence read must be inside the write transaction, got ${JSON.stringify(fenceReads)}`,
      );
      assert.notEqual(
        snapshot(db, testCase.tables), before,
        "business write took effect under BWH_ACTIVE",
      );
    } finally {
      db.close();
    }
  });

  test(`${testCase.name}: FROZEN rejects with zero partial writes`, () => {
    const db = new Database(":memory:");
    try {
      ensureWriterAuthority(db);
      testCase.setup(db);
      transitionWriterAuthority(db, { to: "FROZEN" });
      const before = snapshot(db, testCase.tables);
      const fenceReads = [];
      assert.throws(
        () => testCase.invoke(testCase.repo(instrument(db, fenceReads))),
        (error) => isWriterAuthorityError(error),
      );
      assert.ok(
        fenceReads.length >= 1
          && fenceReads.every((read) => read.inTransaction),
        `fence must reject from inside the transaction, got ${JSON.stringify(fenceReads)}`,
      );
      assert.equal(
        snapshot(db, testCase.tables), before,
        "fence rejection rolls back the whole transaction: zero partial writes",
      );
    } finally {
      db.close();
    }
  });
}
