import test from "node:test";
import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fixture } from "./fixtures/checkout-fixture.mjs";
import { splitMigrationStatements } from "./helpers.mjs";
import {
  handleMeteringCumulative, handleMeteringDelta, handleSubscriptionDistribute,
  handleSubscriptionLease, handleSubscriptionReceipt,
} from "../src/business-write-routes.mjs";
import {
  estimateWaivedBytes, parseUsageSampleRetentionDays,
  pruneUsageSamplesIsolated,
} from "../src/commerce/subscription-metering-isolated.mjs";

globalThis.crypto ??= webcrypto;

// Subscription distribution + metering isolated slice: distribution
// command -> issuance/link/desired-state/notification -> lease ->
// applied receipt; cumulative counters -> delta sample/rollup/
// cursor. Synthetic fixture D1 only (migration drafts 0003+0009
// applied locally); no node delivery, no production metering.

const DIGEST = createHash("sha256").update("synthetic-material").digest("hex");

async function setup(t) {
  const f = await fixture(t);
  for (const name of ["0003_agent_protocol_slice.sql",
    "0009_subscription_metering_slice.sql",
    "0013_usage_rollup_cycle_baseline.sql"]) {
    const sql = await readFile(new URL("../migrations/" + name, import.meta.url), "utf8");
    await f.db.batch(splitMigrationStatements(sql).map((s) => f.db.prepare(s)));
  }
  const now = new Date().toISOString();
  // Anchor valid_from 40 days back so the current monthly cycle
  // started ~10 days ago: observations stamped "minutes ago"
  // always fall inside the cycle quotaView computes from the
  // wall clock. Fixed calendar dates here are a time bomb --
  // once the real month rolls over, stored cycle baselines land
  // in the previous cycle and current-cycle usage reads 0.
  const validFrom = new Date(Date.now() - 40 * 86_400_000).toISOString();
  const validUntil = new Date(Date.now() + 86_400_000).toISOString();
  await f.db.batch([
    f.db.prepare(`CREATE TABLE platform_entitlements (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL, plan TEXT NOT NULL,
      status TEXT NOT NULL, valid_from TEXT NOT NULL, valid_until TEXT NOT NULL,
      max_artifacts INTEGER NOT NULL DEFAULT 1, max_devices INTEGER NOT NULL DEFAULT 1,
      traffic_limit_bytes INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`),
  ]);
  await f.db.batch([
    f.db.prepare(`INSERT INTO platform_entitlements VALUES
      ('ent1','acct','data_pack','active',?,?,1,1,1000,?,?)`)
      .bind(validFrom, validUntil, now, now),
    f.db.prepare(`INSERT INTO platform_edge_registered_nodes VALUES
      ('node1','provider1','region1','edge','["chan1"]','image1','release1',
       'active','active','packet1',?,?,'{}')`).bind(now, now),
  ]);
  const env = {
    CONTROL_DB: f.db,
    BUSINESS_WRITE_ISOLATION_MODE: "synthetic_only",
    CONTROL_PLANE_WRITE_TOKEN: "synthetic-write-token",
  };
  return { ...f, env, validFrom };
}

function req(path, body, key) {
  return new Request("https://worker.test" + path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer synthetic-write-token",
      "idempotency-key": key,
      "x-writer-epoch": "3",
    },
    body: JSON.stringify(body),
  });
}
const count = async (db, sql) => (await db.prepare(sql).first()).n;
// Observation stamps relative to the wall clock (see setup):
// base is 10 minutes ago, offsets in minutes from there.
const observedBase = () => Date.now() - 10 * 60_000;
const atMin = (base, minutes) =>
  new Date(base + minutes * 60_000).toISOString();
const distributeBody = {
  accountId: "acct", entitlementId: "ent1", nodeRef: "node1",
  channelRef: "chan1", edgeCredentialRef: "cred1", materialDigest: DIGEST,
};

