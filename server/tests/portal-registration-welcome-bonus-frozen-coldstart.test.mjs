// Frozen cold start for the portal-registration welcome-bonus coordinator
// (startup-chain sweep, 2026-12-07).
//
// Production crash: under FROZEN the welcome-bonus coordinator's initial
// performPass calls expireDuePortalRegistrationWelcomeCoinGrants as its
// first store call. That store method's literal first statement is the
// writer fence, so it throws writer_authority_not_bwh unconditionally —
// even when every grant is already credited and there is nothing to do —
// and performPass converts it to welcome_bonus_coordinator_unavailable,
// which kills the whole startup. The fix (mirroring #995 for the
// coin-commerce coordinator) defers ONLY writer_authority_not_bwh to an
// empty result for that pass; every other error still fails the pass, and
// the store fence itself is untouched.
import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";

import {
  ensureWriterAuthority,
  readWriterAuthority,
  transitionWriterAuthority
} from "../services/platform/single-writer-authority.mjs";
import {
  createSqliteSubscriptionControlStore
} from "../services/platform/subscription-control-db.mjs";
import {
  createSqliteCoinWalletStore
} from "../services/platform/coin-wallet-store.mjs";
import {
  createPortalRegistrationWelcomeBonusCoordinator
} from "../services/platform/portal-registration-welcome-bonus-coordinator.mjs";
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

const NOW = "2026-09-28T00:00:00.000Z";
const EXPIRES = "2026-10-05T00:00:00.000Z";
const OLD_NOW = "2026-09-20T00:00:00.000Z";
const OLD_EXPIRES = "2026-09-27T00:00:00.000Z";
const DIGEST = "a".repeat(64);

function codeOf(fn) {
  try {
    fn();
  } catch (error) {
    return error?.code;
  }
  return null;
}

function fixture() {
  const database = new Database(":memory:");
  let controlStore;
  let walletStore;
  try {
    controlStore = createSqliteSubscriptionControlStore({ database });
    applyCoinWalletMigrations({
      database,
      expectedMigrationId: REQUIRED_COIN_WALLET_MIGRATION_ID,
      expectedDdlChecksum: COIN_WALLET_MIGRATIONS[0].ddlChecksum,
      nowFn: () => new Date(NOW)
    });
    applyPortalRegistrationWelcomeBonusMigrations({
      database,
      expectedMigrationId: REQUIRED_PORTAL_REGISTRATION_WELCOME_BONUS_MIGRATION_ID,
      expectedDdlChecksum: PORTAL_REGISTRATION_WELCOME_BONUS_MIGRATIONS.at(-1).ddlChecksum,
      nowFn: () => new Date(NOW)
    });
    walletStore = createSqliteCoinWalletStore({ database });
    ensureWriterAuthority(database);
    return { database, controlStore, walletStore };
  } catch (error) {
    walletStore?.close?.();
    controlStore?.close?.();
    database.close();
    throw error;
  }
}

function closeFixture({ database, controlStore, walletStore }) {
  walletStore?.close?.();
  controlStore?.close?.();
  database.close();
}

function makeAccount(controlStore, id = "acct_1") {
  return controlStore.createAccount({
    id, ownerRef: `owner_${id}`, status: "active", createdAt: NOW, updatedAt: NOW
  });
}

function enqueueGrant(controlStore, { grantRef, accountId = "acct_1", now, expiresAt }) {
  return controlStore.enqueuePortalRegistrationWelcomeCoinGrant({
    grantRef,
    accountId,
    coinType: "bonus_coins",
    amountUnits: 10,
    expiresAt,
    sourceType: "portal_registration_welcome_bonus",
    sourceRef: `portal_registration_welcome_${accountId}_${grantRef}`,
    sourceDigest: DIGEST,
    actorScope: `account:${accountId}`,
    idempotencyKey: grantRef,
    now
  });
}

function coordinatorFor({ controlStore, walletStore }) {
  return createPortalRegistrationWelcomeBonusCoordinator({
    controlStore,
    walletStore,
    nowFn: () => new Date(NOW),
    batchSize: 25,
    leaseMs: 30_000,
    retryDelayMs: 5_000,
    scheduleFn: () => ({ timer: true }),
    clearScheduleFn: () => {}
  });
}

function freezeDb(database) {
  transitionWriterAuthority(database, { to: "FROZEN", expectedEpoch: 1 });
}

function unfreezeDb(database) {
  const current = readWriterAuthority(database);
  assert.equal(current.phase, "FROZEN");
  return transitionWriterAuthority(database, {
    to: "BWH_ACTIVE",
    expectedEpoch: current.epoch,
    receiptRef: "welcome-bonus-frozen-coldstart-test-unfreeze"
  });
}

function grantStatuses(database) {
  return database.prepare(`
    select grant_ref, status
      from platform_portal_registration_welcome_coin_grants
     order by grant_ref
  `).all();
}

function lotCount(database) {
  return database.prepare(`
    select count(*) from platform_coin_lots
     where source_type = 'portal_registration_welcome_bonus'
  `).pluck().get();
}

