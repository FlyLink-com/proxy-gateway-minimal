// DAL contract tests for the five new repositories (commerce, wallet,
// subscription, referral, metering): every scenario runs identically
// against Miniflare D1 and better-sqlite3 :memory:, through the same
// method names, arguments and camelCase row shapes. D1 tests share one
// worker (unique synthetic refs per test); SQLite gets a fresh database
// per scenario. Synthetic fixture only; no real payment traffic.
//
// The shared contract registry lives in
// shared/domain/dal/repository-contracts.mjs; the fixture in
// ./dal-fixture.mjs.

import test from "node:test";
import assert from "node:assert/strict";
import { describe, before, after } from "node:test";
import { webcrypto, createHash, randomUUID } from "node:crypto";
import { createDalD1, createDalSqlite } from "./dal-fixture.mjs";
import { WalletRepository as D1WalletRepository } from "../src/repositories/wallet-repository.mjs";
import { WalletRepository as SqliteWalletRepository } from "../../../server/services/platform/repositories/wallet-repository.mjs";
import { CommerceRepository as D1CommerceRepository } from "../src/repositories/commerce-repository.mjs";
import { CommerceRepository as SqliteCommerceRepository } from "../../../server/services/platform/repositories/commerce-repository.mjs";
import { SubscriptionRepository as D1SubscriptionRepository } from "../src/repositories/subscription-repository.mjs";
import { SubscriptionRepository as SqliteSubscriptionRepository } from "../../../server/services/platform/repositories/subscription-repository.mjs";
import { ReferralRepository as D1ReferralRepository } from "../src/repositories/referral-repository.mjs";
import { ReferralRepository as SqliteReferralRepository } from "../../../server/services/platform/repositories/referral-repository.mjs";
import { MeteringRepository as D1MeteringRepository } from "../src/repositories/metering-repository.mjs";
import { MeteringRepository as SqliteMeteringRepository } from "../../../server/services/platform/repositories/metering-repository.mjs";
import {
  checkRepositoryShape, DAL_COLUMN_MAPPING,
} from "../../../shared/domain/dal/repository-contracts.mjs";

globalThis.crypto ??= webcrypto;

const NOW = "2026-12-11T00:00:00.000Z";
const FUTURE = "2027-06-01T00:00:00.000Z";
const HEX64 = "a".repeat(64);
const tag = () => randomUUID().slice(0, 8);
const sha256Hex = (value) => createHash("sha256").update(value, "utf8").digest("hex");

// Seed SQL names D1 columns; on the SQLite side the five renamed
// columns take their server names (DAL_COLUMN_MAPPING).
const SERVER_COLUMN = Object.values(DAL_COLUMN_MAPPING)
  .reduce((acc, columns) => ({ ...acc, ...columns }), {});
function col(ctx, d1Column) {
  return ctx.backend === "sqlite" ? (SERVER_COLUMN[d1Column] ?? d1Column) : d1Column;
}

function reposFor(backend, db) {
  if (backend === "d1") {
    return {
      wallet: new D1WalletRepository(db),
      commerce: new D1CommerceRepository(db),
      subscription: new D1SubscriptionRepository(db),
      referral: new D1ReferralRepository(db),
      metering: new D1MeteringRepository(db),
    };
  }
  return {
    wallet: new SqliteWalletRepository(db),
    commerce: new SqliteCommerceRepository(db),
    subscription: new SqliteSubscriptionRepository(db),
    referral: new SqliteReferralRepository(db),
    metering: new SqliteMeteringRepository(db),
  };
}

async function runSql(ctx, sql, args = []) {
  if (ctx.backend === "d1") await ctx.db.prepare(sql).bind(...args).run();
  else ctx.db.prepare(sql).run(...args);
}

async function getRow(ctx, sql, args = []) {
  if (ctx.backend === "d1") return await ctx.db.prepare(sql).bind(...args).first();
  return ctx.db.prepare(sql).get(...args);
}

async function countRows(ctx, sql, args = []) {
  const row = await getRow(ctx, sql, args);
  return row ? Number(row.n ?? 0) : 0;
}

// Executes builder descriptors { sql, args }[] in one atomic unit on
// either backend: a single D1 batch, or one better-sqlite3 transaction.
async function execDescriptors(ctx, descriptors) {
  if (ctx.backend === "d1") {
    await ctx.db.batch(descriptors.map(({ sql, args }) => ctx.db.prepare(sql).bind(...args)));
  } else {
    ctx.db.transaction(() => {
      for (const { sql, args } of descriptors) ctx.db.prepare(sql).run(...args);
    })();
  }
}

async function seedAccount(ctx, accountId, status = "active") {
  await runSql(
    ctx,
    `INSERT INTO platform_accounts (id, owner_ref, status, created_at, updated_at, metadata_json)
     VALUES (?, ?, ?, ?, ?, '{}')`,
    [accountId, `owner-${accountId}`, status, NOW, NOW],
  );
}

async function seedWallet(ctx, walletRef, accountId) {
  await runSql(
    ctx,
    `INSERT INTO platform_coin_wallets (wallet_ref, account_id, status, version, created_at, updated_at)
     VALUES (?, ?, 'active', 0, ?, ?)`,
    [walletRef, accountId, NOW, NOW],
  );
}

async function seedLot(ctx, { lotRef, walletRef, originRef, sourceRef }) {
  // The lot and its credit origin reference each other through
  // DEFERRABLE INITIALLY DEFERRED foreign keys, and the origin needs
  // a 'started' operation receipt; all three rows must land in one
  // atomic unit (same shape as the credit builder's batch).
  await execDescriptors(ctx, [
    {
      sql: `INSERT INTO platform_coin_operation_receipts
              (operation_ref, wallet_ref, actor_scope, operation_type,
               ${col(ctx, "idempotency_key_digest")}, request_digest, status, created_at)
            VALUES (?, ?, 'fixture', 'credit_coin', ?, ?, 'started', ?)`,
      args: [`op-${lotRef}`, walletRef, `idem-${lotRef}`, `req-${lotRef}`, NOW],
    },
    {
      sql: `INSERT INTO platform_coin_credit_origins
              (credit_origin_ref, wallet_ref, coin_type, source_type, source_ref,
               source_digest, operation_ref, lot_ref, created_at)
            VALUES (?, ?, 'paid_coins', 'fixture', ?, ?, ?, ?, ?)`,
      args: [originRef, walletRef, sourceRef, `digest-${lotRef}`, `op-${lotRef}`, lotRef, NOW],
    },
    {
      sql: `INSERT INTO platform_coin_lots
              (lot_ref, wallet_ref, coin_type, credit_origin_ref, issued_units, pending_units, available_units,
               held_units, consumed_units, reversed_units, expired_units, source_type, source_ref,
               policy_ref, policy_version, expires_at, created_at, updated_at)
            VALUES (?, ?, 'paid_coins', ?, 100, 0, 100, 0, 0, 0, 0, 'fixture', ?, NULL, NULL, NULL, ?, ?)`,
      args: [lotRef, walletRef, originRef, sourceRef, NOW, NOW],
    },
  ]);
}