test("distribution writes issuance/link/desired/notification once, replay-safe", async (t) => {
  const { db, env } = await setup(t);
  const first = await handleSubscriptionDistribute(
    req("/v1/internal/subscription/distribute", distributeBody, "distribute-key-0001"), env);
  assert.equal(first.status, 201, await first.clone().text());
  const { distribution } = await first.json();
  assert.equal(distribution.quotaBytes, 1000);
  assert.equal(distribution.notificationStatus, "pending");
  assert.equal(distribution.replayed, false);

  const replay = await handleSubscriptionDistribute(
    req("/v1/internal/subscription/distribute", distributeBody, "distribute-key-0001"), env);
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).distribution.replayed, true);
  for (const table of ["platform_issuance_requests",
    "platform_issued_subscription_links", "agent_desired_states",
    "agent_desired_state_materials",
    "platform_edge_desired_state_notifications"]) {
    assert.equal(await count(db, `SELECT count(*) AS n FROM ${table}`), 1, table);
  }
  // Quota counter parity with BWH issuance: one artifact_issuance
  // increment for the current month, replay does not double-count.
  const quota = await db.prepare(
    `SELECT metric, period, amount FROM platform_quota_counters
     WHERE account_id='acct' AND entitlement_id='ent1'`).first();
  assert.equal(quota.metric, "artifact_issuance");
  assert.equal(quota.period, new Date().toISOString().slice(0, 7));
  assert.equal(quota.amount, 1);

  const conflict = await handleSubscriptionDistribute(
    req("/v1/internal/subscription/distribute",
      { ...distributeBody, channelRef: "chan2" }, "distribute-key-0001"), env);
  assert.equal(conflict.status, 409);

  const wrongAccount = await handleSubscriptionDistribute(
    req("/v1/internal/subscription/distribute",
      { ...distributeBody, accountId: "other" }, "distribute-key-0002"), env);
  assert.equal(wrongAccount.status, 409);
  assert.equal(await count(db, "SELECT count(*) AS n FROM platform_issuance_requests"), 1);

  // Isolation gate off: route fails closed, nothing written.
  const gated = await handleSubscriptionDistribute(
    req("/v1/internal/subscription/distribute", distributeBody, "distribute-key-0003"),
    { ...env, BUSINESS_WRITE_ISOLATION_MODE: "off" });
  assert.equal(gated.status, 503);
});

test("lease duplicate claim conflicts; applied receipt advances notification once", async (t) => {
  const { db, env } = await setup(t);
  const dist = await (await handleSubscriptionDistribute(
    req("/v1/internal/subscription/distribute", distributeBody, "distribute-key-0001"), env)).json();
  const desiredStateRef = dist.distribution.desiredStateRef;
  const leaseBody = {
    agentRef: "agent1", nodeRef: "node1", channelRef: "chan1", desiredStateRef,
  };
  const lease = await handleSubscriptionLease(
    req("/v1/internal/subscription/lease", leaseBody, "lease-key-00000001"), env);
  assert.equal(lease.status, 201, await lease.clone().text());
  const { lease: claimed } = await lease.json();

  const replay = await handleSubscriptionLease(
    req("/v1/internal/subscription/lease", leaseBody, "lease-key-00000001"), env);
  assert.equal(replay.status, 200);

  // Duplicate claim under a different key/agent is refused.
  const duplicate = await handleSubscriptionLease(
    req("/v1/internal/subscription/lease",
      { ...leaseBody, agentRef: "agent2" }, "lease-key-00000002"), env);
  assert.equal(duplicate.status, 409);
  assert.equal((await duplicate.json()).error.code, "distribution_lease_conflict");
  assert.equal(await count(db,
    "SELECT count(*) AS n FROM platform_edge_agent_leases WHERE status='active'"), 1);

  // Applied without all readiness flags: receipt recorded, still pending.
  const partial = await handleSubscriptionReceipt(
    req("/v1/internal/subscription/receipt", {
      channelRef: "chan1", desiredStateRef, status: "applied",
      configTestOk: true, serviceActive: true, listenerUdp443: false,
    }, "receipt-key-000001"), env);
  assert.equal(partial.status, 200);
  assert.equal((await partial.json()).receipt.notificationStatus, "pending");

  const applied = await handleSubscriptionReceipt(
    req("/v1/internal/subscription/receipt", {
      channelRef: "chan1", desiredStateRef, status: "applied",
      configTestOk: true, serviceActive: true, listenerUdp443: true,
      addCount: 1, leaseRef: claimed.leaseRef,
    }, "receipt-key-000002"), env);
  assert.equal(applied.status, 200);
  assert.equal((await applied.json()).receipt.notificationStatus, "applied");
  assert.equal(await count(db,
    "SELECT count(*) AS n FROM platform_edge_agent_leases WHERE status='released'"), 1);

  const receiptReplay = await handleSubscriptionReceipt(
    req("/v1/internal/subscription/receipt", {
      channelRef: "chan1", desiredStateRef, status: "applied",
      configTestOk: true, serviceActive: true, listenerUdp443: true,
      addCount: 1, leaseRef: claimed.leaseRef,
    }, "receipt-key-000002"), env);
  assert.equal((await receiptReplay.json()).receipt.replayed, true);
  assert.equal(await count(db, "SELECT count(*) AS n FROM platform_edge_apply_receipts"), 2);
});