// Production shape: 32 grants, all credited, 32 bonus lots, nothing
// pending or due. The coordinator has nothing to do, yet on an unfixed
// build start() throws welcome_bonus_coordinator_unavailable because the
// fence fires on the very first store call.
test("welcome-bonus coordinator starts under FROZEN with only credited grants", async () => {
  const { database, controlStore, walletStore } = fixture();
  try {
    const seeder = coordinatorFor({ controlStore, walletStore });
    for (let i = 1; i <= 3; i += 1) {
      makeAccount(controlStore, `acct_${i}`);
      enqueueGrant(controlStore, {
        grantRef: `grant_credited_${i}`, accountId: `acct_${i}`,
        now: NOW, expiresAt: EXPIRES
      });
    }
    const seeded = await seeder.runOnce();
    assert.equal(seeded.claimed, 3);
    assert.equal(seeded.credited, 3);
    await seeder.stop();

    freezeDb(database);
    // The store fence itself is untouched: direct store calls still refuse.
    assert.equal(
      codeOf(() => controlStore.expireDuePortalRegistrationWelcomeCoinGrants({ now: NOW })),
      "writer_authority_not_bwh"
    );
    assert.equal(
      codeOf(() => controlStore.claimNextPortalRegistrationWelcomeCoinGrant({ now: NOW, leaseMs: 30_000 })),
      "writer_authority_not_bwh"
    );

    const beforeGrants = grantStatuses(database);
    const beforeLots = lotCount(database);
    assert.deepEqual(beforeGrants.map((row) => row.status), ["credited", "credited", "credited"]);

    // Cold start: a fresh coordinator against the frozen database.
    const coordinator = coordinatorFor({ controlStore, walletStore });
    const summary = await coordinator.start();
    assert.deepEqual(summary, {
      expired: 0,
      expiredLots: 0,
      claimed: 0,
      credited: 0,
      deferred: 0,
      reconciliationRequired: 0
    });
    assert.equal(coordinator.getStatus().lifecycle, "running");
    assert.deepEqual(grantStatuses(database), beforeGrants);
    assert.equal(lotCount(database), beforeLots);
    assert.equal(readWriterAuthority(database).phase, "FROZEN");
    await coordinator.stop();
  } finally {
    closeFixture({ database, controlStore, walletStore });
  }
});

// Actionable work is pending (one claimable grant, one expired grant), so
// the pass has real work to defer — start still succeeds and writes nothing.
test("welcome-bonus coordinator starts under FROZEN with actionable work pending", async () => {
  const { database, controlStore, walletStore } = fixture();
  try {
    makeAccount(controlStore, "acct_1");
    makeAccount(controlStore, "acct_2");
    enqueueGrant(controlStore, {
      grantRef: "grant_claimable", accountId: "acct_1", now: NOW, expiresAt: EXPIRES
    });
    enqueueGrant(controlStore, {
      grantRef: "grant_expired", accountId: "acct_2", now: OLD_NOW, expiresAt: OLD_EXPIRES
    });

    freezeDb(database);
    const beforeGrants = grantStatuses(database);

    const coordinator = coordinatorFor({ controlStore, walletStore });
    const summary = await coordinator.start();
    assert.deepEqual(summary, {
      expired: 0,
      expiredLots: 0,
      claimed: 0,
      credited: 0,
      deferred: 0,
      reconciliationRequired: 0
    });
    assert.equal(coordinator.getStatus().lifecycle, "running");
    assert.deepEqual(grantStatuses(database), beforeGrants);
    assert.equal(lotCount(database), 0);
    assert.equal(readWriterAuthority(database).phase, "FROZEN");
    await coordinator.stop();
  } finally {
    closeFixture({ database, controlStore, walletStore });
  }
});

// Deferred work resumes after T5 unfreeze with no restart: the same
// coordinator instance processes the pending grant on the next pass.
test("welcome-bonus coordinator resumes after unfreeze without restart", async () => {
  const { database, controlStore, walletStore } = fixture();
  try {
    makeAccount(controlStore, "acct_1");
    makeAccount(controlStore, "acct_2");
    enqueueGrant(controlStore, {
      grantRef: "grant_claimable", accountId: "acct_1", now: NOW, expiresAt: EXPIRES
    });
    enqueueGrant(controlStore, {
      grantRef: "grant_expired", accountId: "acct_2", now: OLD_NOW, expiresAt: OLD_EXPIRES
    });

    freezeDb(database);
    const coordinator = coordinatorFor({ controlStore, walletStore });
    const frozenSummary = await coordinator.start();
    assert.equal(frozenSummary.claimed, 0);
    assert.equal(frozenSummary.expired, 0);

    const active = unfreezeDb(database);
    assert.equal(active.phase, "BWH_ACTIVE");

    const resumed = await coordinator.runOnce();
    assert.equal(resumed.expired, 1);
    assert.equal(resumed.claimed, 1);
    assert.equal(resumed.credited, 1);
    assert.equal(resumed.reconciliationRequired, 0);
    assert.equal(coordinator.getStatus().lifecycle, "running");
    assert.deepEqual(
      grantStatuses(database).map((row) => `${row.grant_ref}:${row.status}`),
      ["grant_claimable:credited", "grant_expired:expired"]
    );
    assert.equal(lotCount(database), 1);
    await coordinator.stop();
  } finally {
    closeFixture({ database, controlStore, walletStore });
  }
});
