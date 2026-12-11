import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

import {
  COIN_COMMERCE_MIGRATIONS,
  REQUIRED_COIN_COMMERCE_MIGRATION_ID,
  applyCoinCommerceMigrations
} from "../services/platform/coin-commerce-migrations.mjs";
import {
  COIN_WALLET_MIGRATIONS,
  REQUIRED_COIN_WALLET_MIGRATION_ID,
  applyCoinWalletMigrations
} from "../services/platform/coin-wallet-migrations.mjs";
import {
  PORTAL_REGISTRATION_WELCOME_BONUS_MIGRATIONS,
  REQUIRED_PORTAL_REGISTRATION_WELCOME_BONUS_MIGRATION_ID,
  applyPortalRegistrationWelcomeBonusMigrations
} from "../services/platform/portal-registration-welcome-bonus-migrations.mjs";
import {
  createSqliteCoinCommerceStore
} from "../services/platform/coin-commerce-store.mjs";
import {
  createCoinCommerceCoordinator
} from "../services/platform/coin-commerce-coordinator.mjs";
import {
  COIN_COMMERCE_PRODUCTION_OFFERS
} from "../../shared/domain/commerce/coin-commerce-production-catalog.mjs";
import {
  ensureWriterAuthority,
  readWriterAuthority,
  transitionWriterAuthority
} from "../services/platform/single-writer-authority.mjs";
import { createRuntimeState } from "../state.mjs";
import {
  startProductionProxyGateway
} from "../services/platform/coin-commerce-production-runtime.mjs";

const CLOCK = "2026-07-26T12:34:56.000Z";
const COMMERCE_TABLES = [
  "platform_coin_commerce_offer_versions",
  "platform_coin_commerce_quotes",
  "platform_coin_commerce_orders",
  "platform_coin_commerce_operation_receipts",
  "platform_coin_commerce_order_events",
  "platform_coin_commerce_fulfillment_commands",
  "platform_coin_commerce_fulfillment_receipts"
];
const REPOSITORY_ROOT = resolve(fileURLToPath(new URL("../../", import.meta.url)));

function refFactory() {
  const counts = new Map();
  return (kind) => {
    const count = (counts.get(kind) ?? 0) + 1;
    counts.set(kind, count);
    return `${kind}_${count}`;
  };
}

function createSchema(dbPath) {
  const database = new Database(dbPath);
  database.pragma("foreign_keys = ON");
  database.exec(`
    create table platform_accounts (
      id text primary key,
      owner_ref text not null,
      status text not null check (status in ('active', 'suspended', 'disabled')),
      created_at text not null,
      updated_at text not null,
      metadata_json text not null default '{}'
    )
  `);
  applyCoinWalletMigrations({
    database,
    expectedMigrationId: REQUIRED_COIN_WALLET_MIGRATION_ID,
    expectedDdlChecksum: COIN_WALLET_MIGRATIONS[0].ddlChecksum,
    nowFn: () => new Date(CLOCK)
  });
  applyCoinCommerceMigrations({
    database,
    expectedMigrationId: REQUIRED_COIN_COMMERCE_MIGRATION_ID,
    expectedDdlChecksum: COIN_COMMERCE_MIGRATIONS[0].ddlChecksum,
    nowFn: () => new Date(CLOCK)
  });
  return database;
}

function insertAccount(database, accountId = "acct_synthetic_1") {
  database.prepare(`
    insert into platform_accounts
      (id, owner_ref, status, created_at, updated_at, metadata_json)
    values (?, ?, 'active', ?, ?, '{}')
  `).run(accountId, `owner_${accountId}`, CLOCK, CLOCK);
}