test("cumulative metering: init, delta, replay, stale, reset, quota", async (t) => {
  const { db, env } = await setup(t);
  const dist = await (await handleSubscriptionDistribute(
    req("/v1/internal/subscription/distribute", distributeBody, "distribute-key-0001"), env)).json();
  const base = {
    sourceRef: "source1", channelRef: "chan1", edgeCredentialRef: "cred1",
    accountId: "acct", entitlementId: "ent1",
    requestId: dist.distribution.requestId,
  };
  const observe = async (observedAt, up, down, key) => {
    const res = await handleMeteringCumulative(
      req("/v1/internal/metering/cumulative",
        { ...base, observedAt, cumulativeUploadBytes: up, cumulativeDownloadBytes: down },
        key), env);
    assert.equal(res.status, 200, await res.clone().text());
    return (await res.json()).metering;
  };

  const baseAt = observedBase();
  const init = await observe(atMin(baseAt, 0), 100, 200, "metering-key-00001");
  assert.equal(init.status, "cursor_initialized");
  assert.equal(init.usedBytes, 0);

  const delta = await observe(atMin(baseAt, 1), 150, 350, "metering-key-00002");
  assert.equal(delta.status, "calculated");
  assert.equal(delta.inserted, true);
  assert.equal(delta.usedBytes, 200);
  assert.equal(delta.remainingBytes, 800);
  assert.equal(delta.exhausted, false);

  // Same cumulative again: no delta, rollup unchanged, no second sample.
  const replay = await observe(atMin(baseAt, 2), 150, 350, "metering-key-00003");
  assert.equal(replay.status, "no_delta");
  assert.equal(replay.usedBytes, 200);
  assert.equal(await count(db, "SELECT count(*) AS n FROM platform_usage_samples"), 1);

  const stale = await observe(atMin(baseAt, 1.5), 999, 999, "metering-key-00004");
  assert.equal(stale.status, "stale_observation");
  assert.equal(stale.usedBytes, 200);

  // Counter reset: epoch advances, no sample; next delta counts from reset point.
  const reset = await observe(atMin(baseAt, 3), 10, 20, "metering-key-00005");
  assert.equal(reset.status, "counter_reset_detected");
  assert.equal(reset.cursorEpoch, 1);
  assert.equal(reset.usedBytes, 200);

  const afterReset = await observe(atMin(baseAt, 4), 410, 620, "metering-key-00006");
  assert.equal(afterReset.status, "calculated");
  assert.equal(afterReset.usedBytes, 1200);
  assert.equal(afterReset.remainingBytes, 0);
  assert.equal(afterReset.exhausted, true);
  assert.equal(await count(db, "SELECT count(*) AS n FROM platform_usage_samples"), 2);
  const rollup = await db.prepare("SELECT * FROM platform_usage_rollups").first();
  assert.equal(rollup.total_bytes, 1200);
  const cursor = await db.prepare("SELECT * FROM platform_usage_counter_cursors").first();
  assert.equal(cursor.epoch, 1);
  assert.equal(cursor.upload_bytes, 410);

  // Wrong account binding fails closed.
  const denied = await handleMeteringCumulative(
    req("/v1/internal/metering/cumulative", {
      ...base, accountId: "other", observedAt: atMin(baseAt, 5),
      cumulativeUploadBytes: 500, cumulativeDownloadBytes: 700,
    }, "metering-key-00007"), env);
  assert.equal(denied.status, 403);
  assert.equal(await count(db, "SELECT count(*) AS n FROM platform_usage_samples"), 2);
});