async function seedPaymentOrder(ctx, { payRef, accountId, lotRef = null, status = "created" }) {
  const credited = status === "credited";
  // One idempotency digest per order: the table uniques
  // (account_id, create_idempotency_key_digest).
  const idempotencyDigest = sha256Hex(payRef);
  await runSql(
    ctx,
    `INSERT INTO platform_payment_orders
       (payment_order_ref, account_id, offer_ref, ${col(ctx, "create_idempotency_key_digest")}, create_request_digest,
        quote_version, expected_paid_coin_units, amount_minor, currency, currency_exponent,
        quote_digest, adapter_key, payment_method, merchant_binding_ref, status,
        latest_receipt_ref, wallet_operation_ref, wallet_lot_ref, provider_order_ref,
        expires_at, created_at, updated_at)
     VALUES (?, ?, 'offer-1', ?, ?, 1, 100, 1000, 'CNY', 2, ?, 'synth', 'card', 'mb-1', ?,
       ?, ?, ?, ?, ?, ?, ?)`,
    [
      payRef, accountId, idempotencyDigest, HEX64, HEX64, status,
      credited ? `receipt-${payRef}` : null,
      credited ? `walletop-${payRef}` : null,
      lotRef, credited ? `provider-${payRef}` : null,
      FUTURE, NOW, NOW,
    ],
  );
}

async function seedCommerceOrder(ctx, { orderRef, accountId }) {
  // D1 enforces foreign keys: the order needs its wallet, offer
  // version, quote and hold rows first (same shapes as the recharge
  // fixture's seed).
  const walletRef = `wallet-${orderRef}`;
  const offerVersionRef = `offerv-${orderRef}`;
  const quoteRef = `quote-${orderRef}`;
  const holdRef = `hold-${orderRef}`;
  await seedWallet(ctx, walletRef, accountId);
  await runSql(
    ctx,
    `INSERT INTO platform_coin_commerce_offer_versions
       (offer_version_ref,offer_ref,version,status,category,title_zh,title_en,summary_zh,summary_en,
        important_notices_zh_json,important_notices_en_json,base_coin_units,reference_currency,
        reference_amount_minor,accepted_coin_types_json,delivery_kind,traffic_gb,never_expires,created_at,published_at)
     VALUES (?, ?, 1, 'published', 'data_pack', 'pack', 'pack', 'pack', 'pack',
       '["notice"]', '["notice"]', 10, 'CNY', 10, '["paid_coins"]', 'data_pack', 1, 1, ?, ?)`,
    [offerVersionRef, `offer-${orderRef}`, NOW, NOW],
  );
  await runSql(
    ctx,
    `INSERT INTO platform_coin_commerce_quotes
       (quote_ref,account_id,offer_version_ref,wallet_version,amount_units,applied_discount_basis_points,
        purchase_availability,shortfall_units,allocation_json,before_balance_json,after_balance_json,
        status,created_at,expires_at)
     VALUES (?, ?, ?, 0, 10, 0, 'available', 0, '[]', '{}', '{}', 'active', ?, ?)`,
    [quoteRef, accountId, offerVersionRef, NOW, FUTURE],
  );
  await runSql(
    ctx,
    `INSERT INTO platform_coin_holds
       (hold_ref, wallet_ref, purpose, purpose_ref, amount_units, status, expires_at, created_at, updated_at)
     VALUES (?, ?, 'product_purchase', ?, 10, 'active', ?, ?, ?)`,
    [holdRef, walletRef, orderRef, FUTURE, NOW, NOW],
  );
  await runSql(
    ctx,
    `INSERT INTO platform_coin_commerce_orders
       (order_ref, account_id, quote_ref, offer_version_ref, hold_ref, amount_units,
        offer_snapshot_json, allocation_snapshot_json, payment_status, cancel_until, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 10, '{}', '[]', 'held', ?, ?, ?)`,
    [orderRef, accountId, quoteRef, offerVersionRef, holdRef, FUTURE, NOW, NOW],
  );
}

async function seedCommand(ctx, { cmdRef, orderRef, accountId }) {
  await runSql(
    ctx,
    `INSERT INTO platform_coin_commerce_fulfillment_commands
       (command_ref, order_ref, account_id, payload_json, status, attempt_count, lease_generation,
        ${col(ctx, "lease_token_hash")}, lease_until, safe_failure_code, created_at, updated_at)
     VALUES (?, ?, ?, '{}', 'processing', 1, 1, ?, ?, NULL, ?, ?)`,
    [cmdRef, orderRef, accountId, `tok-${cmdRef}`, FUTURE, NOW, NOW],
  );
}

async function seedEntitlement(ctx, { id, accountId, plan, validFrom, validUntil, traffic = 0 }) {
  await runSql(
    ctx,
    `INSERT INTO platform_entitlements
       (id, account_id, plan, status, valid_from, valid_until, max_artifacts, max_devices,
        traffic_limit_bytes, created_at, updated_at)
     VALUES (?, ?, ?, 'active', ?, ?, 1, 1, ?, ?, ?)`,
    [id, accountId, plan, validFrom, validUntil, traffic, NOW, NOW],
  );
}

