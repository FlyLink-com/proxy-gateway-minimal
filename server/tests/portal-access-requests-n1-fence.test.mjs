import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { createPortalAccessRequestService } from "../services/platform/portal-access-requests.mjs";
import { createSqliteSubscriptionControlStore } from "../services/platform/subscription-control-db.mjs";
import { ensurePortalSubscriptionLinkResetSchema } from "../services/platform/portal-subscription-link-reset-store.mjs";
import { transitionWriterAuthority } from "../services/platform/single-writer-authority.mjs";
import { createSubscriptionCore } from "../services/subscriptions/core.mjs";
import { createSubscriptionRepository } from "../services/subscriptions/repository.mjs";

// PR-1 (N-1 fence): resetSubscriptionLink must refuse in every frozen phase
// (FROZEN / D1_ACTIVE / RECOVERY) before store.get(key) and before any
// write, and behave unchanged while BWH_ACTIVE. Assertions only look at
// row counts and rejection codes; no business cell content is read.
const NOW = "2026-10-09T00:00:00.000Z";
const input = { portalUserRef: "account_reset_n1", requestRef: "request_reset_n1", confirmed: true,
  idempotencyKey: "synthetic-n1-operation-key-01" };

function fixture(t, { enabled = true } = {}) {
  const db = new Database(":memory:");
  const runtimeDb = new Database(":memory:");
  t.after(() => { db.close(); runtimeDb.close(); });
  const control = createSqliteSubscriptionControlStore({ database: db });
  const repository = createSubscriptionRepository({ database: runtimeDb });
  let at = NOW;
  const nowFn = () => new Date(at);
  const core = createSubscriptionCore({ repository, nowFn, publicSubscriptionBaseUrl: "https://subscription.example.test",
    proxyConfig: { servers: [{ name: "synthetic", host: "192.0.2.1", port: 443,
      protocol: "ss", method: "aes-256-gcm", password: "synthetic-only" }] } });
  repository.createTenant({ id: "tenant_reset_n1", displayName: "synthetic", status: "active", nodeId: "synthetic",
    expiresAt: "2026-11-09T00:00:00.000Z", credentialMode: "shared-node", tokenHash: "synthetic_hash",
    tokenPrefix: "synthetic", note: "synthetic", now: NOW });
  const original = core.createSubscriptionArtifact("tenant_reset_n1");
  control.createAccount({ id: input.portalUserRef, ownerRef: input.portalUserRef, status: "active", createdAt: NOW, updatedAt: NOW });
  control.createEntitlement({ id: "ent_reset_n1", accountId: input.portalUserRef, plan: "monthly", status: "active",
    validFrom: "2026-10-08T00:00:00.000Z", validUntil: "2026-11-09T00:00:00.000Z", trafficLimitBytes: 1000,
    createdAt: NOW, updatedAt: NOW });
  control.createIssuanceRequest({ id: input.requestRef, accountId: input.portalUserRef, entitlementId: "ent_reset_n1",
    approvalRef: "approval_synthetic", status: "issued", quantity: 1, nodeId: "channel_synthetic",
    purpose: "portal_auto_issuance", requestedByRef: "synthetic_issuer", createdAt: NOW, updatedAt: NOW });
  control.upsertPortalAccessRequest({ id: input.requestRef, portalUserRef: input.portalUserRef,
    plan: "monthly", clientTarget: "clash", durationDays: 30, quantity: 1, status: "delivered",
    nextAction: "subscription_ready", priorTrialState: "none", submittedAt: NOW, updatedAt: NOW,
    validUntil: "2026-11-09T00:00:00.000Z", expiresAt: "2026-11-09T00:00:00.000Z",
    entitlementRef: "ent_reset_n1", accessGrantRef: "grant_reset_n1", tenantId: "tenant_reset_n1",
    artifactId: original.artifact.id, subscriptionUrl: original.subscriptionUrl,
    edgeChannelRef: "channel_synthetic", edgeCredentialRef: "edgecred_synthetic_n1", edgeMaterialDigest: "1".repeat(64) });
  control.recordUsageSample({ id: "usage_reset_n1", sourceRef: "synthetic_stats", channelRef: "channel_synthetic",
    edgeCredentialRef: "edgecred_synthetic_n1", accountId: input.portalUserRef, entitlementId: "ent_reset_n1", requestId: input.requestRef,
    observedAt: NOW, intervalStartedAt: "2026-10-08T23:59:00.000Z", intervalEndedAt: NOW,
    uploadBytes: 300, downloadBytes: 400, sampleDigest: "synthetic_reset_usage_digest", createdAt: NOW });
  ensurePortalSubscriptionLinkResetSchema(db);
  const service = createPortalAccessRequestService({ runtimeCore: core, controlStore: control, nowFn,
    subscriptionLinkResetEnabled: enabled, subscriptionLinkResetCooldownMs: 300000, refreshCooldownMs: 300000 });
  return { db, control, core, service,
    resetRowCount() { return db.prepare("select count(*) from platform_portal_subscription_link_resets").pluck().get(); },
    preparedResetRowCount() {
      return db.prepare("select count(*) from platform_portal_subscription_link_resets where state = 'prepared'")
        .pluck().get();
    },
    artifactCount() { return core.listSubscriptionArtifacts("tenant_reset_n1").length; },
    moveTo(phase) {
      const path = { FROZEN: ["FROZEN"], D1_ACTIVE: ["FROZEN", "D1_ACTIVE"],
        RECOVERY: ["FROZEN", "D1_ACTIVE", "RECOVERY"] }[phase];
      for (const to of path) transitionWriterAuthority(db, { to });
    } };
}