test("usage samples prune at 45 days by default; rollup/cursor survive", async (t) => {
  const { db } = await setup(t);
  const now = new Date("2026-12-08T00:00:00.000Z");
  const at = (daysAgo) => new Date(now.getTime() - daysAgo * 86_400_000).toISOString();
  const sample = (id, daysAgo) => db.prepare(
    `INSERT INTO platform_usage_samples(id,source_ref,channel_ref,
      edge_credential_ref,account_id,entitlement_id,request_id,observed_at,
      interval_started_at,interval_ended_at,upload_bytes,download_bytes,
      total_bytes,sample_digest,created_at)
     VALUES(?,'source1','chan1','cred1','acct','ent1','req1',?,?,?,1,2,3,?,?)`,
  ).bind(id, at(daysAgo), at(daysAgo), at(daysAgo), "digest-" + id, at(daysAgo));
  await db.batch([
    sample("usage_old", 46), sample("usage_edge", 44), sample("usage_new", 1),
    db.prepare(`INSERT INTO platform_usage_rollups(edge_credential_ref,account_id,entitlement_id,request_id,channel_ref,upload_bytes,download_bytes,total_bytes,last_observed_at,updated_at) VALUES
      ('cred1','acct','ent1','req1','chan1',10,20,30,?,?)`).bind(at(91), at(91)),
    db.prepare(`INSERT INTO platform_usage_counter_cursors VALUES
      ('source1','chan1','cred1',10,20,?,0,?)`).bind(at(91), at(91)),
  ]);
  assert.equal(parseUsageSampleRetentionDays(undefined), 45);
  assert.equal(parseUsageSampleRetentionDays("30"), 30);
  assert.throws(() => parseUsageSampleRetentionDays("0"),
    (e) => e.code === "invalid_usage_retention_days");
  assert.throws(() => parseUsageSampleRetentionDays("abc"),
    (e) => e.code === "invalid_usage_retention_days");

  const pruned = await pruneUsageSamplesIsolated({ db, epoch: 21, now });
  assert.equal(pruned.retentionDays, 45);
  assert.equal(pruned.deleted, 1);
  assert.equal(await count(db, "SELECT count(*) AS n FROM platform_usage_samples"), 2);
  assert.equal(await count(db, "SELECT count(*) AS n FROM platform_usage_rollups"), 1);
  assert.equal(await count(db, "SELECT count(*) AS n FROM platform_usage_counter_cursors"), 1);

  const pruned30 = await pruneUsageSamplesIsolated(
    { db, epoch: 21, retentionDays: "30", now });
  assert.equal(pruned30.deleted, 1);
  assert.equal(await count(db, "SELECT count(*) AS n FROM platform_usage_samples"), 1);
});