describe("DAL contract: five new repositories, dual backend", () => {
  let d1;

  before(async () => {
    d1 = await createDalD1();
  });

  after(async () => {
    await d1.mf.dispose();
  });

  async function both(scenario) {
    await scenario({ backend: "d1", db: d1.db });
    const sqliteDb = await createDalSqlite();
    try {
      await scenario({ backend: "sqlite", db: sqliteDb });
    } finally {
      sqliteDb.close();
    }
  }

  // ---- wallet ----

  test("wallet: shape matches the contract on both backends", async () => {
    await both(async (ctx) => {
      const repos = reposFor(ctx.backend, ctx.db);
      assert.equal(checkRepositoryShape(repos.wallet, "wallet", ctx.backend), true);
    });
  });

  test("wallet: findWalletByAccount hit and miss", async () => {
    await both(async (ctx) => {
      const t = tag();
      const accountId = `acct-${t}`;
      const walletRef = `wallet-${t}`;
      await seedAccount(ctx, accountId);
      await seedWallet(ctx, walletRef, accountId);
      const repos = reposFor(ctx.backend, ctx.db);
      const found = await repos.wallet.findWalletByAccount(accountId);
      assert.deepEqual(found, {
        walletRef, accountId, status: "active", version: 0, createdAt: NOW, updatedAt: NOW,
      });
      assert.equal(await repos.wallet.findWalletByAccount(`acct-missing-${t}`), null);
    });
  });

  test("wallet: available credit bumps the version, mints the lot, succeeds the receipt", async () => {
    await both(async (ctx) => {
      const t = tag();
      const accountId = `acct-${t}`;
      const walletRef = `wallet-${t}`;
      await seedAccount(ctx, accountId);
      await seedWallet(ctx, walletRef, accountId);
      const repos = reposFor(ctx.backend, ctx.db);
      const walletRow = await getRow(ctx,
        "SELECT * FROM platform_coin_wallets WHERE wallet_ref = ?", [walletRef]);
      const built = repos.wallet.buildCreditStatements({
        wallet: walletRow,
        coinType: "paid_coins",
        amountUnits: 100,
        availability: "available",
        sourceType: "fixture",
        sourceRef: `src-${t}`,
        sourceDigest: `digest-${t}`,
        policyRef: null,
        policyVersion: null,
        actorScope: "fixture",
        operationType: "credit_coin",
        idempotencyDigest: `idem-${t}`,
        requestDigest: `req-${t}`,
        actorType: "portal_user",
        actorRef: accountId,
        guardSql: "1",
        guardArgs: [],
        at: NOW,
      });
      assert.equal(built.statements.length, 6);
      await execDescriptors(ctx, built.statements);
      assert.equal((await repos.wallet.findWalletByAccount(accountId)).version, 1);
      const lot = await repos.wallet.findLotByRef(built.lotRef);
      assert.equal(lot.issuedUnits, 100);
      assert.equal(lot.availableUnits, 100);
      assert.equal(lot.pendingUnits, 0);
      assert.equal(lot.coinType, "paid_coins");
      assert.equal(lot.creditOriginRef, built.statements[1].args[0]);
      const receipt = await repos.wallet.findOperationReceiptByRef(built.operationRef);
      assert.equal(receipt.status, "succeeded");
      assert.equal(receipt.previousWalletVersion, 0);
      assert.equal(receipt.resultingWalletVersion, 1);
      assert.equal(receipt.resultingWalletStatus, "active");
      assert.equal(receipt.resultRef, built.lotRef);
      assert.equal(receipt.safeResultCode, "credited");
      assert.equal(receipt.idempotencyKeyDigest, `idem-${t}`);
      assert.equal(await countRows(ctx,
        "SELECT COUNT(*) AS n FROM platform_coin_ledger_entries WHERE operation_ref = ?",
        [built.operationRef]), 1);
      assert.equal(await repos.wallet.findLotByRef(`lot-missing-${t}`), null);
      assert.equal(await repos.wallet.findOperationReceiptByRef(`op-missing-${t}`), null);
    });
  });

  test("wallet: pending credit parks the units as pending", async () => {
    await both(async (ctx) => {
      const t = tag();
      const accountId = `acct-${t}`;
      const walletRef = `wallet-${t}`;
      await seedAccount(ctx, accountId);
      await seedWallet(ctx, walletRef, accountId);
      const repos = reposFor(ctx.backend, ctx.db);
      const walletRow = await getRow(ctx,
        "SELECT * FROM platform_coin_wallets WHERE wallet_ref = ?", [walletRef]);
      const built = repos.wallet.buildCreditStatements({
        wallet: walletRow,
        coinType: "bonus_coins",
        amountUnits: 50,
        availability: "pending",
        sourceType: "fixture",
        sourceRef: `src-${t}`,
        sourceDigest: `digest-${t}`,
        actorScope: "fixture",
        operationType: "credit_coin",
        idempotencyDigest: `idem-${t}`,
        requestDigest: `req-${t}`,
        actorType: "portal_user",
        actorRef: accountId,
        guardSql: "1",
        guardArgs: [],
        at: NOW,
      });
      await execDescriptors(ctx, built.statements);
      const lot = await repos.wallet.findLotByRef(built.lotRef);
      assert.equal(lot.pendingUnits, 50);
      assert.equal(lot.availableUnits, 0);
      assert.equal((await repos.wallet.findWalletByAccount(accountId)).version, 1);
    });
  });

  test("wallet: a failed guard writes nothing (atomic batch)", async () => {
    await both(async (ctx) => {
      const t = tag();
      const accountId = `acct-${t}`;
      const walletRef = `wallet-${t}`;
      await seedAccount(ctx, accountId);
      await seedWallet(ctx, walletRef, accountId);
      const repos = reposFor(ctx.backend, ctx.db);
      const walletRow = await getRow(ctx,
        "SELECT * FROM platform_coin_wallets WHERE wallet_ref = ?", [walletRef]);
      const built = repos.wallet.buildCreditStatements({
        wallet: walletRow,
        coinType: "paid_coins",
        amountUnits: 100,
        availability: "available",
        sourceType: "fixture",
        sourceRef: `src-${t}`,
        sourceDigest: `digest-${t}`,
        actorScope: "fixture",
        operationType: "credit_coin",
        idempotencyDigest: `idem-${t}`,
        requestDigest: `req-${t}`,
        actorType: "portal_user",
        actorRef: accountId,
        guardSql: "0",
        guardArgs: [],
        at: NOW,
      });
      await assert.rejects(execDescriptors(ctx, built.statements));
      assert.equal((await repos.wallet.findWalletByAccount(accountId)).version, 0);
      assert.equal(await repos.wallet.findLotByRef(built.lotRef), null);
      assert.equal(await repos.wallet.findOperationReceiptByRef(built.operationRef), null);
    });
  });

  test("wallet: buildCreditStatements validates its inputs", async () => {
    await both(async (ctx) => {
      const repos = reposFor(ctx.backend, ctx.db);
      const base = {
        wallet: { wallet_ref: "wallet-x", version: 0 },
        coinType: "paid_coins",
        amountUnits: 100,
        availability: "available",
        sourceType: "fixture",
        sourceRef: "src",
        sourceDigest: "digest",
        actorScope: "fixture",
        operationType: "credit_coin",
        idempotencyDigest: "idem",
        requestDigest: "req",
        actorType: "portal_user",
        actorRef: "acct-x",
        guardSql: "1",
        guardArgs: [],
        at: NOW,
      };
      assert.throws(() => repos.wallet.buildCreditStatements({ ...base, amountUnits: 0 }), TypeError);
      assert.throws(() => repos.wallet.buildCreditStatements({ ...base, availability: "held" }), TypeError);
      assert.throws(() => repos.wallet.buildCreditStatements({ ...base, guardArgs: "1" }), TypeError);
    });
  });

  // ---- commerce ----

  test("commerce: shape matches the contract on both backends", async () => {
    await both(async (ctx) => {
      const repos = reposFor(ctx.backend, ctx.db);
      assert.equal(checkRepositoryShape(repos.commerce, "commerce", ctx.backend), true);
    });
  });

  test("commerce: findOrderByRef hit and miss", async () => {
    await both(async (ctx) => {
      const t = tag();
      const accountId = `acct-${t}`;
      const orderRef = `order-${t}`;
      await seedAccount(ctx, accountId);
      await seedCommerceOrder(ctx, { orderRef, accountId });
      const repos = reposFor(ctx.backend, ctx.db);
      const found = await repos.commerce.findOrderByRef(orderRef);
      assert.equal(found.orderRef, orderRef);
      assert.equal(found.accountId, accountId);
      assert.equal(found.amountUnits, 10);
      assert.equal(found.paymentStatus, "held");
      assert.equal(found.offerSnapshotJson, "{}");
      assert.equal(found.allocationSnapshotJson, "[]");
      assert.equal(await repos.commerce.findOrderByRef(`order-missing-${t}`), null);
    });
  });

  test("commerce: markOrderEntryReady flips a created order once", async () => {
    await both(async (ctx) => {
      const t = tag();
      const accountId = `acct-${t}`;
      const payRef = `payorder-${t}`;
      await seedAccount(ctx, accountId);
      await seedPaymentOrder(ctx, { payRef, accountId });
      const repos = reposFor(ctx.backend, ctx.db);
      const { receiptRef } = await repos.commerce.markOrderEntryReady({
        paymentOrderRef: payRef,
        amountMinor: 1000,
        currency: "CNY",
        expectedPaidCoinUnits: 100,
        acceptedAt: NOW,
        guardSql: "1",
        guardArgs: [],
      });
      assert.match(receiptRef, /^payreceipt_/);
      const order = await repos.commerce.findPaymentOrderByRef(payRef);
      assert.equal(order.status, "entry_ready");
      assert.equal(order.latestReceiptRef, receiptRef);
      assert.equal(order.providerOrderRef, payRef);
      assert.equal(order.createIdempotencyKeyDigest, sha256Hex(payRef));
      const receipt = await getRow(ctx,
        "SELECT * FROM platform_payment_receipts WHERE receipt_ref = ?", [receiptRef]);
      assert.equal(receipt.canonical_state, "entry_ready");
      assert.equal(receipt.charge_certainty, "possibly_charged");
      assert.equal(receipt.verification_result, "not_applicable");
      assert.equal(receipt.amount_minor, 1000);
      // A second call is a no-op: the order is no longer 'created'.
      await repos.commerce.markOrderEntryReady({
        paymentOrderRef: payRef,
        amountMinor: 1000,
        currency: "CNY",
        expectedPaidCoinUnits: 100,
        acceptedAt: NOW,
        guardSql: "1",
        guardArgs: [],
      });
      assert.equal(await countRows(ctx,
        "SELECT COUNT(*) AS n FROM platform_payment_receipts WHERE payment_order_ref = ?",
        [payRef]), 1);
      assert.equal(await repos.commerce.findPaymentOrderByRef(`payorder-missing-${t}`), null);
    });
  });

  test("commerce: markOrderEntryReady with a failed guard writes nothing", async () => {
    await both(async (ctx) => {
      const t = tag();
      const accountId = `acct-${t}`;
      const payRef = `payorder-${t}`;
      await seedAccount(ctx, accountId);
      await seedPaymentOrder(ctx, { payRef, accountId });
      const repos = reposFor(ctx.backend, ctx.db);
      await repos.commerce.markOrderEntryReady({
        paymentOrderRef: payRef,
        amountMinor: 1000,
        currency: "CNY",
        expectedPaidCoinUnits: 100,
        acceptedAt: NOW,
        guardSql: "0",
        guardArgs: [],
      });
      // The guard gates the receipt INSERT only — the order UPDATE is
      // unguarded by design in obtainEntryAndMarkReady, and the caller
      // re-reads the receipt to fail closed. So the contract here is
      // that no receipt is written; the order status is not asserted.
      assert.equal(await countRows(ctx,
        "SELECT COUNT(*) AS n FROM platform_payment_receipts WHERE payment_order_ref = ?",
        [payRef]), 0);
    });
  });

  test("commerce: releaseCommandLease only releases the matching lease", async () => {
    await both(async (ctx) => {
      const t = tag();
      const accountId = `acct-${t}`;
      const orderRef = `order-${t}`;
      const cmdRef = `cmd-${t}`;
      await seedAccount(ctx, accountId);
      await seedCommerceOrder(ctx, { orderRef, accountId });
      await seedCommand(ctx, { cmdRef, orderRef, accountId });
      const repos = reposFor(ctx.backend, ctx.db);
      const found = await repos.commerce.findFulfillmentCommandByRef(cmdRef);
      assert.equal(found.status, "processing");
      assert.equal(found.leaseTokenHash, `tok-${cmdRef}`);
      assert.equal(found.leaseGeneration, 1);
      // Wrong token: no release.
      await repos.commerce.releaseCommandLease({
        commandRef: cmdRef, leaseGeneration: 1, leaseTokenHash: "tok-wrong",
      });
      assert.equal((await repos.commerce.findFulfillmentCommandByRef(cmdRef)).status, "processing");
      // Matching lease: released.
      await repos.commerce.releaseCommandLease({
        commandRef: cmdRef, leaseGeneration: 1, leaseTokenHash: `tok-${cmdRef}`,
      });
      const released = await repos.commerce.findFulfillmentCommandByRef(cmdRef);
      assert.equal(released.status, "pending");
      assert.equal(released.leaseTokenHash, null);
      assert.equal(released.leaseUntil, null);
      assert.equal(await repos.commerce.findFulfillmentCommandByRef(`cmd-missing-${t}`), null);
    });
  });

  test("commerce: failCommand fails once and records exactly one deterministic event", async () => {
    await both(async (ctx) => {
      const t = tag();
      const accountId = `acct-${t}`;
      const orderRef = `order-${t}`;
      const cmdRef = `cmd-${t}`;
      await seedAccount(ctx, accountId);
      await seedCommerceOrder(ctx, { orderRef, accountId });
      await seedCommand(ctx, { cmdRef, orderRef, accountId });
      const repos = reposFor(ctx.backend, ctx.db);
      await repos.commerce.failCommand({
        commandRef: cmdRef, orderRef, leaseGeneration: 1,
        leaseTokenHash: `tok-${cmdRef}`, safeCode: "notifier_failed",
      });
      const failed = await repos.commerce.findFulfillmentCommandByRef(cmdRef);
      assert.equal(failed.status, "failed");
      assert.equal(failed.safeFailureCode, "notifier_failed");
      assert.equal(failed.leaseTokenHash, null);
      const expectedEventRef = "event_" + sha256Hex(cmdRef + "\0failed\0" + 1).slice(0, 32);
      const event = await getRow(ctx,
        "SELECT * FROM platform_coin_commerce_order_events WHERE event_ref = ?", [expectedEventRef]);
      assert.equal(event.event_type, "fulfillment_failed");
      assert.equal(event.safe_code, "notifier_failed");
      assert.equal(event.order_ref, orderRef);
      // A second fail is a no-op: the command is no longer 'processing'.
      await repos.commerce.failCommand({
        commandRef: cmdRef, orderRef, leaseGeneration: 1,
        leaseTokenHash: `tok-${cmdRef}`, safeCode: "notifier_failed",
      });
      assert.equal(await countRows(ctx,
        "SELECT COUNT(*) AS n FROM platform_coin_commerce_order_events WHERE event_ref = ?",
        [expectedEventRef]), 1);
    });
  });

  // ---- subscription ----

  test("subscription: shape matches the contract on both backends", async () => {
    await both(async (ctx) => {
      const repos = reposFor(ctx.backend, ctx.db);
      assert.equal(checkRepositoryShape(repos.subscription, "subscription", ctx.backend), true);
    });
  });

  test("subscription: createEntitlementIfAbsent creates once, then reports existing", async () => {
    await both(async (ctx) => {
      const t = tag();
      const accountId = `acct-${t}`;
      const entitlementRef = `ent-${t}`;
      await seedAccount(ctx, accountId);
      const repos = reposFor(ctx.backend, ctx.db);
      const args = {
        entitlementRef, accountId, plan: "monthly",
        validFrom: "2026-01-01T00:00:00.000Z", validUntil: "2026-02-01T00:00:00.000Z",
        trafficLimitBytes: 1073741824, at: NOW, guardSql: "1", guardArgs: [],
      };
      assert.deepEqual(await repos.subscription.createEntitlementIfAbsent(args), { created: true });
      assert.deepEqual(await repos.subscription.createEntitlementIfAbsent(args), { created: false });
      const found = await repos.subscription.findEntitlementById(entitlementRef);
      assert.equal(found.plan, "monthly");
      assert.equal(found.status, "active");
      assert.equal(found.maxArtifacts, 1);
      assert.equal(found.maxDevices, 1);
      assert.equal(found.trafficLimitBytes, 1073741824);
      assert.equal(await repos.subscription.findEntitlementById(`ent-missing-${t}`), null);
      // Failed guard: nothing created.
      assert.deepEqual(await repos.subscription.createEntitlementIfAbsent({
        ...args, entitlementRef: `ent-guard-${t}`, guardSql: "0",
      }), { created: false });
      assert.equal(await repos.subscription.findEntitlementById(`ent-guard-${t}`), null);
    });
  });

  test("subscription: findLatestActiveEntitlementEnd skips expired, pack and excluded rows", async () => {
    await both(async (ctx) => {
      const t = tag();
      const accountId = `acct-${t}`;
      await seedAccount(ctx, accountId);
      const repos = reposFor(ctx.backend, ctx.db);
      const now = "2026-02-01T00:00:00.000Z";
      await seedEntitlement(ctx, {
        id: `ent-a-${t}`, accountId, plan: "monthly",
        validFrom: "2026-01-01T00:00:00.000Z", validUntil: "2026-03-01T00:00:00.000Z",
      });
      await seedEntitlement(ctx, {
        id: `ent-b-${t}`, accountId, plan: "monthly",
        validFrom: "2026-01-01T00:00:00.000Z", validUntil: "2026-05-01T00:00:00.000Z",
      });
      await seedEntitlement(ctx, {
        id: `ent-c-${t}`, accountId, plan: "offerv_pack_x",
        validFrom: "2026-01-01T00:00:00.000Z", validUntil: "2026-09-01T00:00:00.000Z",
      });
      await seedEntitlement(ctx, {
        id: `ent-d-${t}`, accountId, plan: "monthly",
        validFrom: "2025-12-01T00:00:00.000Z", validUntil: "2026-01-15T00:00:00.000Z",
      });
      assert.equal(
        await repos.subscription.findLatestActiveEntitlementEnd({
          accountId, excludeId: `ent-b-${t}`, now,
        }),
        "2026-03-01T00:00:00.000Z",
      );
      assert.equal(
        await repos.subscription.findLatestActiveEntitlementEnd({
          accountId: `acct-none-${t}`, excludeId: `ent-b-${t}`, now,
        }),
        null,
      );
    });
  });

  test("subscription: promotion finds the binding and rebinds request plus issuance", async () => {
    await both(async (ctx) => {
      const t = tag();
      const accountId = `acct-${t}`;
      const oldRef = `ent-old-${t}`;
      const newRef = `ent-new-${t}`;
      await seedAccount(ctx, accountId);
      // Wall-clock promotion: the query compares against the database
      // clock, so the new entitlement must be live today, not at the
      // synthetic NOW.
      await seedEntitlement(ctx, {
        id: oldRef, accountId, plan: "yearly",
        validFrom: "2025-01-01T00:00:00.000Z", validUntil: "2026-01-01T00:00:00.000Z",
      });
      await seedEntitlement(ctx, {
        id: newRef, accountId, plan: "monthly",
        validFrom: "2026-01-01T00:00:00.000Z", validUntil: FUTURE,
      });
      const reqId = `req-${t}`;
      await runSql(
        ctx,
        `INSERT INTO platform_portal_access_requests
           (id, portal_user_ref, plan, client_target, duration_days, quantity, status, next_action,
            prior_trial_state, submitted_at, updated_at, entitlement_ref, valid_until, expires_at, tenant_id)
         VALUES (?, ?, 'monthly', 'clash', 30, 1, 'delivered', 'none', 'none', ?, ?, ?, ?, ?, NULL)`,
        [reqId, accountId, NOW, NOW, oldRef, "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z"],
      );
      await runSql(
        ctx,
        `INSERT INTO platform_issuance_requests
           (id, account_id, entitlement_id, approval_ref, status, quantity, node_id, purpose,
            requested_by_ref, created_at, updated_at)
         VALUES (?, ?, ?, 'appr-1', 'issued', 1, 'node-1', 'subscription', 'admin', ?, ?)`,
        [`iss-${t}`, accountId, oldRef, NOW, NOW],
      );
      const repos = reposFor(ctx.backend, ctx.db);
      const bindings = await repos.subscription.findPromotableBindings({ limit: 10 });
      const binding = bindings.find((row) => row.requestId === reqId);
      assert.ok(binding, "expected the seeded request to be promotable");
      assert.equal(binding.accountId, accountId);
      assert.equal(binding.oldRef, oldRef);
      assert.equal(binding.newRef, newRef);
      assert.equal(binding.newUntil, FUTURE);
      assert.equal(await repos.subscription.rebindAccessRequestEntitlement({
        requestId: reqId, oldRef, newRef, validUntil: FUTURE, now: NOW, guardSql: "1", guardArgs: [],
      }), 1);
      const request = await getRow(ctx,
        "SELECT entitlement_ref, valid_until FROM platform_portal_access_requests WHERE id = ?", [reqId]);
      assert.equal(request.entitlement_ref, newRef);
      assert.equal(request.valid_until, FUTURE);
      assert.equal(await repos.subscription.rebindIssuanceEntitlement({
        accountId, oldRef, newRef, now: NOW,
      }), 1);
      const issuance = await getRow(ctx,
        "SELECT entitlement_id FROM platform_issuance_requests WHERE id = ?", [`iss-${t}`]);
      assert.equal(issuance.entitlement_id, newRef);
      await assert.rejects(
        async () => repos.subscription.findPromotableBindings({ limit: 0 }), TypeError);
    });
  });

  test("subscription: extendTenantAndAccessRequestExpiry extends both rows", async () => {
    await both(async (ctx) => {
      const t = tag();
      const accountId = `acct-${t}`;
      const tenantId = `tenant-${t}`;
      await seedAccount(ctx, accountId);
      await runSql(
        ctx,
        `INSERT INTO subscription_tenants
           (id, display_name, status, expires_at, node_id, credential_mode, token_hash, token_prefix, created_at, updated_at)
         VALUES (?, 'tenant', 'active', ?, 'node-1', 'shared-node', ?, ?, ?, ?)`,
        [tenantId, "2026-01-01T00:00:00.000Z", `hash-${t}`, `pre-${t}`, NOW, NOW],
      );
      await runSql(
        ctx,
        `INSERT INTO platform_portal_access_requests
           (id, portal_user_ref, plan, client_target, duration_days, quantity, status, next_action,
            prior_trial_state, submitted_at, updated_at, entitlement_ref, valid_until, expires_at, tenant_id)
         VALUES (?, ?, 'monthly', 'clash', 30, 1, 'delivered', 'none', 'none', ?, ?, NULL, ?, ?, ?)`,
        [`req-${t}`, accountId, NOW, NOW, "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z", tenantId],
      );
      const repos = reposFor(ctx.backend, ctx.db);
      await repos.subscription.extendTenantAndAccessRequestExpiry({
        accountId, validUntil: FUTURE, now: NOW,
      });
      const tenant = await getRow(ctx,
        "SELECT expires_at FROM subscription_tenants WHERE id = ?", [tenantId]);
      assert.equal(tenant.expires_at, FUTURE);
      const request = await getRow(ctx,
        "SELECT valid_until, expires_at FROM platform_portal_access_requests WHERE id = ?", [`req-${t}`]);
      assert.equal(request.valid_until, FUTURE);
      assert.equal(request.expires_at, FUTURE);
    });
  });

  // ---- referral ----

  test("referral: shape matches the contract on both backends", async () => {
    await both(async (ctx) => {
      const repos = reposFor(ctx.backend, ctx.db);
      assert.equal(checkRepositoryShape(repos.referral, "referral", ctx.backend), true);
    });
  });

  test("referral: profile is created once, only for an active account", async () => {
    await both(async (ctx) => {
      const t = tag();
      const accountId = `acct-${t}`;
      const code = `C${t}${t}`.slice(0, 32);
      await seedAccount(ctx, accountId);
      await seedAccount(ctx, `acct-off-${t}`, "disabled");
      const repos = reposFor(ctx.backend, ctx.db);
      assert.equal(await repos.referral.createProfileIfAbsent({ accountId, code, now: NOW }), 1);
      assert.equal(await repos.referral.createProfileIfAbsent({ accountId, code, now: NOW }), 0);
      assert.deepEqual(await repos.referral.findProfileByAccount(accountId), { code, status: "active" });
      assert.equal(await repos.referral.findProfileByAccount(`acct-missing-${t}`), null);
      assert.equal(await repos.referral.createProfileIfAbsent({
        accountId: `acct-off-${t}`, code: `D${t}${t}`.slice(0, 32), now: NOW,
      }), 0);
    });
  });

  test("referral: touch records only against a known active code", async () => {
    await both(async (ctx) => {
      const t = tag();
      const accountId = `acct-${t}`;
      const code = `C${t}${t}`.slice(0, 32);
      await seedAccount(ctx, accountId);
      const repos = reposFor(ctx.backend, ctx.db);
      await repos.referral.createProfileIfAbsent({ accountId, code, now: NOW });
      assert.equal(await repos.referral.recordTouch({
        tokenDigest: `digest-${t}`, code, observedAt: NOW, expiresAt: FUTURE,
      }), 1);
      const touch = await getRow(ctx,
        "SELECT * FROM platform_referral_touches WHERE token_digest = ?", [`digest-${t}`]);
      assert.equal(touch.referrer_id, accountId);
      assert.equal(await repos.referral.recordTouch({
        tokenDigest: `digest2-${t}`, code: "UNKNOWNCODE00000000000000000001", observedAt: NOW, expiresAt: FUTURE,
      }), 0);
    });
  });

  test("referral: accrual, binding and policy lookups hit and miss", async () => {
    await both(async (ctx) => {
      const t = tag();
      const accountId = `acct-${t}`;
      const referrerId = `acct-ref-${t}`;
      const referrerCode = `R${t}${t}`.slice(0, 32);
      await seedAccount(ctx, accountId);
      await seedAccount(ctx, referrerId);
      const repos = reposFor(ctx.backend, ctx.db);
      // S2-A schema authority: the referral tables carry foreign keys
      // (accrual -> origin + lot, binding -> profile + touch, origin
      // -> lot + payment order), so the parents are seeded first.
      await repos.referral.createProfileIfAbsent({ accountId: referrerId, code: referrerCode, now: NOW });
      await repos.referral.recordTouch({
        tokenDigest: `touch-${t}`, code: referrerCode, observedAt: NOW, expiresAt: FUTURE,
      });
      await runSql(
        ctx,
        `INSERT INTO platform_referral_policies (policy_ref, version, effective_at, policy_json, digest)
         VALUES (?, 1, ?, '{}', 'digest')`,
        [`policy-${t}`, "2026-01-01T00:00:00.000Z"],
      );
      await runSql(
        ctx,
        `INSERT INTO platform_referral_policies (policy_ref, version, effective_at, policy_json, digest)
         VALUES (?, 2, ?, '{}', 'digest')`,
        [`policy-${t}`, "2026-02-01T00:00:00.000Z"],
      );
      await seedWallet(ctx, `wallet-${t}`, accountId);
      await seedLot(ctx, {
        lotRef: `lot-reward-${t}`, walletRef: `wallet-${t}`,
        originRef: `origin-reward-${t}`, sourceRef: `src-reward-${t}`,
      });
      await seedPaymentOrder(ctx, {
        payRef: `pay-${t}`, accountId, lotRef: `lot-reward-${t}`, status: "credited",
      });
      await runSql(
        ctx,
        `INSERT INTO platform_referral_origins
           (account_id, lot_ref, payment_order_ref, referrer_id, paid_units, credited_at, policy_json, created_at)
         VALUES (?, ?, ?, ?, 100, ?, NULL, ?)`,
        [accountId, `lot-reward-${t}`, `pay-${t}`, referrerId, NOW, NOW],
      );
      await runSql(
        ctx,
        `INSERT INTO platform_referral_accruals
           (account_id, reward_units, reward_lot_ref, confirmation_at, risk_approved,
            refunded_paid_units, reversed_units, status, updated_at)
         VALUES (?, 25, ?, ?, 0, 0, 0, 'pending', ?)`,
        [accountId, `lot-reward-${t}`, FUTURE, NOW],
      );
      await runSql(
        ctx,
        `INSERT INTO platform_referral_bindings (account_id, referrer_id, touch_digest, registered_at)
         VALUES (?, ?, ?, ?)`,
        [accountId, referrerId, `touch-${t}`, NOW],
      );
      const accrual = await repos.referral.findAccrualByAccount(accountId);
      assert.equal(accrual.rewardUnits, 25);
      assert.equal(accrual.rewardLotRef, `lot-reward-${t}`);
      assert.equal(accrual.status, "pending");
      assert.equal(await repos.referral.findAccrualByAccount(`acct-missing-${t}`), null);
      const binding = await repos.referral.findBindingByAccount(accountId);
      assert.equal(binding.referrerId, `acct-ref-${t}`);
      assert.equal(binding.touchDigest, `touch-${t}`);
      assert.equal(await repos.referral.findBindingByAccount(`acct-missing-${t}`), null);
      const policy = await repos.referral.findPolicyEffectiveAt("2026-03-01T00:00:00.000Z");
      assert.equal(policy.policyRef, `policy-${t}`);
      assert.equal(policy.version, 2);
      assert.equal(policy.effectiveAt, "2026-02-01T00:00:00.000Z");
      assert.equal(await repos.referral.findPolicyEffectiveAt("2025-01-01T00:00:00.000Z"), null);
    });
  });

  test("referral: findFirstCreditedOrder returns the earliest credited order", async () => {
    await both(async (ctx) => {
      const t = tag();
      const accountId = `acct-${t}`;
      const walletRef = `wallet-${t}`;
      await seedAccount(ctx, accountId);
      await seedWallet(ctx, walletRef, accountId);
      await seedLot(ctx, {
        lotRef: `lot-a-${t}`, walletRef, originRef: `origin-a-${t}`, sourceRef: `src-a-${t}`,
      });
      await seedLot(ctx, {
        lotRef: `lot-b-${t}`, walletRef, originRef: `origin-b-${t}`, sourceRef: `src-b-${t}`,
      });
      // Later credited order first, so the query must order by created_at.
      await seedPaymentOrder(ctx, { payRef: `pay-later-${t}`, accountId, lotRef: `lot-b-${t}`, status: "credited" });
      await runSql(ctx,
        "UPDATE platform_payment_orders SET created_at = ?, updated_at = ? WHERE payment_order_ref = ?",
        ["2026-12-11T02:00:00.000Z", "2026-12-11T02:00:00.000Z", `pay-later-${t}`]);
      await seedPaymentOrder(ctx, { payRef: `pay-first-${t}`, accountId, lotRef: `lot-a-${t}`, status: "credited" });
      await runSql(ctx,
        "UPDATE platform_payment_orders SET created_at = ?, updated_at = ? WHERE payment_order_ref = ?",
        ["2026-12-11T01:00:00.000Z", "2026-12-11T01:00:00.000Z", `pay-first-${t}`]);
      const repos = reposFor(ctx.backend, ctx.db);
      const first = await repos.referral.findFirstCreditedOrder(accountId);
      assert.equal(first.paymentOrderRef, `pay-first-${t}`);
      assert.equal(first.paidLotRef, `lot-a-${t}`);
      assert.equal(first.status, "credited");
      assert.equal(first.expectedPaidCoinUnits, 100);
      assert.equal(await repos.referral.findFirstCreditedOrder(`acct-missing-${t}`), null);
    });
  });

  test("referral: buildAccrualStatements writes origin, accrual and event", async () => {
    await both(async (ctx) => {
      const t = tag();
      const accountId = `acct-${t}`;
      const walletRef = `wallet-${t}`;
      await seedAccount(ctx, accountId);
      await seedWallet(ctx, walletRef, accountId);
      await seedLot(ctx, {
        lotRef: `lot-paid-${t}`, walletRef, originRef: `origin-paid-${t}`, sourceRef: `src-paid-${t}`,
      });
      await seedPaymentOrder(ctx, {
        payRef: `pay-${t}`, accountId, lotRef: `lot-paid-${t}`, status: "credited",
      });
      const repos = reposFor(ctx.backend, ctx.db);
      // S2-A schema authority: the built origin references the
      // referrer profile and the accrual references the reward lot,
      // so both parents are seeded first.
      await seedAccount(ctx, `acct-ref-${t}`);
      await repos.referral.createProfileIfAbsent({
        accountId: `acct-ref-${t}`, code: `R${t}${t}`.slice(0, 32), now: NOW,
      });
      await seedLot(ctx, {
        lotRef: `lot-reward-${t}`, walletRef, originRef: `origin-reward-${t}`, sourceRef: `src-reward-${t}`,
      });
      const built = repos.referral.buildAccrualStatements({
        accountId,
        paidLotRef: `lot-paid-${t}`,
        paymentOrderRef: `pay-${t}`,
        referrerId: `acct-ref-${t}`,
        paidUnits: 100,
        creditedAt: NOW,
        policyJson: '{"rateBps":2000}',
        rewardUnits: 20,
        rewardLotRef: `lot-reward-${t}`,
        confirmationAt: FUTURE,
        at: NOW,
        sourceRef: `evt-${t}`,
        eventDigest: `digest-${t}`,
      });
      assert.equal(built.statements.length, 3);
      await execDescriptors(ctx, built.statements);
      const origin = await getRow(ctx,
        "SELECT * FROM platform_referral_origins WHERE account_id = ?", [accountId]);
      assert.equal(origin.lot_ref, `lot-paid-${t}`);
      assert.equal(origin.payment_order_ref, `pay-${t}`);
      assert.equal(origin.paid_units, 100);
      const accrual = await repos.referral.findAccrualByAccount(accountId);
      assert.equal(accrual.rewardUnits, 20);
      assert.equal(accrual.rewardLotRef, `lot-reward-${t}`);
      assert.equal(accrual.status, "pending");
      assert.equal(accrual.confirmationAt, FUTURE);
      const event = await getRow(ctx,
        "SELECT * FROM platform_referral_events WHERE event_ref = ?", [`evt-${t}`]);
      assert.equal(event.kind, "first_recharge");
      assert.equal(event.digest, `digest-${t}`);
    });
  });

  test("referral: recordPolicyMissingAccrual keeps the origin and marks policy_missing", async () => {
    await both(async (ctx) => {
      const t = tag();
      const accountId = `acct-${t}`;
      const walletRef = `wallet-${t}`;
      await seedAccount(ctx, accountId);
      await seedWallet(ctx, walletRef, accountId);
      await seedLot(ctx, {
        lotRef: `lot-paid-${t}`, walletRef, originRef: `origin-paid-${t}`, sourceRef: `src-paid-${t}`,
      });
      await seedPaymentOrder(ctx, {
        payRef: `pay-${t}`, accountId, lotRef: `lot-paid-${t}`, status: "credited",
      });
      const repos = reposFor(ctx.backend, ctx.db);
      // S2-A schema authority: the origin references the referrer
      // profile, so it is seeded first.
      await seedAccount(ctx, `acct-ref-${t}`);
      await repos.referral.createProfileIfAbsent({
        accountId: `acct-ref-${t}`, code: `R${t}${t}`.slice(0, 32), now: NOW,
      });
      await repos.referral.recordPolicyMissingAccrual({
        accountId,
        paidLotRef: `lot-paid-${t}`,
        paymentOrderRef: `pay-${t}`,
        referrerId: `acct-ref-${t}`,
        paidUnits: 100,
        creditedAt: NOW,
        at: NOW,
        guardSql: "1",
        guardArgs: [],
      });
      const origin = await getRow(ctx,
        "SELECT * FROM platform_referral_origins WHERE account_id = ?", [accountId]);
      assert.equal(origin.policy_json, null);
      const accrual = await repos.referral.findAccrualByAccount(accountId);
      assert.equal(accrual.rewardUnits, 0);
      assert.equal(accrual.rewardLotRef, null);
      assert.equal(accrual.status, "policy_missing");
    });
  });

  // ---- metering ----

  test("metering: shape matches the contract on both backends", async () => {
    await both(async (ctx) => {
      const repos = reposFor(ctx.backend, ctx.db);
      assert.equal(checkRepositoryShape(repos.metering, "metering", ctx.backend), true);
    });
  });

  test("metering: moveRollupEntitlement restarts the cycle at the new entitlement", async () => {
    await both(async (ctx) => {
      const t = tag();
      const accountId = `acct-${t}`;
      const credRef = `cred-${t}`;
      await seedAccount(ctx, accountId);
      await runSql(
        ctx,
        `INSERT INTO platform_usage_rollups
           (edge_credential_ref, account_id, entitlement_id, request_id, channel_ref,
            upload_bytes, download_bytes, total_bytes, last_observed_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1000, 2000, 3000, ?, ?)`,
        [credRef, accountId, `ent-old-${t}`, `req-${t}`, `chan-${t}`, NOW, NOW],
      );
      await runSql(
        ctx,
        `INSERT INTO platform_quota_counters (account_id, entitlement_id, metric, period, amount, updated_at)
         VALUES (?, ?, 'upload_bytes', '2026-02', 500, ?)`,
        [accountId, `ent-old-${t}`, NOW],
      );
      const repos = reposFor(ctx.backend, ctx.db);
      assert.equal(await repos.metering.moveRollupEntitlement({
        accountId, oldEntitlementId: `ent-old-${t}`, newEntitlementId: `ent-new-${t}`,
        cycleStartedAt: "2026-02-01T00:00:00.000Z", now: NOW,
      }), 1);
      const rollups = await repos.metering.findRollupByAccount(accountId);
      assert.equal(rollups.length, 1);
      assert.equal(rollups[0].edgeCredentialRef, credRef);
      assert.equal(rollups[0].entitlementId, `ent-new-${t}`);
      assert.equal(rollups[0].cycleStartedAt, "2026-02-01T00:00:00.000Z");
      assert.equal(rollups[0].cycleBaselineUploadBytes, 1000);
      assert.equal(rollups[0].cycleBaselineDownloadBytes, 2000);
      assert.equal(rollups[0].cycleBaselineTotalBytes, 3000);
      assert.equal(rollups[0].uploadBytes, 1000);
      // Moving the old entitlement again matches nothing.
      assert.equal(await repos.metering.moveRollupEntitlement({
        accountId, oldEntitlementId: `ent-old-${t}`, newEntitlementId: `ent-new-${t}`,
        cycleStartedAt: "2026-02-01T00:00:00.000Z", now: NOW,
      }), 0);
      assert.deepEqual(await repos.metering.findRollupByAccount(`acct-missing-${t}`), []);
      const counter = await repos.metering.findQuotaCounter({
        accountId, entitlementId: `ent-old-${t}`, metric: "upload_bytes", period: "2026-02",
      });
      assert.equal(counter.amount, 500);
      assert.equal(await repos.metering.findQuotaCounter({
        accountId, entitlementId: `ent-old-${t}`, metric: "download_bytes", period: "2026-02",
      }), null);
    });
  });
});