for (const phase of ["FROZEN", "D1_ACTIVE", "RECOVERY"]) {
  test(`N-1 fence refuses reset in ${phase} with zero writes`, t => {
    const f = fixture(t);
    f.moveTo(phase);
    assert.throws(() => f.service.resetSubscriptionLink(input), { code: "writer_authority_not_bwh" });
    assert.equal(f.resetRowCount(), 0);
    assert.equal(f.artifactCount(), 1);
  });
}

test("N-1 fence keeps BWH_ACTIVE reset behaviour unchanged", t => {
  const f = fixture(t);
  const result = f.service.resetSubscriptionLink(input);
  assert.equal(result.event.type, "subscription_link_reset");
  assert.equal(f.resetRowCount(), 1);
  assert.equal(f.artifactCount(), 2);
});

test("N-1 fence keeps the disabled-feature gate first, even when frozen", t => {
  const f = fixture(t, { enabled: false });
  f.moveTo("FROZEN");
  assert.throws(() => f.service.resetSubscriptionLink(input), { code: "subscription_link_reset_unavailable" });
  assert.equal(f.resetRowCount(), 0);
  assert.equal(f.artifactCount(), 1);
});

// Advance the real SQLite authority immediately before the selected reset
// transaction takes its write lock. The service has already passed its check.
function resetWithFreezeBeforeTransaction(f, transactionNumber) {
  const transaction = f.db.transaction;
  let openedTransactions = 0;
  f.db.transaction = function (callback) {
    const pending = transaction.call(this, callback);
    openedTransactions += 1;
    if (openedTransactions !== transactionNumber) return pending;
    return {
      immediate() {
        f.db.transaction = transaction;
        assert.equal(f.db.inTransaction, false);
        f.moveTo("FROZEN");
        return pending.immediate();
      }
    };
  };
  try {
    return f.service.resetSubscriptionLink(input);
  } finally {
    f.db.transaction = transaction;
  }
}

test("N-1 refuses prepare if the BWH phase changes before its write lock", t => {
  const f = fixture(t);
  assert.throws(() => resetWithFreezeBeforeTransaction(f, 1), { code: "writer_authority_not_bwh" });
  assert.equal(f.resetRowCount(), 0);
  assert.equal(f.artifactCount(), 1);
});

test("N-1 preserves a prepared reset when the BWH phase changes before the completion lock", t => {
  const f = fixture(t);
  assert.throws(() => resetWithFreezeBeforeTransaction(f, 2), { code: "writer_authority_not_bwh" });
  assert.equal(f.preparedResetRowCount(), 1);
  assert.equal(f.artifactCount(), 1);

  assert.throws(() => f.service.resetSubscriptionLink(input), { code: "writer_authority_not_bwh" });
  assert.equal(f.preparedResetRowCount(), 1);
  assert.equal(f.artifactCount(), 1);

  transitionWriterAuthority(f.db, { to: "BWH_ACTIVE", expectedEpoch: 2 });
  const result = f.service.resetSubscriptionLink(input);
  assert.equal(result.event.type, "subscription_link_reset");
  assert.equal(f.preparedResetRowCount(), 0);
  assert.equal(f.resetRowCount(), 1);
  assert.equal(f.artifactCount(), 2);
});