test("production metering gate: flag default closed, rollup-derived scope, quota enforcement, prune", async (t) => {
  const { db, env } = await setup(t);
  const now = new Date().toISOString();
  const baseAt = observedBase();
  // Migrated production state: rollup + cursor equal, samples not
  // migrated, no issuance/material rows, no synthetic marker.
  await db.batch([
    db.prepare(`INSERT INTO platform_usage_rollups(edge_credential_ref,account_id,entitlement_id,request_id,channel_ref,upload_bytes,download_bytes,total_bytes,last_observed_at,updated_at) VALUES
      ('cred1','acct','ent1','req1','chan1',400,500,900,?,?)`).bind(now, now),
    db.prepare(`INSERT INTO platform_usage_counter_cursors VALUES
      ('source1','chan1','cred1',400,500,?,0,?)`)
      .bind(atMin(baseAt, 0), now),
    db.prepare("DELETE FROM checkout_candidate_marker"),
  ]);
  const prodEnv = {
    ...env,
    BUSINESS_WRITE_ISOLATION_MODE: "production",
    BUSINESS_WRITE_PRODUCTION_ENABLED: "true",
    MONEY_PAYMENT_PROVIDER: "xsd",
  };
  const body = {
    sourceRef: "source1", channelRef: "chan1", edgeCredentialRef: "cred1",
    accountId: "acct", entitlementId: "ent1", requestId: "req1",
    observedAt: atMin(baseAt, 1),
    cumulativeUploadBytes: 450, cumulativeDownloadBytes: 560,
  };
  // Domain switch default closed even with money gate open.
  const closed = await handleMeteringCumulative(
    req("/v1/internal/metering/cumulative", body, "metering-prod-0001"), prodEnv);
  assert.equal(closed.status, 503);
  assert.equal(await count(db, "SELECT count(*) AS n FROM platform_usage_samples"), 0);

  const openEnv = { ...prodEnv, METERING_WRITE_PRODUCTION_ENABLED: "true" };
  const res = await handleMeteringCumulative(
    req("/v1/internal/metering/cumulative", body, "metering-prod-0002"), openEnv);
  assert.equal(res.status, 200, await res.clone().text());
  const metering = (await res.json()).metering;
  assert.equal(metering.status, "calculated");
  assert.equal(metering.usedBytes, 1010);
  assert.equal(metering.exhausted, true);
  assert.equal(metering.quotaEnforcement, "suspend_required");
  assert.equal(metering.lifecycleAction, "traffic_supply_suspend_required");
  assert.equal(await count(db, "SELECT count(*) AS n FROM platform_usage_samples"), 1);

  // Caller ids not matching the rollup scope fail closed.
  const denied = await handleMeteringCumulative(
    req("/v1/internal/metering/cumulative",
      { ...body, accountId: "other", observedAt: atMin(baseAt, 2),
        cumulativeUploadBytes: 460, cumulativeDownloadBytes: 570 },
      "metering-prod-0003"), openEnv);
  assert.equal(denied.status, 403);
  assert.equal(await count(db, "SELECT count(*) AS n FROM platform_usage_samples"), 1);

  // Distribution stays synthetic-only in production mode.
  const dist = await handleSubscriptionDistribute(
    req("/v1/internal/subscription/distribute", distributeBody, "distribute-prod-01"),
    openEnv);
  assert.equal(dist.status, 503);

  // Production prune removes aged samples only.
  const old = new Date(Date.now() - 100 * 86_400_000).toISOString();
  await db.prepare(
    `INSERT INTO platform_usage_samples(id,source_ref,channel_ref,
      edge_credential_ref,account_id,entitlement_id,request_id,observed_at,
      interval_started_at,interval_ended_at,upload_bytes,download_bytes,
      total_bytes,sample_digest,created_at)
     VALUES('usage_prod_old','source1','chan1','cred1','acct','ent1','req1',?,?,?,1,2,3,'digest-prod-old',?)`,
  ).bind(old, old, old, old).run();
  const pruned = await pruneUsageSamplesIsolated(
    { db, epoch: 21, gateMode: "production" });
  assert.equal(pruned.deleted, 1);
  assert.equal(await count(db, "SELECT count(*) AS n FROM platform_usage_rollups"), 1);
  assert.equal(await count(db, "SELECT count(*) AS n FROM platform_usage_counter_cursors"), 1);
});

