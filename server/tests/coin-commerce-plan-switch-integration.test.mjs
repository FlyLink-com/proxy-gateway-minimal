import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  COIN_COMMERCE_PRODUCTION_OFFERS
} from "../../shared/domain/commerce/coin-commerce-production-catalog.mjs";
import {
  createCoinCommerceCoordinator
} from "../services/platform/coin-commerce-coordinator.mjs";
import {
  applyCoinCommerceMigrations,
  COIN_COMMERCE_MIGRATIONS,
  REQUIRED_COIN_COMMERCE_MIGRATION_ID
} from "../services/platform/coin-commerce-migrations.mjs";
import {
  createSqliteCoinCommerceStore
} from "../services/platform/coin-commerce-store.mjs";
import {
  createCoinCommerceProductionSubscriptionFulfillment
} from "../services/platform/coin-commerce-production-subscription-fulfillment.mjs";
import { createRuntimeState } from "../state.mjs";
import { buildSourceValidationTestEnvironment } from "../../scripts/source-validation-test-runner.mjs";
import {
  PLAN_SWITCH_ERROR,
  computeSwitchCharge
} from "../services/platform/coin-commerce-plan-switch-policy.mjs";
import {
  applyPlanSwitchMigrations,
  PLAN_SWITCH_MIGRATIONS,
  REQUIRED_PLAN_SWITCH_MIGRATION_ID
} from "../services/platform/coin-commerce-plan-switch-migrations.mjs";
import {
  applyDueScheduledPlanSwitches,
  createPlanSwitchReader,
  planSwitchDueCommandRef
} from "../services/platform/coin-commerce-plan-switch-runtime.mjs";
import {
  createSqliteSubscriptionControlStore
} from "../services/platform/subscription-control-db.mjs";
import {
  applyCoinWalletMigrations,
  COIN_WALLET_MIGRATIONS,
  REQUIRED_COIN_WALLET_MIGRATION_ID
} from "../services/platform/coin-wallet-migrations.mjs";
import { usageCycleForBinding } from "../../shared/domain/billing/usage-billing-cycle.mjs";
import { createSubscriptionCore } from "../services/subscriptions/core.mjs";
import { createSqliteSubscriptionStore } from "../services/subscriptions/repository.mjs";
import { hashSubscriptionToken } from "../services/subscriptions/tokens.mjs";
import { createPlanSwitchCaptureParticipant } from "../services/platform/coin-commerce-plan-switch-capture.mjs";
import { readFullMeteringPlanSwitchProof } from "../../scripts/lib/full-metering-plan-switch-proof.mjs";
import { readFullMeteringBindings } from "../../scripts/lib/traffic-vless-recovery-baseline.mjs";
import { runFullMeteringCollection } from "../../scripts/lib/full-metering-collection.mjs";
import { LOCAL_METERING_SCOPE, fullMeteringChannels } from "../../scripts/lib/full-metering-scope.mjs";
import { createFullMeteringSampleWriter } from "../../scripts/lib/full-metering-sample-writer.mjs";
import { readFullMeteringJournal } from "../../scripts/lib/full-metering-journal.mjs";

const REPOSITORY_ROOT = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const DAY_MS = 86_400_000;
const CLOCK = "2026-08-01T00:00:00.000Z";
const VALID_FROM = "2026-07-17T00:00:00.000Z";
const VALID_UNTIL = "2026-08-16T00:00:00.000Z";
const REMAINING_MS = Date.parse(VALID_UNTIL) - Date.parse(CLOCK);
const GIB = 1024 ** 3;
const BASIC = COIN_COMMERCE_PRODUCTION_OFFERS[0];
const PLUS = COIN_COMMERCE_PRODUCTION_OFFERS[1];
const YEARLY = COIN_COMMERCE_PRODUCTION_OFFERS[2];

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function removeTempDir(dir) {
  let lastError;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      lastError = error;
      if (!["EPERM", "EBUSY", "ENOTEMPTY"].includes(error?.code)) throw error;
      sleepMs(100);
    }
  }
  if (process.platform === "win32" && ["EPERM", "EBUSY"].includes(lastError?.code)) {
    return;
  }
  throw lastError;
}