function offer(overrides = {}) {
  return {
    offerRef: "offer_monthly_basic",
    offerVersionRef: "offerv_monthly_basic_v1",
    version: 1,
    category: "plan",
    title: { zh: "基础月卡", en: "Basic monthly plan" },
    summary: { zh: "每月 50 GB", en: "50 GB monthly" },
    importantNotices: {
      zh: ["仅用于平台自营服务"],
      en: ["For platform-owned services only"]
    },
    baseCoinUnits: 20,
    referencePrice: { currency: "CNY", amountMinor: 2_000 },
    acceptedCoinTypes: ["bonus_coins", "paid_coins", "reward_coins"],
    delivery: {
      kind: "subscription_plan",
      durationDays: 30,
      monthlyTrafficGb: 50,
      trafficGb: null,
      neverExpires: false,
      discountBasisPoints: 500
    },
    ...overrides
  };
}

function fixture(options = {}) {
  const directory = mkdtempSync(join(tmpdir(), "coin-commerce-frozen-coldstart-"));
  const dbPath = join(directory, "commerce.sqlite");
  const database = createSchema(dbPath);
  insertAccount(database);
  const store = createSqliteCoinCommerceStore({
    database,
    commerceRefFactory: refFactory(),
    walletRefFactory: refFactory(),
    ...options
  });
  return {
    directory,
    dbPath,
    database,
    store,
    close() {
      store.close();
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  };
}

function snapshotTables(database, tables) {
  return Object.fromEntries(tables.map((table) => [
    table,
    database.prepare(`select * from ${table} order by rowid`).all()
  ]));
}

// Freeze the fixture authority the same way the production freeze did:
// BWH_ACTIVE/1 -> FROZEN/2 via the coordinator transition (receipt ref is
// a plain test string; no signature is checked at this layer).
function freezeAuthority(database) {
  ensureWriterAuthority(database);
  const current = readWriterAuthority(database);
  if (current.phase === "FROZEN") return current;
  const frozen = transitionWriterAuthority(database, {
    to: "FROZEN",
    expectedEpoch: current.epoch,
    receiptRef: "frozen-coldstart-test"
  });
  assert.equal(frozen.phase, "FROZEN");
  assert.equal(frozen.epoch, current.epoch + 1);
  return frozen;
}

function expectWriterAuthorityNotBwh(action) {
  assert.throws(action, (error) => {
    assert.equal(error?.code, "writer_authority_not_bwh");
    assert.equal(error?.name, "WriterAuthorityError");
    return true;
  });
}

test("frozen bootstrap succeeds when the catalog is already published and writes nothing", () => {
  const state = fixture();
  try {
    assert.deepEqual(
      state.store.bootstrapPublishedOffers(COIN_COMMERCE_PRODUCTION_OFFERS),
      COIN_COMMERCE_PRODUCTION_OFFERS
    );
    freezeAuthority(state.database);
    assert.deepEqual(readWriterAuthority(state.database), {
      id: 1,
      authority: "BWH",
      phase: "FROZEN",
      epoch: 2,
      updatedAt: readWriterAuthority(state.database).updatedAt,
      receiptRef: "frozen-coldstart-test"
    });
    const before = snapshotTables(state.database, COMMERCE_TABLES);
    assert.deepEqual(
      state.store.bootstrapPublishedOffers(COIN_COMMERCE_PRODUCTION_OFFERS),
      COIN_COMMERCE_PRODUCTION_OFFERS
    );
    assert.deepEqual(snapshotTables(state.database, COMMERCE_TABLES), before);
    assert.equal(readWriterAuthority(state.database).phase, "FROZEN");
    assert.equal(readWriterAuthority(state.database).epoch, 2);
  } finally {
    state.close();
  }
});

test("frozen bootstrap refuses a drifted or missing offer with the writer fence", () => {
  const state = fixture();
  try {
    const monthly50 = offer({
      offerRef: "offer_plan_30d_50gb",
      offerVersionRef: "offerv_plan_30d_50gb_v1",
      title: { zh: "50 GB 月卡", en: "50 GB monthly plan" },
      summary: { zh: "每月 50 GB", en: "50 GB monthly" },
      baseCoinUnits: 20,
      referencePrice: { currency: "CNY", amountMinor: 2_000 },
      delivery: {
        kind: "subscription_plan",
        durationDays: 30,
        monthlyTrafficGb: 50,
        trafficGb: null,
        neverExpires: false,
        discountBasisPoints: 0
      }
    });
    const monthly100 = offer({
      offerRef: "offer_plan_30d_100gb",
      offerVersionRef: "offerv_plan_30d_100gb_v1",
      title: { zh: "100 GB 月卡", en: "100 GB monthly plan" },
      summary: { zh: "每月 100 GB", en: "100 GB monthly" },
      baseCoinUnits: 30,
      referencePrice: { currency: "CNY", amountMinor: 3_000 },
      delivery: {
        kind: "subscription_plan",
        durationDays: 30,
        monthlyTrafficGb: 100,
        trafficGb: null,
        neverExpires: false,
        discountBasisPoints: 0
      }
    });
    state.store.bootstrapPublishedOffers([monthly50, monthly100]);
    freezeAuthority(state.database);
    const before = snapshotTables(state.database, COMMERCE_TABLES);

    // Drifted title: a write would be needed, so the fence fires first.
    expectWriterAuthorityNotBwh(
      () => state.store.bootstrapPublishedOffers([
        monthly50,
        { ...monthly100, title: { zh: "发生漂移", en: "Drifted" } }
      ])
    );
    assert.deepEqual(snapshotTables(state.database, COMMERCE_TABLES), before);

    // Missing offer: a write would be needed, so the fence fires first.
    expectWriterAuthorityNotBwh(
      () => state.store.bootstrapPublishedOffers([
        monthly50,
        monthly100,
        offer({
          offerRef: "offer_fresh_missing",
          offerVersionRef: "offerv_fresh_missing_v1"
        })
      ])
    );
    assert.deepEqual(snapshotTables(state.database, COMMERCE_TABLES), before);
  } finally {
    state.close();
  }
});

test("frozen runtime business writes are still refused by the writer fence", () => {
  const state = fixture();
  try {
    state.store.bootstrapPublishedOffers(COIN_COMMERCE_PRODUCTION_OFFERS);
    freezeAuthority(state.database);
    const before = snapshotTables(state.database, COMMERCE_TABLES);

    expectWriterAuthorityNotBwh(
      () => state.store.publishOfferVersion(offer({
        offerRef: "offer_fresh_write",
        offerVersionRef: "offerv_fresh_write_v1"
      }))
    );
    expectWriterAuthorityNotBwh(
      () => state.store.retireOfferVersion({
        offerRef: COIN_COMMERCE_PRODUCTION_OFFERS[0].offerRef,
        offerVersionRef: COIN_COMMERCE_PRODUCTION_OFFERS[0].offerVersionRef
      })
    );
    assert.deepEqual(snapshotTables(state.database, COMMERCE_TABLES), before);
  } finally {
    state.close();
  }
});

function removeTempDir(directory) {
  rmSync(directory, { recursive: true, force: true });
}

async function reservePort() {
  const server = createServer();
  await new Promise((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(0, "127.0.0.1", resolvePromise);
  });
  const address = server.address();
  const port = address.port;
  await new Promise((resolvePromise, rejectPromise) => {
    server.close((error) => {
      if (error) rejectPromise(error);
      else resolvePromise();
    });
  });
  return port;
}

function prepareRuntime(directory) {
  const controlDbPath = join(directory, "control.sqlite");
  const subscriptionDbPath = join(directory, "subscriptions.sqlite");
  const proxyConfigPath = join(directory, "proxy-config.json");
  writeFileSync(proxyConfigPath, JSON.stringify({
    servers: [
      {
        id: "synthetic-node",
        name: "synthetic-node",
        type: "ss",
        host: "127.0.0.1",
        port: 8388,
        method: "aes-128-gcm",
        password: "synthetic-password"
      }
    ]
  }), "utf8");
  const seed = createRuntimeState({
    rootDir: new URL("../../", import.meta.url),
    env: { CONSOLE_TOKEN: "secret" },
    controlDbPath,
    subscriptionDbPath,
    proxyConfigPath,
    autoStartHttpProxy: false
  });
  seed.close();
  applyCoinWalletMigrations({
    dbPath: controlDbPath,
    expectedMigrationId: REQUIRED_COIN_WALLET_MIGRATION_ID,
    expectedDdlChecksum: COIN_WALLET_MIGRATIONS[0].ddlChecksum,
    nowFn: () => new Date("2026-07-29T00:00:00.000Z")
  });
  applyCoinCommerceMigrations({
    dbPath: controlDbPath,
    expectedMigrationId: REQUIRED_COIN_COMMERCE_MIGRATION_ID,
    expectedDdlChecksum: COIN_COMMERCE_MIGRATIONS[0].ddlChecksum,
    nowFn: () => new Date("2026-07-29T00:00:00.000Z")
  });
  // Startup-chain sweep (2026-12-07): the welcome-bonus migrations make
  // the registration-welcome-coins schema ready, so the production cold
  // start below also constructs the welcome-bonus coordinator — the
  // coordinator that crashed production on 75844002 before its initial
  // pass learned to defer the FROZEN fence refusal.
  applyPortalRegistrationWelcomeBonusMigrations({
    dbPath: controlDbPath,
    expectedMigrationId: REQUIRED_PORTAL_REGISTRATION_WELCOME_BONUS_MIGRATION_ID,
    expectedDdlChecksum: PORTAL_REGISTRATION_WELCOME_BONUS_MIGRATIONS.at(-1).ddlChecksum,
    nowFn: () => new Date("2026-07-29T00:00:00.000Z")
  });
  return {
    controlDbPath,
    subscriptionDbPath,
    proxyConfigPath
  };
}

function accountHash(accountId) {
  return createHash("sha256").update(accountId).digest("hex");
}

function productionRuntimeOptions(paths, consolePort) {
  return {
    rootDir: new URL("../../", import.meta.url),
    env: {
      CONSOLE_TOKEN: "secret",
      CONSOLE_PORT: String(consolePort),
      USER_PORTAL_ROUTES_ENABLED: "true",
      PORTAL_TOTP_AES_KEYRING_JSON: "{\"activeKeyId\":\"portal-totp-aes-2026-01\",\"keys\":{\"portal-totp-aes-2026-01\":\"FVILbmjdQDbe5cq59trYrcIYWtt3PuESqwS9fv9xiOM\"},\"readKeyIds\":[\"portal-totp-aes-2026-01\"]}",
      COINS_WALLET_ENABLED: "true",
      COINS_COMMERCE_ENABLED: "true",
      COINS_COMMERCE_CANARY_ACCOUNT_HASHES: accountHash("account_production_entry_canary")
    },
    ...paths,
    autoStartHttpProxy: false
  };
}

test("production cold start succeeds under FROZEN with the catalog already published", async () => {
  const directory = mkdtempSync(join(tmpdir(), "proxy-gateway-frozen-coldstart-"));
  const paths = prepareRuntime(directory);
  const consolePort = await reservePort();
  const activeAccountId = "account_frozen_coldstart";
  let handle;

  // Seed exactly like production before the freeze: publish the production
  // catalog while BWH_ACTIVE, then freeze the authority (FROZEN/2).
  const seedStore = createSqliteCoinCommerceStore({
    dbPath: paths.controlDbPath
  });
  seedStore.bootstrapPublishedOffers(COIN_COMMERCE_PRODUCTION_OFFERS);
  seedStore.close();
  const seedDatabase = new Database(paths.controlDbPath);
  seedDatabase.prepare(`
    insert into platform_accounts
      (id, owner_ref, status, created_at, updated_at, metadata_json)
    values (?, ?, 'active', ?, ?, '{}')
  `).run(
    activeAccountId,
    `owner_${activeAccountId}`,
    "2026-07-29T00:00:00.000Z",
    "2026-07-29T00:00:00.000Z"
  );
  const frozen = transitionWriterAuthority(seedDatabase, {
    to: "FROZEN",
    expectedEpoch: 1,
    receiptRef: "frozen-coldstart-test"
  });
  assert.equal(frozen.phase, "FROZEN");
  assert.equal(frozen.epoch, 2);
  seedDatabase.close();

  const runtimeOptions = productionRuntimeOptions(paths, consolePort);
  runtimeOptions.env.COINS_COMMERCE_AUDIENCE = "all_active";
  delete runtimeOptions.env.COINS_COMMERCE_CANARY_ACCOUNT_HASHES;

  try {
    handle = await startProductionProxyGateway({
      runtimeOptions,
      logger: false
    });
    assert.equal(handle.server.listening, true);
    // The welcome-bonus coordinator is part of the production startup
    // chain (schema ready via prepareRuntime) and must be running, not
    // silently absent: on the unfixed build this start throws
    // welcome_bonus_coordinator_unavailable.
    assert.equal(
      handle.state.platform.portalRegistrationWelcomeBonusCoordinator
        .getStatus().lifecycle,
      "running"
    );
    assert.deepEqual(
      handle.state.platform.coinCommerceStore
        .listPublishedOffers({ accountId: activeAccountId })
        .map((publishedOffer) => publishedOffer.baseCoinUnits),
      [20, 30, 200]
    );

    // A runtime business write is still refused under FROZEN.
    expectWriterAuthorityNotBwh(
      () => handle.state.platform.coinCommerceStore.publishOfferVersion(offer({
        offerRef: "offer_frozen_runtime_write",
        offerVersionRef: "offerv_frozen_runtime_write_v1"
      }))
    );
  } finally {
    await handle?.stop();
  }

  // Startup wrote nothing: the published set and the authority are intact.
  const database = new Database(paths.controlDbPath, {
    readonly: true,
    fileMustExist: true
  });
  try {
    assert.deepEqual(database.prepare(`
      select base_coin_units, discount_basis_points
        from platform_coin_commerce_offer_versions
       where status = 'published'
       order by base_coin_units
    `).all(), [
      { base_coin_units: 20, discount_basis_points: 0 },
      { base_coin_units: 30, discount_basis_points: 0 },
      { base_coin_units: 200, discount_basis_points: 0 }
    ]);
    assert.deepEqual(
      database.prepare(`
        select authority, phase, epoch from platform_writer_authority
      `).all(),
      [{ authority: "BWH", phase: "FROZEN", epoch: 2 }]
    );
  } finally {
    database.close();
    removeTempDir(directory);
  }
});

function walletOperation(id) {
  return {
    actorScope: "system:commerce-test",
    idempotencyKey: id,
    actorType: "system",
    actorRef: "commerce_test"
  };
}

function commerceOperation(id, accountId = "acct_synthetic_1") {
  return {
    actorScope: `portal:${accountId}`,
    idempotencyKey: id,
    actorType: "portal_user",
    actorRef: accountId
  };
}

function credit(store, {
  accountId = "acct_synthetic_1",
  coinType,
  amountUnits,
  suffix,
  availability = "available",
  expiresAt = null
}) {
  const credited = store.walletStore.creditCoins({
    accountId,
    coinType,
    amountUnits,
    availability,
    sourceType: "synthetic_seed",
    sourceRef: `source_${suffix}`,
    sourceDigest: suffix.padEnd(64, "0").slice(0, 64),
    policyRef: coinType === "reward_coins" ? "reward_policy" : null,
    policyVersion: coinType === "reward_coins" ? 1 : null,
    expiresAt,
    operation: walletOperation(`credit_${suffix}`)
  });
  if (availability === "pending") {
    store.walletStore.confirmCoinCredit({
      lotRef: credited.resultRef,
      amountUnits,
      operation: walletOperation(`confirm_${suffix}`)
    });
  }
  return credited;
}

function seedWallet(
  store,
  accountId = "acct_synthetic_1",
  suffixPrefix = ""
) {
  const suffix = (value) => suffixPrefix ? `${suffixPrefix}_${value}` : value;
  const first = credit(store, {
    accountId,
    coinType: "bonus_coins",
    amountUnits: 5,
    suffix: suffix("bonus"),
    expiresAt: "2099-01-01T00:00:00.000Z"
  });
  credit(store, {
    accountId,
    coinType: "paid_coins",
    amountUnits: 20,
    suffix: suffix("paid")
  });
  credit(store, {
    accountId,
    coinType: "reward_coins",
    amountUnits: 10,
    suffix: suffix("reward"),
    availability: "pending"
  });
  return first.walletRef;
}

function publishAndQuote(state) {
  state.store.publishOfferVersion(offer());
  return state.store.createCheckoutQuote({
    accountId: "acct_synthetic_1",
    offerRef: "offer_monthly_basic"
  });
}

function confirmOrder(state, quote, key = "confirm_1") {
  return state.store.confirmOrder({
    accountId: "acct_synthetic_1",
    quoteRef: quote.quoteRef,
    operation: commerceOperation(key)
  });
}

// With cancelWindowMs: 0 the confirmed order is due immediately, so no
// clock advance is needed before claiming it.
function captureToOutbox(state) {
  seedWallet(state.store);
  const order = confirmOrder(state, publishAndQuote(state));
  state.store.claimDueCaptures({ limit: 1 });
  state.store.captureClaimedOrder({ orderRef: order.orderRef });
  return {
    order,
    command: state.database.prepare(`
      select * from platform_coin_commerce_fulfillment_commands
       where order_ref = ?
    `).get(order.orderRef)
  };
}

const EMPTY_RECOVERY_RESULT = {
  scanned: 0,
  readyForCapture: 0,
  captureRecovered: 0,
  outboxRecovered: 0,
  expiredHoldReleased: 0,
  expiredLeaseObserved: 0,
  reconciliationRequired: 0,
  unchanged: 0
};

test("frozen coordinator pass returns empty results when there is nothing to do", () => {
  const state = fixture();
  try {
    state.store.bootstrapPublishedOffers(COIN_COMMERCE_PRODUCTION_OFFERS);
    freezeAuthority(state.database);
    const before = snapshotTables(state.database, COMMERCE_TABLES);
    assert.deepEqual(
      state.store.recoverNonTerminalOrders({ limit: 25 }),
      EMPTY_RECOVERY_RESULT
    );
    assert.deepEqual(state.store.claimDueCaptures({ limit: 25 }), []);
    assert.equal(
      state.store.claimNextFulfillmentCommand({ leaseMs: 30000 }),
      null
    );
    assert.deepEqual(snapshotTables(state.database, COMMERCE_TABLES), before);
    assert.equal(readWriterAuthority(state.database).phase, "FROZEN");
  } finally {
    state.close();
  }
});

test("frozen coordinator pass still refuses when a due capture is pending", () => {
  const state = fixture({ cancelWindowMs: 0 });
  try {
    seedWallet(state.store);
    const order = confirmOrder(state, publishAndQuote(state));
    assert.equal(order.paymentStatus, "held");
    freezeAuthority(state.database);
    const before = snapshotTables(state.database, COMMERCE_TABLES);
    expectWriterAuthorityNotBwh(
      () => state.store.claimDueCaptures({ limit: 25 })
    );
    expectWriterAuthorityNotBwh(
      () => state.store.recoverNonTerminalOrders({ limit: 25 })
    );
    assert.deepEqual(snapshotTables(state.database, COMMERCE_TABLES), before);
  } finally {
    state.close();
  }
});

test("frozen coordinator pass still refuses when a fulfillment command is pending", () => {
  const state = fixture({ cancelWindowMs: 0 });
  try {
    const { command } = captureToOutbox(state);
    assert.equal(command.status, "pending");
    freezeAuthority(state.database);
    const before = snapshotTables(state.database, COMMERCE_TABLES);
    expectWriterAuthorityNotBwh(
      () => state.store.claimNextFulfillmentCommand({ leaseMs: 30000 })
    );
    expectWriterAuthorityNotBwh(
      () => state.store.recoverNonTerminalOrders({ limit: 25 })
    );
    assert.deepEqual(snapshotTables(state.database, COMMERCE_TABLES), before);
  } finally {
    state.close();
  }
});

test("frozen nextWakeAt returns null when idle and the due time when work is pending", () => {
  const idle = fixture();
  try {
    idle.store.bootstrapPublishedOffers(COIN_COMMERCE_PRODUCTION_OFFERS);
    freezeAuthority(idle.database);
    assert.equal(idle.store.nextWakeAt(), null);
  } finally {
    idle.close();
  }

  const busy = fixture({ cancelWindowMs: 0 });
  try {
    seedWallet(busy.store);
    const order = confirmOrder(busy, publishAndQuote(busy));
    assert.equal(order.paymentStatus, "held");
    freezeAuthority(busy.database);
    // The due capture's cancel_until is the wake time; no fence error.
    assert.equal(busy.store.nextWakeAt(), order.cancelUntil);
  } finally {
    busy.close();
  }
});

// --- Coordinator initial pass under FROZEN ---------------------------------
// Production shape (2026-12-07): the frozen database holds only healthy
// captured orders with delivered commands. Those rows are audit-only for
// recovery, but the recovery probe still returns them, so the store's write
// transaction hits the fence and the coordinator's initial pass used to
// fail the whole cold start. The store keeps refusing (see the tests
// above); the coordinator must defer the step instead of dying.

function makeScheduler() {
  let nextId = 1;
  const tasks = [];
  const active = new Set();
  return {
    tasks,
    active,
    scheduleFn(callback, delay) {
      const task = { id: nextId, callback, delay, cleared: false };
      nextId += 1;
      tasks.push(task);
      active.add(task);
      return task;
    },
    clearScheduleFn(task) {
      task.cleared = true;
      active.delete(task);
    }
  };
}

function deliveringHandler(effectRef = "synthetic_effect_frozen_1") {
  return {
    idempotencyContract: "deduplicate_by_command_ref",
    async execute() {
      return { status: "delivered", effectRef };
    }
  };
}

function coordinatorFor(state, handler = deliveringHandler()) {
  const scheduler = makeScheduler();
  const coordinator = createCoinCommerceCoordinator({
    store: state.store,
    fulfillmentHandler: handler,
    scheduleFn: scheduler.scheduleFn,
    clearScheduleFn: scheduler.clearScheduleFn
  });
  return { coordinator, scheduler };
}

function unfreezeAuthority(database) {
  const current = readWriterAuthority(database);
  assert.equal(current.phase, "FROZEN");
  const active = transitionWriterAuthority(database, {
    to: "BWH_ACTIVE",
    expectedEpoch: current.epoch,
    receiptRef: "frozen-coldstart-test-unfreeze"
  });
  assert.equal(active.phase, "BWH_ACTIVE");
  assert.equal(active.epoch, current.epoch + 1);
  return active;
}

function orderPaymentStatus(database, orderRef) {
  return database.prepare(`
    select payment_status from platform_coin_commerce_orders where order_ref = ?
  `).get(orderRef).payment_status;
}

test("frozen coordinator start succeeds when only audit rows are present", async () => {
  const state = fixture({ cancelWindowMs: 0 });
  let coordinator;
  try {
    const { order, command } = captureToOutbox(state);
    assert.equal(command.status, "pending");
    // Finish the command first: the production shape is captured orders
    // with delivered commands, which are audit-only rows for recovery.
    // (A fresh pending command carries no lease yet; claim it first.)
    const claimed = state.store.claimNextFulfillmentCommand({ leaseMs: 30000 });
    assert.equal(claimed.commandRef, command.command_ref);
    state.store.completeFulfillmentCommand({
      commandRef: claimed.commandRef,
      leaseGeneration: claimed.leaseGeneration,
      leaseToken: claimed.leaseToken,
      effectRef: "synthetic_effect_frozen_1",
      status: "delivered"
    });
    assert.equal(orderPaymentStatus(state.database, order.orderRef), "captured");
    assert.equal(
      state.database.prepare(`
        select status from platform_coin_commerce_fulfillment_commands
         where order_ref = ?
      `).get(order.orderRef).status,
      "delivered"
    );
    freezeAuthority(state.database);
    // The store itself still refuses: the audit rows make the probe
    // non-empty, so the write transaction hits the fence.
    expectWriterAuthorityNotBwh(
      () => state.store.recoverNonTerminalOrders({ limit: 25 })
    );
    const before = snapshotTables(state.database, COMMERCE_TABLES);
    const built = coordinatorFor(state);
    coordinator = built.coordinator;
    const summary = await coordinator.start();
    assert.equal(coordinator.getStatus().lifecycle, "running");
    assert.equal(summary.recoveryPasses, 0);
    assert.equal(summary.capturesClaimed, 0);
    assert.equal(summary.commandsClaimed, 0);
    assert.deepEqual(snapshotTables(state.database, COMMERCE_TABLES), before);
    assert.equal(readWriterAuthority(state.database).phase, "FROZEN");
    assert.equal(readWriterAuthority(state.database).epoch, 2);
  } finally {
    await coordinator?.stop();
    state.close();
  }
});

test("frozen coordinator start succeeds when actionable work is pending", async () => {
  const state = fixture({ cancelWindowMs: 0 });
  let coordinator;
  try {
    seedWallet(state.store);
    const order = confirmOrder(state, publishAndQuote(state));
    assert.equal(order.paymentStatus, "held");
    freezeAuthority(state.database);
    // The store itself still refuses both steps.
    expectWriterAuthorityNotBwh(
      () => state.store.claimDueCaptures({ limit: 25 })
    );
    expectWriterAuthorityNotBwh(
      () => state.store.recoverNonTerminalOrders({ limit: 25 })
    );
    const before = snapshotTables(state.database, COMMERCE_TABLES);
    const built = coordinatorFor(state);
    coordinator = built.coordinator;
    const summary = await coordinator.start();
    assert.equal(coordinator.getStatus().lifecycle, "running");
    assert.equal(summary.recoveryPasses, 0);
    assert.equal(summary.capturesClaimed, 0);
    assert.equal(summary.commandsClaimed, 0);
    assert.deepEqual(snapshotTables(state.database, COMMERCE_TABLES), before);
    assert.equal(readWriterAuthority(state.database).phase, "FROZEN");
    assert.equal(readWriterAuthority(state.database).epoch, 2);
  } finally {
    await coordinator?.stop();
    state.close();
  }
});

test("deferred work resumes after unfreeze without restart", async () => {
  const state = fixture({ cancelWindowMs: 0 });
  let coordinator;
  try {
    seedWallet(state.store);
    const order = confirmOrder(state, publishAndQuote(state));
    assert.equal(order.paymentStatus, "held");
    freezeAuthority(state.database);
    const built = coordinatorFor(state);
    coordinator = built.coordinator;
    const startSummary = await coordinator.start();
    assert.equal(coordinator.getStatus().lifecycle, "running");
    assert.equal(startSummary.recoveryPasses, 0);
    // Nothing moved while frozen.
    assert.equal(orderPaymentStatus(state.database, order.orderRef), "held");
    // Unfreeze in place; the same running coordinator picks the work up.
    const active = unfreezeAuthority(state.database);
    assert.equal(active.epoch, 3);
    const resumeSummary = await coordinator.runOnce();
    assert.equal(resumeSummary.recoveryPasses, 1);
    assert.equal(resumeSummary.capturesClaimed, 1);
    assert.equal(resumeSummary.commandsDelivered, 1);
    assert.equal(orderPaymentStatus(state.database, order.orderRef), "captured");
    assert.equal(
      state.database.prepare(`
        select status from platform_coin_commerce_fulfillment_commands
         where order_ref = ?
      `).get(order.orderRef).status,
      "delivered"
    );
    assert.equal(coordinator.getStatus().lifecycle, "running");
  } finally {
    await coordinator?.stop();
    state.close();
  }
});