test("production delta metering: sample+rollup once, replay idempotent, scope denied", async (t) => {
  const { db, env } = await setup(t);
  const now = new Date().toISOString();
  const baseAt = observedBase();
  await db.batch([
    db.prepare(`INSERT INTO platform_usage_rollups(edge_credential_ref,account_id,entitlement_id,request_id,channel_ref,upload_bytes,download_bytes,total_bytes,last_observed_at,updated_at) VALUES
      ('cred1','acct','ent1','req1','chan1',400,500,900,?,?)`).bind(now, now),
    db.prepare("DELETE FROM checkout_candidate_marker"),
  ]);
  const openEnv = {
    ...env,
    BUSINESS_WRITE_ISOLATION_MODE: "production",
    BUSINESS_WRITE_PRODUCTION_ENABLED: "true",
    MONEY_PAYMENT_PROVIDER: "xsd",
    METERING_WRITE_PRODUCTION_ENABLED: "true",
  };
  const body = {
    sourceRef: "hysteria2_traffic_stats", channelRef: "chan1",
    edgeCredentialRef: "cred1", accountId: "acct", entitlementId: "ent1",
    requestId: "req1", observedAt: atMin(baseAt, 1),
    intervalStartedAt: atMin(baseAt, 0),
    intervalEndedAt: atMin(baseAt, 1),
    uploadBytes: 100, downloadBytes: 200,
  };
  const res = await handleMeteringDelta(
    req("/v1/internal/metering/delta", body, "metering-delta-0001"), openEnv);
  assert.equal(res.status, 200, await res.clone().text());
  const metering = (await res.json()).metering;
  assert.equal(metering.status, "calculated");
  assert.equal(metering.inserted, true);
  assert.equal(metering.usedBytes, 1200);
  assert.equal(await count(db, "SELECT count(*) AS n FROM platform_usage_samples"), 1);
  const replay = await handleMeteringDelta(
    req("/v1/internal/metering/delta", body, "metering-delta-0002"), openEnv);
  assert.equal((await replay.json()).metering.status, "already_recorded");
  assert.equal(await count(db, "SELECT count(*) AS n FROM platform_usage_samples"), 1);
  const denied = await handleMeteringDelta(
    req("/v1/internal/metering/delta",
      { ...body, accountId: "other", observedAt: atMin(baseAt, 2) },
      "metering-delta-0003"), openEnv);
  assert.equal(denied.status, 403);
  assert.equal(await count(db, "SELECT count(*) AS n FROM platform_usage_samples"), 1);
});

test("quota enforcement aggregates all channel rollups of the entitlement", async (t) => {
  const { db, env, validFrom } = await setup(t);
  const now = new Date().toISOString();
  const baseAt = observedBase();
  // Lifetime-cycle plan so stored cycle start is the validity start.
  // Two channels each under the 1000-byte limit, summing over it;
  // a legacy row with huge historical cumulative and no baseline
  // must contribute zero known bytes, not mass-suspend.
  await db.batch([
    db.prepare("UPDATE platform_entitlements SET plan='admin_generated_link' WHERE id='ent1'"),
    db.prepare(`INSERT INTO platform_usage_rollups(edge_credential_ref,account_id,entitlement_id,request_id,channel_ref,upload_bytes,download_bytes,total_bytes,last_observed_at,updated_at,cycle_started_at,cycle_baseline_upload_bytes,cycle_baseline_download_bytes,cycle_baseline_total_bytes) VALUES
      ('cred1','acct','ent1','req1','chan1',200,400,600,?,?,?,0,0,0),
      ('cred2','acct','ent1','req1','chan2',100,400,500,?,?,?,0,0,0),
      ('credLegacy','acct','ent1','req1','chan3',500000,500000,1000000,?, ?,NULL,0,0,0)`)
      .bind(now, now, validFrom, now, now, validFrom, now, now),
    db.prepare(`INSERT INTO platform_usage_counter_cursors VALUES
      ('source1','chan1','cred1',200,400,?,0,?)`)
      .bind(atMin(baseAt, 0), now),
    db.prepare("DELETE FROM checkout_candidate_marker"),
  ]);
  const openEnv = {
    ...env,
    BUSINESS_WRITE_ISOLATION_MODE: "production",
    BUSINESS_WRITE_PRODUCTION_ENABLED: "true",
    MONEY_PAYMENT_PROVIDER: "xsd",
    METERING_WRITE_PRODUCTION_ENABLED: "true",
  };
  const res = await handleMeteringCumulative(
    req("/v1/internal/metering/cumulative", {
      sourceRef: "source1", channelRef: "chan1", edgeCredentialRef: "cred1",
      accountId: "acct", entitlementId: "ent1", requestId: "req1",
      observedAt: atMin(baseAt, 1),
      cumulativeUploadBytes: 205, cumulativeDownloadBytes: 405,
    }, "metering-agg-00001"), openEnv);
  assert.equal(res.status, 200, await res.clone().text());
  const metering = (await res.json()).metering;
  // cred1 alone is 610 (< 1000); entitlement aggregate is 1110.
  assert.equal(metering.usedBytes, 1110);
  assert.equal(metering.remainingBytes, 0);
  assert.equal(metering.exhausted, true);
  assert.equal(metering.quotaEnforcement, "suspend_required");
  assert.equal(metering.lifecycleAction, "traffic_supply_suspend_required");
  assert.equal(metering.rollupCount, 3);
  assert.equal(metering.cycleUnknown, true);
  assert.equal(metering.legacyHistoryBytes, 1000000);
  assert.equal(metering.rollup.totalBytes, 610);
  // No portal carrier row for req1: owner stays null, never guessed.
  assert.equal(metering.portalUserRef, null);
});