function fixedClockDatabase(database, clock) {
  return new Proxy(database, {
    get(target, property) {
      if (property === "inTransaction") return target.inTransaction;
      if (property === "prepare") {
        return (sql) => {
          if (/select\s+strftime\('%Y-%m-%dT%H:%M:%fZ',\s*'now'\)/i.test(sql)) {
            return { pluck: () => ({ get: () => clock.value }) };
          }
          return target.prepare(sql);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
}

function safeIssuedRef(prefix, value) {
  return `${prefix}ref_${createHash("sha256").update(String(value)).digest("hex").slice(0, 16)}`;
}

function sampleProxyConfig() {
  return {
    servers: [{
      id: "node_sg",
      name: "vultr-singapore",
      region: "Singapore",
      host: "203.0.113.10",
      port: 18388,
      method: "aes-256-gcm",
      password: "synthetic-shared-secret"
    }],
    pingHosts: [],
    nginx: {}
  };
}

function openHarness({
  planSwitchEnabled = true,
  authorityEnabled = false,
  plan = PLUS.offerVersionRef,
  trafficGb = 100,
  validFrom = VALID_FROM,
  validUntil = VALID_UNTIL
} = {}) {
  const directory = mkdtempSync(join(tmpdir(), "plan-switch-integration-"));
  const controlDbPath = join(directory, "control.sqlite");
  const runtimeDbPath = join(directory, "runtime.sqlite");
  const clock = { value: CLOCK };
  const accountId = "acct_plan_switch";
  const requestRef = "pareq_plan_switch";
  const entitlementRef = "ent_plan_switch";
  const tenantId = "tenant_plan_switch";
  const artifactId = "artifact_plan_switch";
  let controlStore = createSqliteSubscriptionControlStore({ dbPath: controlDbPath });
  const database = new Database(controlDbPath);
  database.pragma("foreign_keys = ON");
  database.pragma("busy_timeout = 2000");
  const nowFn = () => new Date(clock.value);
  applyCoinWalletMigrations({
    database,
    expectedMigrationId: REQUIRED_COIN_WALLET_MIGRATION_ID,
    expectedDdlChecksum: COIN_WALLET_MIGRATIONS[0].ddlChecksum,
    nowFn
  });
  applyCoinCommerceMigrations({
    database,
    expectedMigrationId: REQUIRED_COIN_COMMERCE_MIGRATION_ID,
    expectedDdlChecksum: COIN_COMMERCE_MIGRATIONS[0].ddlChecksum,
    nowFn
  });
  applyPlanSwitchMigrations({
    database,
    expectedMigrationId: REQUIRED_PLAN_SWITCH_MIGRATION_ID,
    expectedDdlChecksum: PLAN_SWITCH_MIGRATIONS[0].ddlChecksum,
    nowFn
  });
  controlStore.createAccount({
    id: accountId,
    ownerRef: "owner_plan_switch",
    status: "active",
    createdAt: CLOCK,
    updatedAt: CLOCK
  });
  controlStore.createEntitlement({
    id: entitlementRef,
    accountId,
    plan,
    status: "active",
    validFrom,
    validUntil,
    maxArtifacts: 1,
    maxDevices: 2,
    trafficLimitBytes: trafficGb * GIB,
    createdAt: CLOCK,
    updatedAt: CLOCK
  });
  controlStore.createIssuanceRequest({
    id: requestRef,
    accountId,
    entitlementId: entitlementRef,
    approvalRef: "approval_plan_switch",
    status: "issued",
    quantity: 1,
    nodeId: "channel-vultr-a-tuic",
    purpose: "portal_access_request",
    requestedByRef: "operator_plan_switch",
    createdAt: CLOCK,
    updatedAt: CLOCK
  });
  controlStore.linkIssuedSubscription({
    id: "link_plan_switch",
    requestId: requestRef,
    tenantRef: safeIssuedRef("tenant", tenantId),
    artifactRef: safeIssuedRef("artifact", artifactId),
    status: "active",
    createdAt: CLOCK,
    updatedAt: CLOCK
  });
  const runtimeStore = createSqliteSubscriptionStore({ dbPath: runtimeDbPath });
  const runtimeCore = createSubscriptionCore({
    store: runtimeStore,
    proxyConfig: sampleProxyConfig(),
    publicSubscriptionBaseUrl: "https://gateway.example.test",
    nowFn,
    tokenFactory() {
      const rawToken = "pgsub_synthetic_plan_switch_token";
      return {
        rawToken,
        tokenHash: hashSubscriptionToken(rawToken),
        tokenPrefix: rawToken.slice(0, 14)
      };
    },
    artifactSecretFactory: () => "synthetic_plan_switch_artifact",
    idFactory: () => tenantId,
    artifactIdFactory: () => artifactId
  });
  runtimeCore.createTenant({
    displayName: "Synthetic Plan Switch",
    nodeId: "vultr-singapore",
    expiresAt: validUntil,
    note: ""
  });
  runtimeCore.createSubscriptionArtifact(tenantId);
  controlStore.upsertPortalAccessRequest({
    id: requestRef,
    portalUserRef: accountId,
    plan: "monthly",
    clientTarget: "clash",
    durationDays: 30,
    quantity: 1,
    status: "delivered",
    nextAction: "user_can_use_access",
    noteProvided: false,
    priorTrialState: "not_applicable",
    submittedAt: validFrom,
    updatedAt: CLOCK,
    reviewedAt: CLOCK,
    reviewedByRef: "operator_plan_switch",
    expiresAt: validUntil,
    validUntil,
    entitlementRef,
    accessGrantRef: "grant_plan_switch",
    tenantId,
    artifactId,
    edgeChannelRef: "channel-vultr-a-tuic",
    edgeCredentialRef: "edgecred_plan_switch",
    edgeMaterialDigest: "sha256:synthetic_plan_switch"
  });
  const fulfillment = createCoinCommerceProductionSubscriptionFulfillment({
    controlStore,
    runtimeCore,
    accountActivationReader: () => true,
    nowFn,
    ...(planSwitchEnabled ? { planSwitchEnabled: true } : {})
  });
  const store = createSqliteCoinCommerceStore({
    database: fixedClockDatabase(database, clock),
    commerceRefFactory: (() => {
      const counts = new Map();
      return (kind) => {
        const count = (counts.get(kind) ?? 0) + 1;
        counts.set(kind, count);
        return `${kind}_${count}`;
      };
    })(),
    discountReader: () => 0,
    purchaseEligibilityReader: fulfillment.purchaseEligibilityReader,
    storefrontEligibilityReader: fulfillment.storefrontEligibilityReader,
    ...(planSwitchEnabled
      ? {
        planSwitchEnabled: true,
        planSwitchReader: createPlanSwitchReader({
          controlStore,
          authorityEnabled
        }),
        planSwitchApplyDue: (nowIso) => applyDueScheduledPlanSwitches({
          controlStore,
          execute: fulfillment.fulfillmentHandler.execute,
          nowIso
        })
      }
      : {})
  });
  store.bootstrapPublishedOffers(COIN_COMMERCE_PRODUCTION_OFFERS);
  store.walletStore.creditCoins({
    accountId,
    coinType: "paid_coins",
    amountUnits: 500,
    availability: "available",
    sourceType: "synthetic_seed",
    sourceRef: "source_plan_switch",
    sourceDigest: "a".repeat(64),
    policyRef: null,
    policyVersion: null,
    expiresAt: null,
    operation: {
      actorScope: "system:plan-switch-test",
      idempotencyKey: "credit_plan_switch",
      actorType: "system",
      actorRef: "plan_switch_test"
    }
  });
  const coordinator = createCoinCommerceCoordinator({
    store,
    fulfillmentHandler: fulfillment.fulfillmentHandler,
    nowFn,
    scheduleFn: () => 0,
    clearScheduleFn: () => {}
  });
  return {
    accountId,
    entitlementRef,
    clock,
    database,
    runtimeDbPath,
    controlStore,
    runtimeCore,
    store,
    fulfillment,
    coordinator,
    reopenFulfillment() {
      // Fresh connections model restart: recovery must use durable rows/effects,
      // not the original handler's memory or the first execution's result.
      const reopenedControl = createSqliteSubscriptionControlStore({ dbPath: controlDbPath, initializeSchema: false });
      const reopenedRuntimeStore = createSqliteSubscriptionStore({ dbPath: runtimeDbPath });
      const reopenedRuntime = createSubscriptionCore({ store: reopenedRuntimeStore,
        proxyConfig: sampleProxyConfig(), publicSubscriptionBaseUrl: "https://gateway.example.test", nowFn });
      const reopened = createCoinCommerceProductionSubscriptionFulfillment({
        controlStore: reopenedControl, runtimeCore: reopenedRuntime,
        accountActivationReader: () => true, planSwitchEnabled: true, nowFn
      });
      return { controlStore: reopenedControl, runtimeCore: reopenedRuntime, ...reopened,
        close() { reopenedControl.close(); reopenedRuntimeStore.close(); } };
    },
    quote(offerRef) {
      return store.createCheckoutQuote({ accountId, offerRef });
    },
    confirm(quote, key) {
      return store.confirmOrder({
        accountId,
        quoteRef: quote.quoteRef,
        operation: {
          actorScope: `portal:${accountId}`,
          idempotencyKey: key,
          actorType: "portal_user",
          actorRef: accountId
        }
      });
    },
    async deliver() {
      clock.value = new Date(Date.parse(clock.value) + 4_000).toISOString();
      return coordinator.runOnce();
    },
    entitlement() {
      return controlStore.getEntitlement(entitlementRef);
    },
    scheduledRows() {
      return database.prepare(`
        select * from platform_scheduled_plan_switches order by switch_ref
      `).all();
    },
    close() {
      try { store.close(); } catch { /* close the owned stores next */ }
      try { controlStore.close(); } catch { /* temp directory cleanup follows */ }
      try { runtimeStore.close(); } catch { /* temp directory cleanup follows */ }
      try { database.close(); } catch { /* temp directory cleanup follows */ }
      removeTempDir(directory);
    }
  };
}

function expectCommerceCode(action, code) {
  assert.throws(action, (error) => {
    assert.equal(error?.code, code);
    return true;
  });
}

for (const kind of ["upgrade_inplace", "upgrade_restart", "renewal", "downgrade_scheduled"]) {
  test(`real commerce ${kind} evidence resumes the three-channel collector without a historical debit`, async () => {
    const h = openHarness({ plan: kind.startsWith("upgrade") ? BASIC.offerVersionRef : PLUS.offerVersionRef,
      trafficGb: kind.startsWith("upgrade") ? 50 : 100 });
    const directory = mkdtempSync(join(tmpdir(), "commerce-metering-e2e-"));
    try {
      const channels = fullMeteringChannels(LOCAL_METERING_SCOPE);
      const request = h.controlStore.getPortalAccessRequest("pareq_plan_switch");
      h.controlStore.upsertPortalAccessRequest({ ...request, edgeCredentials: channels.map((channel, i) => ({
        edgeChannelRef: channel.channelRef, edgeCredentialRef: `edgecred_plan_switch_${i}`, edgeMaterialDigest: `sha256:synthetic_plan_${i}`
      })) });
      const databaseIdentityDigest = "d".repeat(64), context = { databaseIdentityDigest, scopeDigest: "e".repeat(64), meteringScope: LOCAL_METERING_SCOPE };
      const activationId = "synthetic-commerce-plan-switch";
      const readBindings = () => readFullMeteringBindings({ db: h.database, databaseIdentityDigest,
        channelRefs: channels.map(channel => channel.channelRef), now: h.clock.value });
      const readInventory = () => h.database.transaction(readBindings)();
      let value = 1000;
      const options = { directory: join(directory, "journal"), context, activationId, meteringScope: LOCAL_METERING_SCOPE,
        nowFn: () => h.clock.value, readInventory,
        readSources: async inventory => channels.map(channel => ({ ...channel, generation: "f".repeat(64), observedAt: h.clock.value,
          observations: inventory.entries.filter(entry => entry.channelRef === channel.channelRef).map(entry => ({
            edgeCredentialRef: entry.edgeCredentialRef, uploadBytes: value, downloadBytes: value,
            ...(channel.mode === "connections" ? { connectionId: `connection-${entry.edgeCredentialRef}` } : {})
          })) })),
        readPlanSwitchProof: input => h.database.transaction(() => readFullMeteringPlanSwitchProof({ ...input, db: h.database }))(),
        applySamples: createFullMeteringSampleWriter({ database: h.database,
          controlStore: createSqliteSubscriptionControlStore({ database: h.database, initializeSchema: false }),
          readBindings, meteringScope: LOCAL_METERING_SCOPE, activationId }) };
      h.clock.value = new Date(Date.parse(CLOCK) - 2000).toISOString();
      await runFullMeteringCollection({ ...options, mode: "initialize" });
      h.clock.value = new Date(Date.parse(CLOCK) - 1000).toISOString(); value += 3;
      assert.equal((await runFullMeteringCollection({ ...options, mode: "collect" })).recordedBytes, 18);
      h.clock.value = CLOCK;
      const target = kind === "upgrade_restart" ? YEARLY : kind === "downgrade_scheduled" ? BASIC : PLUS;
      const quote = h.quote(target.offerRef), order = h.confirm(quote, `metering_${kind}`);
      await h.deliver();
      if (kind === "downgrade_scheduled") {
        assert.equal(h.scheduledRows()[0].status, "scheduled");
        h.clock.value = VALID_UNTIL;
        await h.coordinator.runOnce();
        assert.equal(h.scheduledRows()[0].status, "applied");
      }
      assert.equal(h.store.getOrder({ accountId: h.accountId, orderRef: order.orderRef }).paymentStatus, "captured");
      value += 9000;
      const result = await runFullMeteringCollection({ ...options, mode: "collect" });
      assert.equal(result.recordedBytes, 0); assert.equal(result.planSwitchContinuation.identityCount, 3);
      assert.equal(result.planSwitchContinuation.unassignedBytes, null);
      assert.equal(h.database.prepare("select sum(total_bytes) from platform_usage_samples").pluck().get(), 18);
      const coins = h.database.prepare("select count(*) from platform_coin_holds").pluck().get();
      h.clock.value = new Date(Date.parse(h.clock.value) + 1000).toISOString(); value += 3;
      assert.equal((await runFullMeteringCollection({ ...options, mode: "collect" })).recordedBytes, 18);
      assert.equal(h.database.prepare("select sum(total_bytes) from platform_usage_samples").pluck().get(), 36);
      assert.equal(h.database.prepare("select count(*) from platform_coin_holds").pluck().get(), coins);
    } finally { h.close(); removeTempDir(directory); }
  });
}

// Real commerce/SQLite state with synthetic, non-clearing runtime observations.
// The peer remains eligible while the paid subscription crosses expiry; this
// catches a retained identity blocking the shared collector or debiting its gap.
function openExpiryMeteringFixture(h) {
  const directory = mkdtempSync(join(tmpdir(), "commerce-metering-expiry-"));
  const channels = fullMeteringChannels(LOCAL_METERING_SCOPE);
  const request = h.controlStore.getPortalAccessRequest("pareq_plan_switch");
  const credentials = prefix => channels.map((channel, i) => ({
    edgeChannelRef: channel.channelRef, edgeCredentialRef: `edgecred_${prefix}_${i}`,
    edgeMaterialDigest: `sha256:synthetic_${prefix}_${i}`
  }));
  h.controlStore.upsertPortalAccessRequest({ ...request, edgeCredentials: credentials("plan_switch") });
  const peerAccount = "acct_metering_expiry_peer", peerEntitlement = "ent_metering_expiry_peer";
  const peerRequest = "pareq_metering_expiry_peer", peerUntil = "2026-10-16T00:00:00.000Z";
  const timestamps = { createdAt: CLOCK, updatedAt: CLOCK };
  h.controlStore.createAccount({ id: peerAccount, ownerRef: "owner_metering_expiry_peer", status: "active", ...timestamps });
  // Yearly-cycle anchoring keeps this peer's cycle unchanged across August 16.
  h.controlStore.createEntitlement({ id: peerEntitlement, accountId: peerAccount, plan: YEARLY.offerVersionRef,
    status: "active", validFrom: VALID_FROM, validUntil: peerUntil, trafficLimitBytes: 200 * GIB, ...timestamps });
  h.controlStore.createIssuanceRequest({ id: peerRequest, accountId: peerAccount, entitlementId: peerEntitlement,
    approvalRef: "approval_metering_expiry_peer", status: "issued", quantity: 1, nodeId: channels[2].channelRef,
    purpose: "portal_access_request", requestedByRef: "operator_metering_expiry_peer", ...timestamps });
  h.controlStore.linkIssuedSubscription({ id: "link_metering_expiry_peer", requestId: peerRequest,
    tenantRef: safeIssuedRef("tenant", "tenant_metering_expiry_peer"),
    artifactRef: safeIssuedRef("artifact", "artifact_metering_expiry_peer"), status: "active", ...timestamps });
  h.controlStore.upsertPortalAccessRequest({ ...request, id: peerRequest, portalUserRef: peerAccount,
    plan: "yearly", durationDays: 365, entitlementRef: peerEntitlement, tenantId: "tenant_metering_expiry_peer",
    artifactId: "artifact_metering_expiry_peer", accessGrantRef: "grant_metering_expiry_peer",
    expiresAt: peerUntil, validUntil: peerUntil, edgeChannelRef: channels[2].channelRef,
    edgeCredentialRef: "edgecred_metering_expiry_peer_2", edgeMaterialDigest: "sha256:synthetic_metering_expiry_peer_2",
    edgeCredentials: credentials("metering_expiry_peer") });
  const databaseIdentityDigest = "d".repeat(64);
  const context = { databaseIdentityDigest, scopeDigest: "e".repeat(64), meteringScope: LOCAL_METERING_SCOPE };
  const activationId = "synthetic-commerce-expiry";
  const readBindings = () => readFullMeteringBindings({ db: h.database, databaseIdentityDigest,
    channelRefs: channels.map(channel => channel.channelRef), now: h.clock.value });
  const readInventory = () => h.database.transaction(readBindings)();
  const values = { subject: 1000, peer: 1000 }, proofs = [];
  const options = { directory: join(directory, "journal"), context, activationId, meteringScope: LOCAL_METERING_SCOPE,
    nowFn: () => h.clock.value, readInventory,
    readSources: async inventory => channels.map(channel => ({ ...channel, generation: "f".repeat(64), observedAt: h.clock.value,
      observations: [...inventory.entries, ...inventory.retainedBindings]
        .filter(entry => entry.channelRef === channel.channelRef).map(entry => {
        // A complete source snapshot still includes retained identities. Keep
        // this synthetic connection continuously observable; a closed ID must
        // not be reused merely to make a reactivation fixture pass.
        const value = entry.edgeCredentialRef.startsWith("edgecred_plan_switch_") ? values.subject : values.peer;
        return { edgeCredentialRef: entry.edgeCredentialRef, uploadBytes: value, downloadBytes: value,
          ...(channel.mode === "connections" ? { connectionId: `connection-${entry.edgeCredentialRef}` } : {}) };
      }) })),
    readPlanSwitchProof: input => h.database.transaction(() => {
      const result = readFullMeteringPlanSwitchProof({ ...input, db: h.database });
      proofs.push(result.ok); return result;
    })(),
    applySamples: createFullMeteringSampleWriter({ database: h.database,
      controlStore: createSqliteSubscriptionControlStore({ database: h.database, initializeSchema: false }),
      readBindings, meteringScope: LOCAL_METERING_SCOPE, activationId }) };
  return { values, proofs, readInventory, peerAccount,
    run: mode => runFullMeteringCollection({ ...options, mode }),
    checkpoint: () => readFullMeteringJournal({ directory: options.directory, context }),
    rows: () => h.database.prepare("select * from platform_usage_samples order by id").all(),
    total: accountId => h.database.prepare("select coalesce(sum(total_bytes),0) from platform_usage_samples where account_id=?").pluck().get(accountId),
    close: () => removeTempDir(directory) };
}

for (const retentionFirst of [false, true]) {
  test(`real commerce due downgrade resumes with expiry poll ${retentionFirst ? "before" : "after"} apply and keeps peer accounting`, async () => {
    const h = openHarness(), meter = openExpiryMeteringFixture(h);
    try {
      h.clock.value = new Date(Date.parse(CLOCK) - 2000).toISOString(); await meter.run("initialize");
      h.clock.value = new Date(Date.parse(CLOCK) - 1000).toISOString();
      meter.values.subject += 3; meter.values.peer += 3;
      assert.equal((await meter.run("collect")).recordedBytes, 36);
      h.clock.value = CLOCK;
      const order = h.confirm(h.quote(BASIC.offerRef), `expiry_due_${retentionFirst}`);
      assert.equal((await h.deliver()).commandsDelivered, 1);
      assert.equal(h.scheduledRows()[0].status, "scheduled");
      h.clock.value = new Date(Date.parse(VALID_UNTIL) - 1000).toISOString();
      meter.values.subject += 3; meter.values.peer += 3;
      assert.equal((await meter.run("collect")).recordedBytes, 36);
      assert.equal(meter.total(h.accountId), 36);
      h.clock.value = VALID_UNTIL;
      if (retentionFirst) {
        const expired = await meter.run("collect");
        assert.equal(expired.eligibleCount, 3);
        assert.equal(meter.readInventory().retainedBindings.length, 3);
        assert.ok(meter.checkpoint().sources.every(source => source.counterState.retiredEntries.length === 1));
      }
      h.clock.value = new Date(Date.parse(VALID_UNTIL) + 1000).toISOString();
      await h.coordinator.runOnce();
      assert.equal(h.scheduledRows()[0].status, "applied");
      assert.equal(h.store.getOrder({ accountId: h.accountId, orderRef: order.orderRef }).paymentStatus, "captured");
      const oldRows = meter.rows(), peerBefore = meter.total(meter.peerAccount);
      meter.values.subject += 9000; meter.values.peer += 3;
      const result = await meter.run("collect");
      assert.ok(meter.proofs.length >= 3 && meter.proofs.every(Boolean));
      assert.equal(result.eligibleCount, 6);
      assert.equal(meter.readInventory().retainedBindings.length, 0);
      assert.equal(result.planSwitchContinuation.identityCount, 3);
      assert.equal(result.planSwitchContinuation.unassignedBytes, null);
      assert.equal(result.recordedBytes, 18);
      assert.equal(meter.total(h.accountId), 36);
      assert.equal(meter.total(meter.peerAccount), peerBefore + 18);
      const resumedById = new Map(meter.rows().map(row => [row.id, row]));
      for (const old of oldRows) assert.deepEqual(resumedById.get(old.id), old);
      for (const source of meter.checkpoint().sources) {
        const subject = source.counterState.entries.find(entry => entry.edgeCredentialRef.startsWith("edgecred_plan_switch_"));
        assert.deepEqual(subject.usage, { uploadBytes: 6, downloadBytes: 6 });
      }
      h.clock.value = new Date(Date.parse(h.clock.value) + 1000).toISOString();
      meter.values.subject += 3; meter.values.peer += 3;
      assert.equal((await meter.run("collect")).recordedBytes, 36);
      assert.equal(meter.total(h.accountId), 54);
      const settledRows = meter.rows();
      h.clock.value = new Date(Date.parse(h.clock.value) + 1000).toISOString();
      assert.equal((await meter.run("collect")).recordedBytes, 0);
      assert.deepEqual(meter.rows(), settledRows);
      assert.equal(h.database.prepare("select count(*) from platform_coin_holds").pluck().get(), 1);
    } finally { h.close(); meter.close(); }
  });
}

for (const removeProof of [false, true]) {
  test(`real commerce expired same-identity renewal ${removeProof ? "cannot reactivate without durable evidence" : "reactivates without debiting the expired interval"}`, async () => {
    const h = openHarness(), meter = openExpiryMeteringFixture(h);
    try {
      h.clock.value = new Date(Date.parse(VALID_UNTIL) - 2000).toISOString(); await meter.run("initialize");
      h.clock.value = new Date(Date.parse(VALID_UNTIL) - 1000).toISOString();
      meter.values.subject += 3; meter.values.peer += 3;
      assert.equal((await meter.run("collect")).recordedBytes, 36);
      // A pre-expiry paid renewal has a frozen plan-switch quote. Delivery may
      // legitimately happen after the expiry poll; a new post-expiry quote
      // without that provenance remains outside automatic continuation.
      h.confirm(h.quote(PLUS.offerRef), `expired_renewal_${removeProof}`);
      h.clock.value = VALID_UNTIL; await meter.run("collect");
      assert.equal(meter.readInventory().retainedBindings.length, 3);
      const retainedCheckpoint = meter.checkpoint(), oldRows = meter.rows();
      h.clock.value = new Date(Date.parse(VALID_UNTIL) + 1000).toISOString();
      assert.equal((await h.deliver()).commandsDelivered, 1);
      assert.equal(meter.readInventory().entries.length, 6);
      if (removeProof) h.database.prepare(`delete from platform_audit_events
        where entity_ref=? and action='subscription_fulfillment_applied'`).run(h.entitlementRef);
      meter.values.subject += 9000; meter.values.peer += 3;
      if (removeProof) {
        await assert.rejects(meter.run("collect"), error => error.code === "full_metering_plan_switch_unproven");
        assert.deepEqual(meter.proofs, [false]);
        assert.deepEqual(meter.checkpoint(), retainedCheckpoint);
        assert.deepEqual(meter.rows(), oldRows);
      } else {
        const resumed = await meter.run("collect");
        assert.equal(resumed.eligibleCount, 6);
        assert.equal(meter.readInventory().retainedBindings.length, 0);
        assert.equal(resumed.planSwitchContinuation.identityCount, 3);
        assert.ok(meter.proofs.length >= 3 && meter.proofs.every(Boolean));
        assert.equal(resumed.recordedBytes, 18);
        assert.equal(meter.total(h.accountId), 18);
        const resumedById = new Map(meter.rows().map(row => [row.id, row]));
        for (const old of oldRows) assert.deepEqual(resumedById.get(old.id), old);
        h.clock.value = new Date(Date.parse(h.clock.value) + 1000).toISOString();
        meter.values.subject += 3; meter.values.peer += 3;
        assert.equal((await meter.run("collect")).recordedBytes, 36);
        assert.equal(meter.total(h.accountId), 36);
        const settledRows = meter.rows();
        h.clock.value = new Date(Date.parse(h.clock.value) + 1000).toISOString();
        assert.equal((await meter.run("collect")).recordedBytes, 0);
        assert.deepEqual(meter.rows(), settledRows);
      }
    } finally { h.close(); meter.close(); }
  });
}

function confirmHealthyPeerRenewal(h) {
  const accountId = "acct_plan_switch_peer", entitlementId = "ent_plan_switch_peer";
  const requestId = "pareq_plan_switch_peer", tenantId = "tenant_plan_switch_peer";
  const artifactId = "artifact_plan_switch_peer";
  const timestamps = { createdAt: h.clock.value, updatedAt: h.clock.value };
  h.controlStore.createAccount({ id: accountId, ownerRef: "owner_plan_switch_peer", status: "active", ...timestamps });
  h.controlStore.createEntitlement({ id: entitlementId, accountId, plan: BASIC.offerVersionRef, status: "active",
    validFrom: VALID_FROM, validUntil: VALID_UNTIL, maxArtifacts: 1, maxDevices: 2,
    trafficLimitBytes: 50 * GIB, ...timestamps });
  h.controlStore.createIssuanceRequest({ id: requestId, accountId, entitlementId,
    approvalRef: "approval_plan_switch_peer", status: "issued", quantity: 1,
    nodeId: "channel-vultr-a-tuic", purpose: "portal_access_request", requestedByRef: "operator_plan_switch", ...timestamps });
  h.controlStore.linkIssuedSubscription({ id: "link_plan_switch_peer", requestId,
    tenantRef: safeIssuedRef("tenant", tenantId), artifactRef: safeIssuedRef("artifact", artifactId), status: "active", ...timestamps });
  const runtimeStore = createSqliteSubscriptionStore({ dbPath: h.runtimeDbPath });
  try {
    const runtime = createSubscriptionCore({ store: runtimeStore, proxyConfig: sampleProxyConfig(),
      publicSubscriptionBaseUrl: "https://gateway.example.test", nowFn: () => new Date(h.clock.value),
      tokenFactory: () => ({ rawToken: "pgsub_synthetic_peer_token", tokenHash: hashSubscriptionToken("pgsub_synthetic_peer_token"), tokenPrefix: "pgsub_synthetic" }),
      artifactSecretFactory: () => "synthetic_peer_artifact", idFactory: () => tenantId, artifactIdFactory: () => artifactId });
    runtime.createTenant({ displayName: "Synthetic Peer", nodeId: "vultr-singapore", expiresAt: VALID_UNTIL, note: "" });
    runtime.createSubscriptionArtifact(tenantId);
  } finally { runtimeStore.close(); }
  h.controlStore.upsertPortalAccessRequest({ id: requestId, portalUserRef: accountId, plan: "monthly", clientTarget: "clash",
    durationDays: 30, quantity: 1, status: "delivered", nextAction: "user_can_use_access", noteProvided: false,
    priorTrialState: "not_applicable", submittedAt: VALID_FROM, updatedAt: h.clock.value, reviewedAt: h.clock.value,
    reviewedByRef: "operator_plan_switch", expiresAt: VALID_UNTIL, validUntil: VALID_UNTIL, entitlementRef: entitlementId,
    accessGrantRef: "grant_plan_switch_peer", tenantId, artifactId, edgeChannelRef: "channel-vultr-a-tuic",
    edgeCredentialRef: "edgecred_plan_switch_peer", edgeMaterialDigest: "sha256:synthetic_plan_switch_peer" });
  h.store.walletStore.creditCoins({ accountId, coinType: "paid_coins", amountUnits: 500, availability: "available",
    sourceType: "synthetic_seed", sourceRef: "source_plan_switch_peer", sourceDigest: "b".repeat(64), policyRef: null,
    policyVersion: null, expiresAt: null, operation: { actorScope: "system:plan-switch-test", idempotencyKey: "peer_seed",
      actorType: "system", actorRef: "plan_switch_test" } });
  const quote = h.store.createCheckoutQuote({ accountId, offerRef: BASIC.offerRef });
  const operation = { actorScope: `portal:${accountId}`, idempotencyKey: "peer_renewal", actorType: "portal_user", actorRef: accountId };
  const order = h.store.confirmOrder({ accountId, quoteRef: quote.quoteRef, operation });
  return { accountId, entitlementId, tenantId, quote, order,
    replay: () => h.store.confirmOrder({ accountId, quoteRef: quote.quoteRef, operation }) };
}

test("confirmed pending-credit renewal wins when its cancel window crosses the due boundary", async () => {
  const h = openHarness();
  try {
    h.confirm(h.quote(BASIC.offerRef), "boundary_schedule");
    await h.deliver();
    h.clock.value = new Date(Date.parse(VALID_UNTIL) - 2000).toISOString();
    const quote = h.quote(PLUS.offerRef);
    assert.equal(quote.amountUnits, 10);
    const renewal = h.confirm(quote, "boundary_renewal");
    assert.equal(renewal.paymentStatus, "held");
    await h.deliver();
    assert.equal(h.store.getOrder({ accountId: h.accountId, orderRef: renewal.orderRef }).paymentStatus, "captured");
    assert.equal(h.scheduledRows()[0].status, "superseded");
    assert.equal(h.entitlement().plan, PLUS.offerVersionRef);
    const target = new Date(Date.parse(h.clock.value) + 30 * DAY_MS).toISOString();
    assert.equal(h.entitlement().validUntil, target);
    assert.equal(h.runtimeCore.getTenant("tenant_plan_switch").expiresAt, target);
    assert.deepEqual(h.database.prepare("select status from platform_coin_commerce_fulfillment_commands order by created_at").all(),
      [{ status: "delivered" }, { status: "delivered" }]);
    assert.deepEqual(h.database.prepare("select status, amount_units from platform_coin_holds order by created_at").all(),
      [{ status: "captured", amount_units: 20 }, { status: "captured", amount_units: 10 }]);
    await h.coordinator.runOnce();
    assert.equal(h.entitlement().validUntil, target);
    assert.equal(h.confirm(quote, "boundary_renewal").paymentStatus, "captured");
    assert.equal(h.database.prepare("select count(*) from platform_coin_holds").pluck().get(), 2);
  } finally { h.close(); }
});

test("unconfirmed credit quotes do not block the due downgrade", async () => {
  const h = openHarness();
  try {
    h.confirm(h.quote(BASIC.offerRef), "quote_only_schedule");
    await h.deliver();
    h.clock.value = new Date(Date.parse(VALID_UNTIL) - 2000).toISOString();
    const quote = h.quote(PLUS.offerRef);
    h.clock.value = VALID_UNTIL;
    await h.coordinator.runOnce();
    assert.equal(h.scheduledRows()[0].status, "applied");
    assert.equal(h.entitlement().plan, BASIC.offerVersionRef);
    assert.throws(() => h.confirm(quote, "too_late_consumer"));
    assert.equal(h.database.prepare("select count(*) from platform_coin_holds").pluck().get(), 1);
  } finally { h.close(); }
});

test("cancelled credit renewal releases due reservation during the crossing cancel window", async () => {
  const h = openHarness();
  try {
    h.confirm(h.quote(BASIC.offerRef), "cancel_schedule");
    await h.deliver();
    h.clock.value = new Date(Date.parse(VALID_UNTIL) - 2000).toISOString();
    const renewal = h.confirm(h.quote(PLUS.offerRef), "cancel_consumer");
    h.clock.value = VALID_UNTIL;
    await h.coordinator.runOnce();
    assert.equal(h.scheduledRows()[0].status, "scheduled");
    expectCommerceCode(() => h.fulfillment.fulfillmentHandler.execute({
      commandRef: planSwitchDueCommandRef(h.scheduledRows()[0].switch_ref),
      orderRef: h.scheduledRows()[0].switch_ref, accountId: h.accountId,
      offerVersionRef: BASIC.offerVersionRef, delivery: { ...BASIC.delivery }
    }), "coin_commerce_fulfillment_retryable");
    const cancel = { accountId: h.accountId, orderRef: renewal.orderRef, operation: {
      actorScope: `portal:${h.accountId}`, idempotencyKey: "cancel_credit_consumer",
      actorType: "portal_user", actorRef: h.accountId
    } };
    assert.equal(h.store.cancelOrder(cancel).paymentStatus, "cancelled");
    assert.equal(h.store.cancelOrder(cancel).paymentStatus, "cancelled");
    await h.coordinator.runOnce();
    assert.equal(h.scheduledRows()[0].status, "applied");
    assert.equal(h.entitlement().plan, BASIC.offerVersionRef);
    assert.deepEqual(h.database.prepare("select status, amount_units from platform_coin_holds order by created_at").all(),
      [{ status: "captured", amount_units: 20 }, { status: "released", amount_units: 10 }]);
  } finally { h.close(); }
});

test("expired credit hold blocks due until recovery durably releases it", async () => {
  const h = openHarness();
  try {
    h.confirm(h.quote(BASIC.offerRef), "expired_schedule");
    await h.deliver();
    h.clock.value = new Date(Date.parse(VALID_UNTIL) - 2000).toISOString();
    const renewal = h.confirm(h.quote(PLUS.offerRef), "expired_consumer");
    h.clock.value = h.database.prepare(`select h.expires_at from platform_coin_holds h
      join platform_coin_commerce_orders o on o.hold_ref = h.hold_ref where o.order_ref = ?`).pluck().get(renewal.orderRef);
    assert.equal(applyDueScheduledPlanSwitches({ controlStore: h.controlStore,
      execute: h.fulfillment.fulfillmentHandler.execute, nowIso: h.clock.value }).applied, 0);
    assert.equal(h.scheduledRows()[0].status, "scheduled");
    h.store.recoverNonTerminalOrders({ limit: 20 });
    assert.equal(h.database.prepare(`select h.status from platform_coin_holds h
      join platform_coin_commerce_orders o on o.hold_ref = h.hold_ref where o.order_ref = ?`).pluck().get(renewal.orderRef), "released");
    await h.coordinator.runOnce();
    assert.equal(h.scheduledRows()[0].status, "applied");
    assert.equal(h.entitlement().plan, BASIC.offerVersionRef);
    assert.equal(h.database.prepare("select sum(amount_units) from platform_coin_holds where status = 'captured'").pluck().get(), 20);
  } finally { h.close(); }
});

test("credit reservation survives capture failure and a captured delivery restart", async () => {
  const h = openHarness();
  try {
    h.confirm(h.quote(BASIC.offerRef), "restart_schedule");
    await h.deliver();
    h.clock.value = new Date(Date.parse(VALID_UNTIL) - 2000).toISOString();
    const renewal = h.confirm(h.quote(PLUS.offerRef), "restart_consumer");
    h.clock.value = new Date(Date.parse(VALID_UNTIL) + 2000).toISOString();
    h.store.claimDueCaptures({ limit: 10 });
    h.database.exec(`create trigger synthetic_credit_capture_failure before insert on platform_coin_commerce_order_events
      when new.event_type = 'payment_captured'
      begin select raise(abort, 'synthetic capture failure'); end;`);
    assert.throws(() => h.store.captureClaimedOrder({ orderRef: renewal.orderRef }));
    assert.equal(h.store.getOrder({ accountId: h.accountId, orderRef: renewal.orderRef }).paymentStatus, "capture_pending");
    const restarted = h.reopenFulfillment();
    try {
      const due = () => applyDueScheduledPlanSwitches({ controlStore: restarted.controlStore,
        execute: restarted.fulfillmentHandler.execute, nowIso: h.clock.value });
      assert.equal(due().applied, 0);
      assert.equal(h.scheduledRows()[0].status, "scheduled");
      h.database.exec("drop trigger synthetic_credit_capture_failure");
      h.store.captureClaimedOrder({ orderRef: renewal.orderRef });
      assert.equal(h.store.getOrder({ accountId: h.accountId, orderRef: renewal.orderRef }).paymentStatus, "captured");
      // Captured but not yet delivered must remain reserved across processes.
      assert.equal(due().applied, 0);
      assert.equal(h.scheduledRows()[0].status, "scheduled");
      assert.equal(restarted.fulfillmentHandler.execute(latestCommand(h)).status, "delivered");
    } finally { restarted.close(); }
    await h.coordinator.runOnce();
    const target = h.entitlement().validUntil;
    assert.equal(h.scheduledRows()[0].status, "superseded");
    assert.equal(h.entitlement().plan, PLUS.offerVersionRef);
    assert.equal(h.database.prepare("select sum(amount_units) from platform_coin_holds where status = 'captured'").pluck().get(), 30);
    await h.coordinator.runOnce();
    assert.equal(h.entitlement().validUntil, target);
  } finally { h.close(); }
});

test("a separate process cannot apply a stale due candidate over confirmed credit", async () => {
  const h = openHarness();
  try {
    h.confirm(h.quote(BASIC.offerRef), "process_schedule");
    await h.deliver();
    // A worker's earlier candidate list does not reserve the right to apply.
    const [candidate] = h.controlStore.listDueScheduledPlanSwitches({ now: VALID_UNTIL });
    h.clock.value = new Date(Date.parse(VALID_UNTIL) - 2000).toISOString();
    h.confirm(h.quote(PLUS.offerRef), "process_consumer");
    const record = {
      commandRef: planSwitchDueCommandRef(candidate.switchRef), orderRef: candidate.switchRef,
      accountId: h.accountId, requestRef: "pareq_plan_switch", entitlementRef: h.entitlementRef,
      issuedLinkRef: "link_plan_switch", tenantRef: safeIssuedRef("tenant", "tenant_plan_switch"),
      artifactRef: safeIssuedRef("artifact", "artifact_plan_switch"), offerVersionRef: BASIC.offerVersionRef,
      portalPlan: "monthly", durationDays: 30, monthlyTrafficGb: 50,
      initialIssuance: false, requireExistingEffect: false, recoveryOnly: false,
      planSwitch: { kind: "apply_due", cancelsSwitchRef: null, switchRef: candidate.switchRef,
        expectedPlan: PLUS.offerVersionRef, expectedValidFrom: VALID_FROM, expectedValidUntil: VALID_UNTIL },
      now: VALID_UNTIL
    };
    const program = `
      import Database from 'better-sqlite3';
      import { createSqliteSubscriptionControlStore } from './server/services/platform/subscription-control-db.mjs';
      const database = new Database(process.argv[1], { timeout: 50 });
      const store = createSqliteSubscriptionControlStore({ database, initializeSchema: false });
      try { store.applyCoinCommerceSubscriptionFulfillment(JSON.parse(process.argv[2])); process.stdout.write('applied'); }
      catch (error) { process.stdout.write(error.code ?? 'unknown'); }
      finally { database.close(); }
    `;
    const runDueWorker = () => execFileSync(process.execPath, ["--input-type=module", "-e", program,
      h.database.name, JSON.stringify(record)], { cwd: REPOSITORY_ROOT, encoding: "utf8", timeout: 10_000 }).trim();
    h.database.transaction(() => {
      assert.equal(runDueWorker(), "SQLITE_BUSY");
    }).immediate();
    assert.equal(runDueWorker(), "coin_commerce_subscription_fulfillment_pending");
    assert.equal(h.scheduledRows()[0].status, "scheduled");
    assert.equal(h.entitlement().plan, PLUS.offerVersionRef);
    await h.deliver();
    assert.equal(h.scheduledRows()[0].status, "superseded");
  } finally { h.close(); }
});

test("due downgrade retains durable retry after control commit and runtime failure", async () => {
  const h = openHarness();
  try {
    h.confirm(h.quote(BASIC.offerRef), "durable_due");
    await h.deliver();
    h.clock.value = VALID_UNTIL;
    const broken = createCoinCommerceProductionSubscriptionFulfillment({
      controlStore: h.controlStore,
      runtimeCore: { ...h.runtimeCore, renewTenant() { throw new Error("synthetic runtime unavailable"); } },
      accountActivationReader: () => true,
      planSwitchEnabled: true,
      nowFn: () => new Date(h.clock.value)
    });
    assert.equal(applyDueScheduledPlanSwitches({ controlStore: h.controlStore,
      execute: broken.fulfillmentHandler.execute, nowIso: h.clock.value }).applied, 0);
    const target = h.entitlement().validUntil;
    assert.equal(h.scheduledRows()[0].status, "applying");
    const restarted = h.reopenFulfillment();
    try {
      assert.equal(applyDueScheduledPlanSwitches({ controlStore: restarted.controlStore,
        execute: restarted.fulfillmentHandler.execute, nowIso: h.clock.value }).applied, 1);
    } finally { restarted.close(); }
    assert.equal(h.scheduledRows()[0].status, "applied");
    assert.equal(h.entitlement().validUntil, target);
    assert.equal(h.runtimeCore.getTenant("tenant_plan_switch").expiresAt, target);
    assert.equal(applyDueScheduledPlanSwitches({ controlStore: h.controlStore,
      execute: h.fulfillment.fulfillmentHandler.execute, nowIso: h.clock.value }).applied, 0);
  } finally { h.close(); }
});

test("two ordinary same-plan renewals both capture and extend cumulatively", async () => {
  const h = openHarness();
  try {
    h.confirm(h.quote(PLUS.offerRef), "renew_one");
    h.confirm(h.quote(PLUS.offerRef), "renew_two");
    await h.deliver();
    assert.equal(h.entitlement().validUntil,
      new Date(Date.parse(VALID_UNTIL) + 60 * DAY_MS).toISOString());
    assert.deepEqual(h.database.prepare("select payment_status from platform_coin_commerce_orders").all(),
      [{ payment_status: "captured" }, { payment_status: "captured" }]);
    assert.deepEqual(h.database.prepare("select status from platform_coin_commerce_fulfillment_commands").all(),
      [{ status: "delivered" }, { status: "delivered" }]);
  } finally { h.close(); }
});

test("annual upgrade crossing its normal cancel window releases the uncaptured hold", async () => {
  const h = openHarness({ plan: BASIC.offerVersionRef, trafficGb: 50,
    validFrom: "2024-01-31T00:00:00.000Z", validUntil: "2024-03-15T00:00:00.000Z" });
  try {
    h.clock.value = "2024-02-28T23:59:58.000Z";
    const quote = h.quote(YEARLY.offerRef);
    const confirmed = h.confirm(quote, "annual_boundary");
    await h.deliver();
    assert.equal(h.database.prepare("select payment_status from platform_coin_commerce_orders").pluck().get(), "cancelled");
    assert.equal(h.database.prepare("select status from platform_coin_holds").pluck().get(), "released");
    assert.equal(h.entitlement().plan, BASIC.offerVersionRef);
    assert.equal(h.database.prepare("select count(*) from platform_coin_commerce_fulfillment_commands").pluck().get(), 0);
    assert.equal(h.store.getOrder({ accountId: h.accountId, orderRef: confirmed.orderRef }).paymentStatus, "cancelled");
    assert.equal(h.confirm(quote, "annual_boundary").paymentStatus, "cancelled");
    assert.equal(h.database.prepare("select actor_ref from platform_coin_commerce_order_events where event_type = 'order_cancelled'").pluck().get(), PLAN_SWITCH_ERROR.CYCLE_MISALIGNED);
    await h.coordinator.runOnce();
    assert.equal(h.database.prepare("select payment_status from platform_coin_commerce_orders").pluck().get(), "cancelled");
  } finally { h.close(); }
});

test("annual confirmed upgrade still captures when the cancel window crosses the one-hour quote cutoff", async () => {
  const h = openHarness({ plan: BASIC.offerVersionRef, trafficGb: 50 });
  try {
    h.clock.value = new Date(Date.parse(VALID_UNTIL) - 3_602_000).toISOString();
    const quote = h.quote(YEARLY.offerRef);
    const order = h.confirm(quote, "annual_confirmed_quote_cutoff");
    const result = await h.deliver();
    assert.equal(result.commandsDelivered, 1);
    assert.equal(h.store.getOrder({ accountId: h.accountId, orderRef: order.orderRef }).paymentStatus, "captured");
    assert.equal(h.entitlement().plan, YEARLY.offerVersionRef);
    assert.equal(h.database.prepare("select amount_units from platform_coin_holds where status = 'captured'").pluck().get(), quote.amountUnits);
    const expectedUntil = new Date(Date.parse(h.clock.value) + 365 * DAY_MS).toISOString();
    assert.equal(h.entitlement().validUntil, expectedUntil);
    assert.equal(h.entitlement().validFrom, VALID_FROM);
    assert.equal(h.runtimeCore.getTenant("tenant_plan_switch").expiresAt, expectedUntil);
    const ledger = h.database.prepare("select * from platform_coin_ledger_entries order by entry_ref").all();
    await h.coordinator.runOnce();
    assert.equal(h.confirm(quote, "annual_confirmed_quote_cutoff").paymentStatus, "captured");
    assert.deepEqual(h.database.prepare("select * from platform_coin_ledger_entries order by entry_ref").all(), ledger);
    assert.equal(h.entitlement().validUntil, expectedUntil);
  } finally { await h.coordinator.stop(); h.close(); }
});

test("annual confirmed upgrade keeps the frozen charge after a longer sub-hour capture delay", async () => {
  const h = openHarness({ plan: BASIC.offerVersionRef, trafficGb: 50 });
  try {
    h.clock.value = new Date(Date.parse(VALID_UNTIL) - 3_602_000).toISOString();
    const quote = h.quote(YEARLY.offerRef);
    const order = h.confirm(quote, "annual_delayed_capture");
    const before = h.entitlement();
    h.clock.value = new Date(Date.parse(VALID_UNTIL) - 60_000).toISOString();
    const result = await h.coordinator.runOnce();
    assert.equal(result.commandsDelivered, 1);
    assert.equal(h.store.getOrder({ accountId: h.accountId, orderRef: order.orderRef }).paymentStatus, "captured");
    assert.equal(h.database.prepare("select amount_units from platform_coin_holds where status = 'captured'").pluck().get(), quote.amountUnits);
    assert.equal(h.entitlement().validFrom, before.validFrom);
    assert.equal(h.entitlement().validUntil, new Date(Date.parse(h.clock.value) + 365 * DAY_MS).toISOString());
    const ledger = h.database.prepare("select * from platform_coin_ledger_entries order by entry_ref").all();
    await h.coordinator.runOnce();
    assert.equal(h.confirm(quote, "annual_delayed_capture").paymentStatus, "captured");
    assert.deepEqual(h.database.prepare("select * from platform_coin_ledger_entries order by entry_ref").all(), ledger);
  } finally { await h.coordinator.stop(); h.close(); }
});

for (const status of ["suspended", "disabled"]) {
  test(`annual ${status} account releases once while another account in the same batch delivers`, async () => {
    const h = openHarness({ plan: BASIC.offerVersionRef, trafficGb: 50 });
    try {
      const peer = confirmHealthyPeerRenewal(h);
      const quote = h.quote(YEARLY.offerRef);
      const annual = h.confirm(quote, `annual_${status}_account`);
      h.database.prepare("update platform_accounts set status = ? where id = ?").run(status, h.accountId);
      const result = await h.deliver();
      assert.equal(result.commandsDelivered, 1);
      assert.equal(h.database.prepare("select payment_status from platform_coin_commerce_orders where order_ref = ?").pluck().get(annual.orderRef), "cancelled");
      assert.equal(h.database.prepare(`select h.status from platform_coin_holds h join platform_coin_commerce_orders o
        on o.hold_ref = h.hold_ref where o.order_ref = ?`).pluck().get(annual.orderRef), "released");
      assert.equal(h.store.getOrder({ accountId: peer.accountId, orderRef: peer.order.orderRef }).paymentStatus, "captured");
      assert.equal(h.runtimeCore.getTenant(peer.tenantId).expiresAt, new Date(Date.parse(VALID_UNTIL) + 30 * DAY_MS).toISOString());
      assert.equal(h.entitlement().plan, BASIC.offerVersionRef);
      assert.equal(h.entitlement().validUntil, VALID_UNTIL);
      assert.equal(h.database.prepare("select count(*) from platform_coin_commerce_fulfillment_commands where order_ref = ?").pluck().get(annual.orderRef), 0);
      const ledger = h.database.prepare("select * from platform_coin_ledger_entries order by entry_ref").all();
      await h.coordinator.runOnce();
      await h.coordinator.runOnce();
      assert.equal(peer.replay().paymentStatus, "captured");
      assert.equal(h.confirm(quote, `annual_${status}_account`).paymentStatus, "cancelled");
      assert.deepEqual(h.database.prepare("select * from platform_coin_ledger_entries order by entry_ref").all(), ledger);
      assert.equal(h.database.prepare("select count(*) from platform_coin_commerce_order_events where order_ref = ? and event_type = 'order_cancelled'").pluck().get(annual.orderRef), 1);
    } finally { await h.coordinator.stop(); h.close(); }
  });
}

for (const drift of ["expired", "entitlement_snapshot", "ownership", "scheduled_switch"]) {
  test(`annual capture regression still rejects ${drift} after confirmation`, async () => {
    const h = openHarness({ plan: drift === "scheduled_switch" ? PLUS.offerVersionRef : BASIC.offerVersionRef });
    try {
      if (drift === "scheduled_switch") { h.confirm(h.quote(BASIC.offerRef), "prepare_downgrade"); await h.deliver(); }
      h.clock.value = new Date(Date.parse(VALID_UNTIL) - 3_602_000).toISOString();
      const quote = h.quote(YEARLY.offerRef);
      const annual = h.confirm(quote, `annual_guard_${drift}`);
      if (drift === "expired") h.clock.value = VALID_UNTIL;
      if (drift === "entitlement_snapshot") h.database.prepare("update platform_entitlements set valid_until = ? where id = ?")
        .run(new Date(Date.parse(VALID_UNTIL) + DAY_MS).toISOString(), h.entitlementRef);
      if (drift === "ownership") {
        h.controlStore.createAccount({ id: "acct_different_owner", ownerRef: "owner_other", status: "active", createdAt: CLOCK, updatedAt: CLOCK });
        h.database.prepare("update platform_entitlements set account_id = 'acct_different_owner' where id = ?").run(h.entitlementRef);
      }
      // Use a permitted lifecycle transition, not an update rejected by the schema guard.
      if (drift === "scheduled_switch") h.database.prepare("update platform_scheduled_plan_switches set status = 'applying' where account_id = ?").run(h.accountId);
      const result = await h.deliver();
      assert.equal(result.commandsDelivered, 0);
      assert.equal(h.database.prepare("select payment_status from platform_coin_commerce_orders where order_ref = ?").pluck().get(annual.orderRef), "cancelled");
      assert.equal(h.database.prepare(`select h.status from platform_coin_holds h join platform_coin_commerce_orders o
        on o.hold_ref = h.hold_ref where o.order_ref = ?`).pluck().get(annual.orderRef), "released");
      assert.equal(h.database.prepare("select count(*) from platform_coin_commerce_fulfillment_commands where order_ref = ?").pluck().get(annual.orderRef), 0);
      assert.notEqual(h.entitlement().plan, YEARLY.offerVersionRef);
    } finally { await h.coordinator.stop(); h.close(); }
  });
}

test("annual participant has no standalone or pre-capture effect capability", () => {
  const h = openHarness({ plan: BASIC.offerVersionRef, trafficGb: 50 });
  try {
    const { orderRef } = h.confirm(h.quote(YEARLY.offerRef), "capability_bound");
    const participant = createPlanSwitchCaptureParticipant(h.database);
    assert.deepEqual(Object.keys(participant).sort(), ["apply", "inspect"]);
    assert.throws(() => participant.inspect(orderRef, CLOCK), /requires_transaction/);
    assert.throws(() => participant.apply(orderRef, CLOCK), /requires_transaction/);
    assert.throws(() => h.database.transaction(() => participant.apply(orderRef, CLOCK)).immediate(), /state_changed/);
    assert.equal(h.entitlement().plan, BASIC.offerVersionRef);
    assert.equal(h.database.prepare("select payment_status from platform_coin_commerce_orders").pluck().get(), "held");
  } finally { h.close(); }
});

test("due runtime success with completion failure survives restart without extending twice", async () => {
  const h = openHarness();
  try {
    h.confirm(h.quote(BASIC.offerRef), "due_completion_failure");
    await h.deliver();
    h.clock.value = VALID_UNTIL;
    const interrupted = createCoinCommerceProductionSubscriptionFulfillment({
      controlStore: { ...h.controlStore, completeScheduledPlanSwitch() { throw new Error("synthetic crash before completion"); } },
      runtimeCore: h.runtimeCore, accountActivationReader: () => true,
      planSwitchEnabled: true, nowFn: () => new Date(h.clock.value)
    });
    assert.equal(applyDueScheduledPlanSwitches({ controlStore: h.controlStore,
      execute: interrupted.fulfillmentHandler.execute, nowIso: h.clock.value }).applied, 0);
    const target = h.entitlement().validUntil;
    assert.equal(h.runtimeCore.getTenant("tenant_plan_switch").expiresAt, target);
    assert.equal(h.scheduledRows()[0].status, "applying");
    expectCommerceCode(() => h.quote(PLUS.offerRef), PLAN_SWITCH_ERROR.APPLICATION_PENDING);
    const restarted = h.reopenFulfillment();
    try {
      assert.equal(applyDueScheduledPlanSwitches({ controlStore: restarted.controlStore,
        execute: restarted.fulfillmentHandler.execute, nowIso: h.clock.value }).applied, 1);
      assert.equal(restarted.runtimeCore.getTenant("tenant_plan_switch").expiresAt, target);
    } finally { restarted.close(); }
    assert.equal(h.entitlement().validUntil, target);
    assert.equal(h.scheduledRows()[0].status, "applied");
  } finally { h.close(); }
});

test("pending downgrade credit is serialized before a second hold", async () => {
  const h = openHarness();
  try {
    h.confirm(h.quote(BASIC.offerRef), "scheduled_for_credit");
    await h.deliver();
    h.confirm(h.quote(PLUS.offerRef), "consume_credit_once");
    expectCommerceCode(() => h.quote(PLUS.offerRef), "offer_unavailable");
    assert.equal(h.database.prepare("select count(*) from platform_coin_holds where status = 'active'").pluck().get(), 1);
    await h.deliver();
    assert.equal(h.scheduledRows()[0].status, "superseded");
    assert.equal(h.entitlement().validUntil, new Date(Date.parse(VALID_UNTIL) + 30 * DAY_MS).toISOString());
  } finally { h.close(); }
});

test("annual capture rolls back Coins outbox and entitlement on either control or final event failure", () => {
  for (const failure of ["control", "after_effect"]) {
    const h = openHarness({ plan: BASIC.offerVersionRef, trafficGb: 50 });
    try {
      h.confirm(h.quote(YEARLY.offerRef), `atomic_${failure}`);
      h.clock.value = new Date(Date.parse(CLOCK) + 4000).toISOString();
      h.database.exec(failure === "control"
        ? `create trigger synthetic_failure before insert on platform_audit_events
           when new.entity_type = 'coin_commerce_subscription_fulfillment'
           begin select raise(abort, 'synthetic control failure'); end;`
        : `create trigger synthetic_failure before insert on platform_coin_commerce_order_events
           when new.event_type = 'payment_captured'
           begin select raise(abort, 'synthetic failure after effect'); end;`);
      assert.throws(() => h.store.claimDueCaptures({ limit: 10 }));
      assert.equal(h.database.prepare("select payment_status from platform_coin_commerce_orders").pluck().get(), "held");
      assert.equal(h.database.prepare("select status from platform_coin_holds").pluck().get(), "active");
      assert.equal(h.entitlement().plan, BASIC.offerVersionRef);
      assert.equal(h.entitlement().validUntil, VALID_UNTIL);
      assert.equal(h.database.prepare("select count(*) from platform_coin_commerce_fulfillment_commands").pluck().get(), 0);
      h.database.exec("drop trigger synthetic_failure");
      const claimed = h.store.claimDueCaptures({ limit: 10 });
      assert.equal(claimed.length, 1);
      assert.equal(h.database.prepare("select payment_status from platform_coin_commerce_orders").pluck().get(), "captured");
      assert.equal(h.entitlement().plan, YEARLY.offerVersionRef);
    } finally { h.close(); }
  }
});

test("annual committed control effect survives runtime failure and cross-boundary restart", () => {
  const h = openHarness({ plan: BASIC.offerVersionRef, trafficGb: 50,
    validFrom: "2024-01-31T00:00:00.000Z", validUntil: "2024-03-15T00:00:00.000Z" });
  try {
    h.clock.value = "2024-02-28T23:59:54.000Z";
    h.confirm(h.quote(YEARLY.offerRef), "annual_restart");
    h.clock.value = "2024-02-28T23:59:58.000Z";
    const [{ orderRef }] = h.store.claimDueCaptures({ limit: 10 });
    const row = h.database.prepare("select * from platform_coin_commerce_fulfillment_commands where order_ref = ?").get(orderRef);
    const command = { commandRef: row.command_ref, orderRef, accountId: h.accountId, ...JSON.parse(row.payload_json) };
    const target = h.entitlement().validUntil;
    const broken = createCoinCommerceProductionSubscriptionFulfillment({
      controlStore: h.controlStore, runtimeCore: { ...h.runtimeCore, renewTenant() { throw new Error("synthetic runtime busy"); } },
      accountActivationReader: () => true, planSwitchEnabled: true, nowFn: () => new Date(h.clock.value)
    });
    assert.throws(() => broken.fulfillmentHandler.execute(command));
    h.clock.value = "2024-02-29T00:00:02.000Z";
    const restarted = h.reopenFulfillment();
    try {
      assert.equal(restarted.fulfillmentHandler.execute(command).status, "delivered");
      assert.equal(restarted.runtimeCore.getTenant("tenant_plan_switch").expiresAt, target);
      assert.equal(restarted.fulfillmentHandler.execute(command).status, "delivered");
    } finally { restarted.close(); }
    assert.equal(h.entitlement().validUntil, target);
    assert.equal(h.entitlement().validFrom, "2024-01-31T00:00:00.000Z");
    assert.equal(h.database.prepare("select count(*) from platform_coin_holds where status = 'captured'").pluck().get(), 1);
    assert.equal(h.database.prepare("select count(*) from platform_audit_events where entity_type = 'coin_commerce_subscription_fulfillment'").pluck().get(), 1);
  } finally { h.close(); }
});

test("monthly card plan switch server integration", { concurrency: false }, async (t) => {
  await t.test("flag off keeps same-plan pricing and rejects a different live plan", () => {
    const harness = openHarness({ planSwitchEnabled: false, plan: BASIC.offerVersionRef, trafficGb: 50 });
    try {
      assert.equal(
        harness.fulfillment.purchaseEligibilityReader({
          accountId: harness.accountId,
          offerVersionRef: PLUS.offerVersionRef
        }),
        false
      );
      const renewal = harness.quote(BASIC.offerRef);
      assert.equal(renewal.amountUnits, BASIC.baseCoinUnits);
      assert.equal(Object.hasOwn(renewal, "planSwitch"), false);
      assert.equal(harness.database.prepare(`
        select count(*) from platform_coin_commerce_plan_switch_quotes
      `).pluck().get(), 0);
      expectCommerceCode(
        () => harness.quote(PLUS.offerRef),
        "offer_unavailable"
      );
    } finally {
      harness.close();
    }
  });

  await t.test("old renewal chains still extend without a switchKind metadata key", () => {
    const harness = openHarness({
      planSwitchEnabled: false,
      plan: BASIC.offerVersionRef,
      trafficGb: 50
    });
    try {
      const first = harness.fulfillment.fulfillmentHandler.execute({
        commandRef: "coincmd_old_chain_1",
        orderRef: "coinord_old_chain_1",
        accountId: harness.accountId,
        offerVersionRef: BASIC.offerVersionRef,
        delivery: { ...BASIC.delivery }
      });
      const second = harness.fulfillment.fulfillmentHandler.execute({
        commandRef: "coincmd_old_chain_2",
        orderRef: "coinord_old_chain_2",
        accountId: harness.accountId,
        offerVersionRef: BASIC.offerVersionRef,
        delivery: { ...BASIC.delivery }
      });
      assert.equal(first.status, "delivered");
      assert.equal(second.status, "delivered");
      assert.equal(
        harness.entitlement().validUntil,
        new Date(Date.parse(VALID_UNTIL) + 60 * DAY_MS).toISOString()
      );
      const metadata = harness.database.prepare(`
        select metadata_json from platform_audit_events
         where action = 'subscription_fulfillment_applied'
      `).all().map((row) => JSON.parse(row.metadata_json));
      assert.equal(metadata.length, 2);
      assert.equal(metadata.every((entry) => !Object.hasOwn(entry, "switchKind")), true);
    } finally {
      harness.close();
    }
  });

  await t.test("in-place upgrade charges the prorated difference and preserves used bytes", async () => {
    const harness = openHarness({ plan: BASIC.offerVersionRef, trafficGb: 50 });
    try {
      harness.controlStore.recordUsageSample({
        id: "usage_plan_switch_1",
        sourceRef: "source_plan_switch",
        channelRef: "channel-vultr-a-tuic",
        edgeCredentialRef: "edgecred_plan_switch",
        accountId: harness.accountId,
        entitlementId: harness.entitlementRef,
        requestId: "pareq_plan_switch",
        observedAt: "2026-07-20T12:00:00.000Z",
        intervalStartedAt: "2026-07-20T11:00:00.000Z",
        intervalEndedAt: "2026-07-20T12:00:00.000Z",
        uploadBytes: 1000,
        downloadBytes: 2000,
        totalBytes: 3000,
        sampleDigest: "digest_plan_switch_1",
        createdAt: "2026-07-20T12:00:01.000Z"
      });
      const before = harness.entitlement();
      const usedBefore = usedBytes(harness, before);
      const expected = computeSwitchCharge({
        kind: "upgrade_inplace",
        fromOfferVersionRef: BASIC.offerVersionRef,
        toOfferVersionRef: PLUS.offerVersionRef,
        remainingMs: REMAINING_MS,
        pendingCreditUnits: 0
      });
      assert.equal(expected.ok, true);
      assert.equal(expected.chargeUnits, 5);
      const quote = harness.quote(PLUS.offerRef);
      assert.equal(quote.amountUnits, expected.chargeUnits);
      assert.equal(quote.planSwitch.kind, "upgrade_inplace");
      assert.equal(quote.planSwitch.chargeUnits, 5);
      assert.equal(quote.planSwitch.creditUnits, 5);
      assert.equal(quote.planSwitch.effectiveAt, null);
      assert.equal(quote.planSwitch.cancelsPendingDowngrade, false);
      const upgradeOrder = harness.confirm(quote, "confirm_upgrade");
      assert.equal(upgradeOrder.planSwitch.kind, "upgrade_inplace");
      assert.equal(upgradeOrder.planSwitch.chargeUnits, 5);
      const summary = await harness.deliver();
      assert.equal(summary.commandsDelivered, 1, JSON.stringify(summary));
      const after = harness.entitlement();
      assert.equal(after.plan, PLUS.offerVersionRef);
      assert.equal(after.validFrom, before.validFrom);
      assert.equal(after.validUntil, before.validUntil);
      assert.equal(after.trafficLimitBytes, 100 * GIB);
      assert.equal(usedBytes(harness, after), usedBefore);
      assert.equal(usedBefore, 3000);
      const metadata = JSON.parse(harness.database.prepare(`
        select metadata_json from platform_audit_events
         where action = 'subscription_fulfillment_applied'
      `).pluck().get());
      assert.equal(metadata.switchKind, "upgrade_inplace");
      const replay = harness.fulfillment.fulfillmentHandler.execute(
        latestCommand(harness)
      );
      assert.equal(replay.status, "delivered");
      assert.equal(harness.entitlement().validUntil, before.validUntil);
      const renewal = harness.quote(PLUS.offerRef);
      assert.equal(renewal.amountUnits, PLUS.baseCoinUnits);
      harness.confirm(renewal, "confirm_renewal_after_upgrade");
      const renewed = await harness.deliver();
      assert.equal(renewed.commandsDelivered, 1, JSON.stringify(renewed));
      assert.equal(harness.entitlement().validFrom, before.validFrom);
      assert.equal(
        harness.entitlement().validUntil,
        new Date(Date.parse(before.validUntil) + 30 * DAY_MS).toISOString()
      );
    } finally {
      harness.close();
    }
  });

  await t.test("yearly upgrade restarts the term, keeps validFrom, and renews from there", async () => {
    const harness = openHarness({ plan: BASIC.offerVersionRef, trafficGb: 50 });
    try {
      const expected = computeSwitchCharge({
        kind: "upgrade_restart",
        fromOfferVersionRef: BASIC.offerVersionRef,
        toOfferVersionRef: YEARLY.offerVersionRef,
        remainingMs: REMAINING_MS,
        pendingCreditUnits: 0
      });
      assert.equal(expected.ok, true);
      assert.equal(expected.chargeUnits, 190);
      const before = harness.entitlement();
      const quote = harness.quote(YEARLY.offerRef);
      assert.equal(quote.amountUnits, 190);
      harness.confirm(quote, "confirm_yearly_upgrade");
      const summary = await harness.deliver();
      assert.equal(summary.commandsDelivered, 1, JSON.stringify(summary));
      const restartedUntil = new Date(Date.parse(CLOCK) + 4_000 + 365 * DAY_MS).toISOString();
      const after = harness.entitlement();
      assert.equal(after.plan, YEARLY.offerVersionRef);
      assert.equal(after.validFrom, before.validFrom);
      assert.equal(after.validUntil, restartedUntil);
      assert.equal(after.trafficLimitBytes, 200 * GIB);
      const metadata = JSON.parse(harness.database.prepare(`
        select metadata_json from platform_audit_events
         where action = 'subscription_fulfillment_applied'
      `).pluck().get());
      assert.equal(metadata.switchKind, "upgrade_restart");
      assert.equal(metadata.validFrom, before.validFrom);
      const renewal = harness.quote(YEARLY.offerRef);
      assert.equal(renewal.amountUnits, YEARLY.baseCoinUnits);
      harness.confirm(renewal, "confirm_yearly_renewal");
      const renewed = await harness.deliver();
      assert.equal(renewed.commandsDelivered, 1, JSON.stringify(renewed));
      assert.equal(harness.entitlement().validFrom, before.validFrom);
      assert.equal(
        harness.entitlement().validUntil,
        new Date(Date.parse(restartedUntil) + 365 * DAY_MS).toISOString()
      );
    } finally {
      harness.close();
    }
  });

  await t.test("cancel inside the window leaves no scheduled downgrade", () => {
    const harness = openHarness();
    try {
      const before = harness.entitlement();
      const quote = harness.quote(BASIC.offerRef);
      assert.equal(quote.amountUnits, BASIC.baseCoinUnits);
      const order = harness.confirm(quote, "confirm_downgrade_cancel");
      const cancelled = harness.store.cancelOrder({
        accountId: harness.accountId,
        orderRef: order.orderRef,
        operation: {
          actorScope: `portal:${harness.accountId}`,
          idempotencyKey: "cancel_downgrade",
          actorType: "portal_user",
          actorRef: harness.accountId
        }
      });
      assert.equal(cancelled.paymentStatus, "cancelled");
      assert.equal(harness.scheduledRows().length, 0);
      const after = harness.entitlement();
      assert.equal(after.plan, PLUS.offerVersionRef);
      assert.equal(after.validFrom, before.validFrom);
      assert.equal(after.validUntil, before.validUntil);
      assert.equal(after.trafficLimitBytes, before.trafficLimitBytes);
      assert.equal(harness.database.prepare(`
        select count(*) from platform_coin_commerce_fulfillment_commands
      `).pluck().get(), 0);
      assert.equal(harness.database.prepare(`
        select count(*) from platform_scheduled_plan_switches
      `).pluck().get(), 0);
    } finally {
      harness.close();
    }
  });

  await t.test("confirm rejects a drifted entitlement snapshot and does not cancel early", async () => {
    const harness = openHarness();
    try {
      const quote = harness.quote(BASIC.offerRef);
      harness.database.prepare(`
        update platform_entitlements set valid_until = ? where id = ?
      `).run("2026-08-20T00:00:00.000Z", harness.entitlementRef);
      expectCommerceCode(
        () => harness.confirm(quote, "confirm_drift"),
        PLAN_SWITCH_ERROR.STATE_CHANGED
      );
      const stable = openHarness();
      try {
        const downgrade = stable.quote(BASIC.offerRef);
        stable.confirm(downgrade, "confirm_downgrade");
        assert.equal((await stable.deliver()).commandsDelivered, 1);
        assert.equal(stable.scheduledRows()[0].status, "scheduled");
        assert.equal(stable.entitlement().plan, PLUS.offerVersionRef);
        const renewal = stable.quote(PLUS.offerRef);
        const expected = computeSwitchCharge({
          kind: "renewal",
          fromOfferVersionRef: PLUS.offerVersionRef,
          toOfferVersionRef: PLUS.offerVersionRef,
          remainingMs: Date.parse(VALID_UNTIL) - Date.parse(stable.clock.value),
          pendingCreditUnits: 20
        });
        assert.equal(renewal.amountUnits, expected.chargeUnits);
        assert.equal(expected.chargeUnits, 10);
        const renewalOrder = stable.confirm(renewal, "confirm_renewal_keeps_downgrade");
        assert.equal(stable.scheduledRows()[0].status, "scheduled");
        assert.equal((await stable.deliver()).commandsDelivered, 1);
        const row = stable.scheduledRows()[0];
        assert.equal(row.status, "superseded");
        assert.equal(row.superseded_by_order_ref, renewalOrder.orderRef);
        assert.equal(stable.entitlement().plan, PLUS.offerVersionRef);
      } finally {
        stable.close();
      }
    } finally {
      harness.close();
    }
  });

  await t.test("a due downgrade applies on the expired-plan path and blocks quotes until then", async () => {
    const harness = openHarness();
    try {
      const quote = harness.quote(BASIC.offerRef);
      harness.confirm(quote, "confirm_due_downgrade");
      assert.equal((await harness.deliver()).commandsDelivered, 1);
      assert.equal(harness.entitlement().plan, PLUS.offerVersionRef);
      harness.clock.value = VALID_UNTIL;
      expectCommerceCode(
        () => harness.quote(BASIC.offerRef),
        PLAN_SWITCH_ERROR.APPLICATION_PENDING
      );
      const applied = await harness.coordinator.runOnce();
      assert.equal(applied.commandsDelivered, 0, JSON.stringify(applied));
      const entitlement = harness.entitlement();
      assert.equal(entitlement.plan, BASIC.offerVersionRef);
      assert.equal(entitlement.validFrom, VALID_UNTIL);
      assert.equal(
        entitlement.validUntil,
        new Date(Date.parse(VALID_UNTIL) + 30 * DAY_MS).toISOString()
      );
      assert.equal(entitlement.trafficLimitBytes, 50 * GIB);
      assert.equal(harness.scheduledRows()[0].status, "applied");
      const appliedUntil = entitlement.validUntil;
      const replay = harness.fulfillment.fulfillmentHandler.execute({
        commandRef: planSwitchDueCommandRef(harness.scheduledRows()[0].switch_ref),
        orderRef: harness.scheduledRows()[0].switch_ref,
        accountId: harness.accountId,
        offerVersionRef: BASIC.offerVersionRef,
        delivery: { ...BASIC.delivery }
      });
      assert.equal(replay.status, "delivered");
      assert.equal(harness.entitlement().validUntil, appliedUntil);
      const again = await harness.coordinator.runOnce();
      assert.equal(again.commandsDelivered, 0, JSON.stringify(again));
      assert.equal(harness.scheduledRows()[0].status, "applied");
      assert.equal(harness.entitlement().validUntil, appliedUntil);
      assert.equal(harness.entitlement().plan, BASIC.offerVersionRef);
    } finally {
      harness.close();
    }
  });

  await t.test("precheck failures and the upgrade window fail closed", () => {
    const authority = openHarness({ authorityEnabled: true, plan: BASIC.offerVersionRef, trafficGb: 50 });
    try {
      expectCommerceCode(
        () => authority.quote(PLUS.offerRef),
        PLAN_SWITCH_ERROR.AUTHORITY_MODE_UNSUPPORTED
      );
    } finally {
      authority.close();
    }
    const walletFirst = openHarness({ plan: BASIC.offerVersionRef, trafficGb: 50 });
    try {
      walletFirst.database.prepare(`
        update platform_accounts set metadata_json = ? where id = ?
      `).run(
        JSON.stringify({ commercialModel: "wallet_first_unique_v1" }),
        walletFirst.accountId
      );
      expectCommerceCode(
        () => walletFirst.quote(PLUS.offerRef),
        PLAN_SWITCH_ERROR.COMMERCE_MODEL_UNSUPPORTED
      );
    } finally {
      walletFirst.close();
    }
    const authorityRow = openHarness({ plan: BASIC.offerVersionRef, trafficGb: 50 });
    try {
      authorityRow.database.exec(`
        create table platform_account_resource_authorities (account_id text)
      `);
      authorityRow.database.prepare(`
        insert into platform_account_resource_authorities (account_id) values (?)
      `).run(authorityRow.accountId);
      expectCommerceCode(
        () => authorityRow.quote(PLUS.offerRef),
        PLAN_SWITCH_ERROR.AUTHORITY_ROW_PRESENT
      );
    } finally {
      authorityRow.close();
    }
    const closing = openHarness({
      plan: BASIC.offerVersionRef,
      trafficGb: 50,
      validFrom: "2026-07-31T23:00:00.000Z",
      validUntil: "2026-08-01T00:30:00.000Z"
    });
    try {
      expectCommerceCode(
        () => closing.quote(PLUS.offerRef),
        PLAN_SWITCH_ERROR.UPGRADE_WINDOW_CLOSED
      );
      const renewal = closing.quote(BASIC.offerRef);
      assert.equal(renewal.amountUnits, BASIC.baseCoinUnits);
    } finally {
      closing.close();
    }
  });

  await t.test("a second plan confirm loses to the existing nonterminal conflict", () => {
    const harness = openHarness({ plan: BASIC.offerVersionRef, trafficGb: 50 });
    try {
      const plus = harness.quote(PLUS.offerRef);
      const yearly = harness.quote(YEARLY.offerRef);
      harness.confirm(plus, "confirm_plus_first");
      expectCommerceCode(
        () => harness.confirm(yearly, "confirm_yearly_second"),
        "offer_unavailable"
      );
      expectCommerceCode(
        () => harness.quote(YEARLY.offerRef),
        "offer_unavailable"
      );
    } finally {
      harness.close();
    }
  });

  await t.test("fulfillment drift after confirm is a reconciliation error", async () => {
    const harness = openHarness({ plan: BASIC.offerVersionRef, trafficGb: 50 });
    try {
      const quote = harness.quote(PLUS.offerRef);
      harness.confirm(quote, "confirm_then_drift");
      harness.database.prepare(`
        update platform_entitlements set valid_until = ? where id = ?
      `).run("2026-08-20T00:00:00.000Z", harness.entitlementRef);
      harness.database.prepare(`
        update platform_portal_access_requests
           set expires_at = ?, valid_until = ?
         where id = ?
      `).run(
        "2026-08-20T00:00:00.000Z",
        "2026-08-20T00:00:00.000Z",
        "pareq_plan_switch"
      );
      const summary = await harness.deliver();
      assert.equal(summary.commandsFailed, 1, JSON.stringify(summary));
      assert.equal(harness.entitlement().plan, BASIC.offerVersionRef);
    } finally {
      harness.close();
    }
  });
});

function latestCommand(harness) {
  const row = harness.database.prepare(`
    select command_ref, order_ref, account_id, payload_json
      from platform_coin_commerce_fulfillment_commands
     order by created_at desc, command_ref desc
     limit 1
  `).get();
  const payload = JSON.parse(row.payload_json);
  return {
    commandRef: row.command_ref,
    orderRef: row.order_ref,
    accountId: row.account_id,
    offerVersionRef: payload.offerVersionRef,
    delivery: payload.delivery
  };
}

function usedBytes(harness, entitlement) {
  const cycle = usageCycleForBinding({
    plan: entitlement.plan,
    validFrom: entitlement.validFrom,
    validUntil: entitlement.validUntil
  }, harness.clock.value);
  const samples = harness.controlStore.listUsageSamples({
    accountId: harness.accountId,
    entitlementId: entitlement.id,
    observedFrom: cycle.startedAt,
    observedTo: cycle.endedAt
  });
  return samples.reduce((sum, sample) => sum + sample.totalBytes, 0);
}

test("upgrade_restart cycle window can shift by 30 days", () => {
  const yearlyRef = YEARLY.offerVersionRef;
  const basicRef = BASIC.offerVersionRef;
  const anchor = "2024-01-01T00:00:00.000Z";
  const validUntil = "2025-01-01T00:00:00.000Z";
  const at = "2024-01-31T00:00:00.000Z";
  const fixed = usageCycleForBinding({ plan: basicRef, validFrom: anchor, validUntil }, at);
  const monthly = usageCycleForBinding({ plan: yearlyRef, validFrom: anchor, validUntil }, at);
  assert.equal(fixed.startedAt, "2024-01-31T00:00:00.000Z");
  assert.equal(monthly.startedAt, "2024-01-01T00:00:00.000Z");
  assert.equal(
    (Date.parse(fixed.startedAt) - Date.parse(monthly.startedAt)) / DAY_MS,
    30
  );
  let maxDelta = 0;
  for (let month = 0; month < 12; month += 1) {
    for (let day = 1; day <= 31; day += 1) {
      const start = new Date(Date.UTC(2024, month, day));
      if (start.getUTCMonth() !== month) continue;
      const until = new Date(start.getTime() + 365 * DAY_MS).toISOString();
      for (let elapsed = 0; elapsed <= 400; elapsed += 1) {
        const observed = new Date(start.getTime() + elapsed * DAY_MS).toISOString();
        const fixedCycle = usageCycleForBinding({
          plan: basicRef,
          validFrom: start.toISOString(),
          validUntil: until
        }, observed);
        const monthlyCycle = usageCycleForBinding({
          plan: yearlyRef,
          validFrom: start.toISOString(),
          validUntil: until
        }, observed);
        const delta = Math.abs(
          Date.parse(fixedCycle.startedAt) - Date.parse(monthlyCycle.startedAt)
        ) / DAY_MS;
        if (delta > maxDelta) maxDelta = delta;
      }
    }
  }
  assert.equal(maxDelta, 30);
});

function stateRuntimeEnv(overrides = {}) {
  return {
    ...buildSourceValidationTestEnvironment({}, { repositoryRoot: REPOSITORY_ROOT }),
    ...overrides
  };
}

test("coordinator tick applies a due switch through state.mjs planSwitchApplyDue", async () => {
  const directory = mkdtempSync(join(tmpdir(), "plan-switch-state-due-"));
  const controlDbPath = join(directory, "control.sqlite");
  const subscriptionDbPath = join(directory, "subscriptions.sqlite");
  const proxyConfigPath = join(directory, "proxy-servers.json");
  writeFileSync(proxyConfigPath, JSON.stringify({
    servers: [{
      id: "node_sg",
      name: "vultr-singapore",
      region: "Singapore",
      host: "203.0.113.10",
      port: 18388,
      method: "aes-256-gcm",
      password: "synthetic-shared-secret"
    }],
    pingHosts: [],
    nginx: {}
  }));
  const seed = createRuntimeState({
    rootDir: new URL("../../", import.meta.url),
    env: stateRuntimeEnv({ CONSOLE_TOKEN: "secret" }),
    controlDbPath,
    subscriptionDbPath,
    proxyConfigPath,
    autoStartHttpProxy: false
  });
  await seed.close();
  const nowFn = () => new Date("2026-08-01T00:00:00.000Z");
  applyCoinWalletMigrations({
    dbPath: controlDbPath,
    expectedMigrationId: REQUIRED_COIN_WALLET_MIGRATION_ID,
    expectedDdlChecksum: COIN_WALLET_MIGRATIONS[0].ddlChecksum,
    nowFn
  });
  applyCoinCommerceMigrations({
    dbPath: controlDbPath,
    expectedMigrationId: REQUIRED_COIN_COMMERCE_MIGRATION_ID,
    expectedDdlChecksum: COIN_COMMERCE_MIGRATIONS[0].ddlChecksum,
    nowFn
  });
  applyPlanSwitchMigrations({
    dbPath: controlDbPath,
    expectedMigrationId: REQUIRED_PLAN_SWITCH_MIGRATION_ID,
    expectedDdlChecksum: PLAN_SWITCH_MIGRATIONS[0].ddlChecksum,
    nowFn
  });

  const accountId = "acct_state_due_switch";
  const entitlementRef = "ent_state_due_switch";
  const requestRef = "pareq_state_due_switch";
  let state;
  let capturedExecute;
  try {
    state = createRuntimeState({
      rootDir: new URL("../../", import.meta.url),
      env: stateRuntimeEnv({
        CONSOLE_TOKEN: "secret",
        USER_PORTAL_ROUTES_ENABLED: "true",
        COINS_WALLET_ENABLED: "true",
        COINS_COMMERCE_ENABLED: "true",
        COINS_COMMERCE_PLAN_SWITCH_ENABLED: "true",
        COINS_COMMERCE_AUDIENCE: "all_active"
      }),
      controlDbPath,
      subscriptionDbPath,
      proxyConfigPath,
      coinCommerceCatalog: COIN_COMMERCE_PRODUCTION_OFFERS,
      coinCommerceFulfillmentFactory(input) {
        const binding = createCoinCommerceProductionSubscriptionFulfillment(input);
        capturedExecute = binding.fulfillmentHandler.execute.bind(
          binding.fulfillmentHandler
        );
        return binding;
      },
      autoStartHttpProxy: false
    });
    assert.equal(state.platform.coinsCommercePlanSwitchEnabled, true);
    const controlStore = state.platform.controlStore;
    const store = state.platform.coinCommerceStore;
    const coordinator = state.platform.coinCommerceCoordinator;
    const validUntil = new Date(Date.now() + 25_000).toISOString();
    const validFrom = new Date(Date.parse(validUntil) - 30 * DAY_MS).toISOString();
    const stamped = new Date().toISOString();
    controlStore.createAccount({
      id: accountId,
      ownerRef: "owner_state_due_switch",
      status: "active",
      createdAt: stamped,
      updatedAt: stamped
    });
    controlStore.createEntitlement({
      id: entitlementRef,
      accountId,
      plan: PLUS.offerVersionRef,
      status: "active",
      validFrom,
      validUntil,
      maxArtifacts: 1,
      maxDevices: 2,
      trafficLimitBytes: 100 * GIB,
      createdAt: stamped,
      updatedAt: stamped
    });
    controlStore.createIssuanceRequest({
      id: requestRef,
      accountId,
      entitlementId: entitlementRef,
      approvalRef: "approval_state_due_switch",
      status: "issued",
      quantity: 1,
      nodeId: "channel-vultr-a-tuic",
      purpose: "portal_access_request",
      requestedByRef: "operator_state_due_switch",
      createdAt: stamped,
      updatedAt: stamped
    });
    const createdTenant = state.subscriptions.core.createTenant({
      displayName: "State Due Switch",
      nodeId: "vultr-singapore",
      expiresAt: validUntil,
      note: ""
    });
    const tenantId = createdTenant.tenant.id;
    const createdArtifact = state.subscriptions.core.createSubscriptionArtifact(tenantId);
    const artifactId = createdArtifact.artifact.id;
    controlStore.linkIssuedSubscription({
      id: "link_state_due_switch",
      requestId: requestRef,
      tenantRef: safeIssuedRef("tenant", tenantId),
      artifactRef: safeIssuedRef("artifact", artifactId),
      status: "active",
      createdAt: stamped,
      updatedAt: stamped
    });
    controlStore.upsertPortalAccessRequest({
      id: requestRef,
      portalUserRef: accountId,
      plan: "monthly",
      clientTarget: "clash",
      durationDays: 30,
      quantity: 1,
      status: "delivered",
      nextAction: "user_can_use_access",
      noteProvided: false,
      priorTrialState: "not_applicable",
      submittedAt: validFrom,
      updatedAt: stamped,
      reviewedAt: stamped,
      reviewedByRef: "operator_state_due_switch",
      expiresAt: validUntil,
      validUntil,
      entitlementRef,
      accessGrantRef: "grant_state_due_switch",
      tenantId,
      artifactId,
      edgeChannelRef: "channel-vultr-a-tuic",
      edgeCredentialRef: "edgecred_state_due_switch",
      edgeMaterialDigest: "sha256:synthetic_state_due_switch"
    });
    store.walletStore.creditCoins({
      accountId,
      coinType: "paid_coins",
      amountUnits: 500,
      availability: "available",
      sourceType: "synthetic_seed",
      sourceRef: "source_state_due_switch",
      sourceDigest: "b".repeat(64),
      policyRef: null,
      policyVersion: null,
      expiresAt: null,
      operation: {
        actorScope: "system:plan-switch-test",
        idempotencyKey: "credit_state_due_switch",
        actorType: "system",
        actorRef: "plan_switch_test"
      }
    });
    const quote = store.createCheckoutQuote({
      accountId,
      offerRef: BASIC.offerRef
    });
    assert.equal(quote.amountUnits, BASIC.baseCoinUnits);
    const order = store.confirmOrder({
      accountId,
      quoteRef: quote.quoteRef,
      operation: {
        actorScope: `portal:${accountId}`,
        idempotencyKey: "confirm_state_due_switch",
        actorType: "portal_user",
        actorRef: accountId
      }
    });
    sleepMs(4_500);
    const delivered = await coordinator.runOnce();
    assert.equal(delivered.commandsDelivered, 1, JSON.stringify(delivered));
    assert.equal(controlStore.getEntitlement(entitlementRef).plan, PLUS.offerVersionRef);
    assert.equal(
      controlStore.readScheduledPlanSwitch({ switchRef: order.orderRef }).status,
      "scheduled"
    );
    const waitMs = Date.parse(validUntil) - Date.now() + 1_500;
    if (waitMs > 0) sleepMs(waitMs);
    assert.throws(
      () => store.createCheckoutQuote({ accountId, offerRef: BASIC.offerRef }),
      (error) => error?.code === PLAN_SWITCH_ERROR.APPLICATION_PENDING
    );
    assert.equal(
      controlStore.readScheduledPlanSwitch({ switchRef: order.orderRef }).status,
      "scheduled"
    );
    const applied = await coordinator.runOnce();
    assert.equal(applied.commandsDelivered, 0, JSON.stringify(applied));
    const entitlement = controlStore.getEntitlement(entitlementRef);
    assert.equal(entitlement.plan, BASIC.offerVersionRef);
    assert.equal(entitlement.trafficLimitBytes, 50 * GIB);
    assert.ok(Date.parse(entitlement.validFrom) >= Date.parse(validUntil));
    assert.equal(
      entitlement.validUntil,
      new Date(Date.parse(entitlement.validFrom) + 30 * DAY_MS).toISOString()
    );
    assert.equal(
      state.subscriptions.core.getTenant(tenantId).expiresAt,
      entitlement.validUntil
    );
    assert.equal(
      controlStore.readScheduledPlanSwitch({ switchRef: order.orderRef }).status,
      "applied"
    );
    const replay = capturedExecute({
      commandRef: planSwitchDueCommandRef(order.orderRef),
      orderRef: order.orderRef,
      accountId,
      offerVersionRef: BASIC.offerVersionRef,
      delivery: { ...BASIC.delivery }
    });
    assert.equal(replay.status, "delivered");
    const again = await coordinator.runOnce();
    assert.equal(again.commandsDelivered, 0, JSON.stringify(again));
    const settled = controlStore.getEntitlement(entitlementRef);
    assert.equal(settled.plan, BASIC.offerVersionRef);
    assert.equal(settled.validFrom, entitlement.validFrom);
    assert.equal(settled.validUntil, entitlement.validUntil);
    assert.equal(
      controlStore.readScheduledPlanSwitch({ switchRef: order.orderRef }).status,
      "applied"
    );
    const renewal = store.createCheckoutQuote({
      accountId,
      offerRef: BASIC.offerRef
    });
    assert.equal(renewal.amountUnits, BASIC.baseCoinUnits);
  } finally {
    await Promise.resolve(state?.close());
    removeTempDir(directory);
  }
});