test("gap waived bytes: rate estimate, exact baseline, unknown, init",
  async (t) => {
    const { db, env } = await setup(t);
    // The checkout fixture's plan50 trigger references this
    // synthetic table; 0048's table rebuild (DROP) validates
    // trigger bodies, so the table must exist first.
    await db.prepare(
      `CREATE TABLE IF NOT EXISTS checkout_fixture_legacy_mode (
         account_id TEXT PRIMARY KEY, mode TEXT, version INTEGER,
         purchase_allowed INTEGER, entitlement_id TEXT,
         expires_at TEXT)`).run();
    for (const name of ["0043_metering_health.sql",
      "0045_cost_multiplier.sql", "0048_metering_alert_fix.sql"]) {
      const sql = await readFile(
        new URL("../migrations/" + name, import.meta.url), "utf8");
      await db.batch(splitMigrationStatements(sql)
        .map((s) => db.prepare(s)));
    }
    const dist = await (await handleSubscriptionDistribute(
      req("/v1/internal/subscription/distribute", distributeBody,
        "distribute-key-waived1"), env)).json();
    const base = {
      sourceRef: "source1", channelRef: "chan1",
      edgeCredentialRef: "cred1", accountId: "acct",
      entitlementId: "ent1", requestId: dist.distribution.requestId,
    };
    const observe = async (observedAt, up, down, key, extra = {}) => {
      const res = await handleMeteringCumulative(
        req("/v1/internal/metering/cumulative",
          { ...base, observedAt, cumulativeUploadBytes: up,
            cumulativeDownloadBytes: down, ...extra }, key), env);
      assert.equal(res.status, 200, await res.clone().text());
      return (await res.json()).metering;
    };
    // Init, then two 60s samples of 1000 up / 2000 down each.
    assert.equal((await observe(
      "2026-12-08T00:00:00.000Z", 100, 200, "waived-key-00001")).status,
    "cursor_initialized");
    await observe("2026-12-08T00:01:00.000Z", 1100, 2200,
      "waived-key-00002");
    await observe("2026-12-08T00:02:00.000Z", 2100, 4200,
      "waived-key-00003");
    // Reset one minute later: pre-reset rate (1000/60 up,
    // 2000/60 down per second) x 60s window estimates the
    // waived window; the fresh counter (10/20) is only a floor.
    assert.equal((await observe(
      "2026-12-08T00:03:00.000Z", 10, 20, "waived-key-00004")).status,
    "counter_reset_detected");
    // Baseline over an outage: counter kept counting, so the
    // difference from the reset cursor is exact.
    assert.equal((await observe(
      "2026-12-08T00:04:00.000Z", 510, 1020, "waived-key-00005",
      { baseline: true })).status, "baseline_recorded");
    const gaps = (await db.prepare(
      `SELECT * FROM platform_metering_gap_events
        ORDER BY gap_ended_at`).all()).results;
    assert.equal(gaps.length, 3);
    const [init, reset, baseline] = gaps;
    assert.equal(init.event_kind, "cursor_initialized");
    assert.equal(init.waived_estimate_status, "not_applicable");
    assert.equal(init.waived_upload_bytes, null);
    assert.equal(reset.event_kind, "counter_reset_detected");
    assert.equal(reset.waived_upload_bytes, 1000);
    assert.equal(reset.waived_download_bytes, 2000);
    assert.equal(reset.waived_estimate_status, "estimated");
    assert.equal(reset.waived_estimate_method,
      "pre_reset_rate_x_window");
    assert.equal(baseline.event_kind, "baseline_recorded");
    assert.equal(baseline.waived_upload_bytes, 500);
    assert.equal(baseline.waived_download_bytes, 1000);
    assert.equal(baseline.waived_estimate_status, "exact");
    assert.equal(baseline.waived_estimate_method,
      "counter_difference");
    // Baseline with no cursor at all: explicitly unknown, no
    // fabricated bytes.
    const dist2 = await (await handleSubscriptionDistribute(
      req("/v1/internal/subscription/distribute",
        { ...distributeBody, edgeCredentialRef: "cred2" },
        "distribute-key-waived2"), env)).json();
    const res2 = await handleMeteringCumulative(
      req("/v1/internal/metering/cumulative", {
        sourceRef: "source1", channelRef: "chan1",
        edgeCredentialRef: "cred2", accountId: "acct",
        entitlementId: "ent1",
        requestId: dist2.distribution.requestId,
        observedAt: "2026-12-08T00:05:00.000Z",
        cumulativeUploadBytes: 999, cumulativeDownloadBytes: 999,
        baseline: true,
      }, "waived-key-00006"), env);
    assert.equal(res2.status, 200, await res2.clone().text());
    const unknown = await db.prepare(
      `SELECT * FROM platform_metering_gap_events
        WHERE event_kind = 'baseline_recorded'
        ORDER BY gap_ended_at DESC LIMIT 1`).first();
    assert.equal(unknown.waived_estimate_status, "unknown");
    assert.equal(unknown.waived_upload_bytes, null);
    assert.equal(unknown.waived_download_bytes, null);
    assert.equal(unknown.waived_estimate_method, null);
  });

test("estimateWaivedBytes: floor without rate, cap on long gaps", () => {
  // No rate history: fresh counter value is the labelled floor.
  const floor = estimateWaivedBytes({
    cursorUploadBytes: 5000, cursorDownloadBytes: 9000,
    cumulativeUploadBytes: 30, cumulativeDownloadBytes: 40,
    gapSeconds: 60,
  });
  assert.equal(floor.uploadBytes, 30);
  assert.equal(floor.downloadBytes, 40);
  assert.equal(floor.status, "estimated");
  assert.equal(floor.method, "counter_lower_bound");
  // Gap beyond the 1h extrapolation cap: rate is not trusted.
  const capped = estimateWaivedBytes({
    cursorUploadBytes: 5000, cursorDownloadBytes: 9000,
    cumulativeUploadBytes: 30, cumulativeDownloadBytes: 40,
    gapSeconds: 7200,
    rateUploadBytesPerSecond: 1000, rateDownloadBytesPerSecond: 1000,
  });
  assert.equal(capped.uploadBytes, 30);
  assert.equal(capped.method, "counter_lower_bound");
  // One direction exact, the other reset: per-direction kinds.
  const mixed = estimateWaivedBytes({
    cursorUploadBytes: 5000, cursorDownloadBytes: 9000,
    cumulativeUploadBytes: 5500, cumulativeDownloadBytes: 40,
    gapSeconds: 60, rateDownloadBytesPerSecond: 10,
  });
  assert.equal(mixed.uploadBytes, 500);
  assert.equal(mixed.downloadBytes, 600);
  assert.equal(mixed.method, "pre_reset_rate_x_window");
});
