// Admin-generated subscription links: mint with chosen validity +
// traffic quota, render through the existing subscription runtime,
// list, disable. Synthetic Miniflare D1 only.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { Miniflare } from "miniflare";
import { splitMigrationStatements } from "./helpers.mjs";
import { handleAdminBackend } from "../src/admin-backend-routes.mjs";
import { handleSubscriptionArtifact } from "../src/subscription-runtime-routes.mjs";
import {
  recordCumulativeUsageIsolated, recordDeltaUsageIsolated,
} from "../src/commerce/subscription-metering-isolated.mjs";
import { SubscriptionRepository } from
  "../src/repositories/subscription-repository.mjs";
import { sweepVoidExpiredActivations } from
  "../src/subscription-activation.mjs";

const NOW = Date.parse("2026-12-17T12:00:00.000Z");
const MIGRATIONS = [
  "0001_accounts_slice.sql",
  "0003_agent_protocol_slice.sql",
  "0005_writer_authority_guard_slice.sql",
  "0009_subscription_metering_slice.sql",
  "0010_subscription_runtime_distribution.sql",
  "0012_subscription_credential_materials.sql",
  "0013_usage_rollup_cycle_baseline.sql",
  "0020_writer_authority_global_slice.sql",
  "0037_subscription_first_pull_activation.sql",
];
const FIXTURE_DDL = [
  `CREATE TABLE checkout_candidate_marker (
     singleton INTEGER PRIMARY KEY, mode TEXT NOT NULL)`,
  `INSERT INTO checkout_candidate_marker VALUES (1, 'synthetic_only')`,
  `CREATE TABLE platform_entitlements (
     id TEXT PRIMARY KEY, account_id TEXT NOT NULL, plan TEXT NOT NULL,
     status TEXT NOT NULL, valid_from TEXT NOT NULL, valid_until TEXT NOT NULL,
     max_artifacts INTEGER NOT NULL DEFAULT 1,
     max_devices INTEGER NOT NULL DEFAULT 1,
     traffic_limit_bytes INTEGER NOT NULL DEFAULT 0,
     created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
  `CREATE TABLE platform_portal_access_requests (
     id TEXT PRIMARY KEY, portal_user_ref TEXT NOT NULL, plan TEXT NOT NULL,
     client_target TEXT NOT NULL, duration_days INTEGER NOT NULL,
     quantity INTEGER NOT NULL, status TEXT NOT NULL, next_action TEXT NOT NULL,
     note_provided INTEGER NOT NULL DEFAULT 0, prior_trial_state TEXT NOT NULL,
     submitted_at TEXT NOT NULL, updated_at TEXT NOT NULL, reviewed_at TEXT,
     reviewed_by_ref TEXT, safe_reason_code TEXT, expires_at TEXT,
     valid_until TEXT, entitlement_ref TEXT, access_grant_ref TEXT,
     tenant_id TEXT, artifact_id TEXT, subscription_url TEXT,
     edge_channel_ref TEXT, edge_credential_ref TEXT,
     edge_material_digest TEXT,
     edge_lifecycle_mutation INTEGER NOT NULL DEFAULT 0,
     event_json TEXT NOT NULL DEFAULT '{}')`,
  `CREATE TABLE platform_portal_edge_credentials (
     request_id TEXT NOT NULL, edge_channel_ref TEXT NOT NULL,
     edge_credential_ref TEXT NOT NULL, edge_material_digest TEXT NOT NULL,
     ordinal INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (request_id, edge_channel_ref))`,
  `INSERT INTO platform_edge_registered_nodes
     (node_ref, provider_ref, region_ref, role_ref, channel_refs_json,
      image_manifest_ref, release_ref, lifecycle, status,
      first_boot_packet_ref, registered_at, updated_at)
   VALUES ('physical-a', 'synth', 'JP', 'edge', '["node-a"]', 'img', 'rel',
           'active', 'active', 'boot', '2026-12-01T00:00:00.000Z',
           '2026-12-01T00:00:00.000Z')`,
  `INSERT INTO platform_writer_authority_global
     (singleton, authority, phase, epoch, changed_at, receipt_ref)
   VALUES (1, 'BWH', 'FROZEN', 20, '2026-12-10T00:00:00.000Z', 'synth-freeze-20')`,
  `UPDATE platform_writer_authority_global
      SET authority='D1', phase='D1_ACTIVE', epoch=21,
          changed_at='2026-12-10T00:00:01.000Z' WHERE singleton=1`,
];

async function setup(t) {
  const mf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response('ok'); } };",
    d1Databases: ["CONTROL_DB"],
  });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("CONTROL_DB");
  for (const name of MIGRATIONS) {
    const sql = await readFile(new URL(`../migrations/${name}`, import.meta.url), "utf8");
    await db.batch(splitMigrationStatements(sql).map((s) => db.prepare(s)));
  }
  await db.batch(FIXTURE_DDL.map((s) => db.prepare(s)));
  const env = {
    CONTROL_DB: db,
    BUSINESS_WRITE_ISOLATION_MODE: "synthetic_only",
    THIRD_PARTY_SUBSCRIPTION_SECRET_KEY: Buffer.alloc(32, 7).toString("base64url"),
    SUBSCRIPTION_PROXY_CONFIG_JSON: JSON.stringify({
      servers: [{
        name: "node-a", id: "node-a", displayName: "Node A",
        host: "node-a.example.com", port: 443, protocol: "hysteria2",
        type: "hysteria2", password: "synthetic-pass",
        sni: "node-a.example.com", status: "online", lifecycle: "active",
        channelPool: "stable", subscriptionBundleRef: "bundle-a",
        credentialMode: "per-order",
      }],
    }),
  };
  await db.prepare(
    `INSERT INTO platform_accounts(id, owner_ref, status, created_at,
        updated_at, metadata_json)
     VALUES ('cognito-admin:admin-1', 'admin-1', 'active', ?, ?,
        '{"giftcard_role":"super_admin"}')`)
    .bind(new Date(NOW).toISOString(), new Date(NOW).toISOString()).run();
  const actor = {
    subject: "admin-1", accountRef: "cognito-admin:admin-1",
    scopes: ["wallet.write"], supportRole: "super_admin",
    authTime: Math.floor(NOW / 1000) - 60,
    expiresAt: Math.floor(NOW / 1000) + 3600,
  };
  const options = { now: NOW, sessionValidator: async () => ({ actor }) };
  const call = async (path, init = {}) => {
    const response = await handleAdminBackend(
      new Request(`https://admin.test${path}`, init), env, options);
    return { status: response.status, body: await response.json() };
  };
  const callAs = async (actorOverride, path, init = {}) => {
    const response = await handleAdminBackend(
      new Request(`https://admin.test${path}`, init), env,
      { now: NOW, sessionValidator: async () => ({ actor: actorOverride }) });
    return { status: response.status, body: await response.json() };
  };
  return { db, env, call, callAs, actor };
}

test("mint, render with quota header, list, disable", async (t) => {
  const { env, call } = await setup(t);
  const created = await call("/api/admin/subscription-links", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      label: "测试链接", durationDays: 30, trafficGb: 50, nodeId: "physical-a",
    }),
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.item.usageCollected, false);
  assert.equal(created.body.item.usageLastCollectedAt, null);
  assert.equal(created.body.item.trafficLimitBytes, 50 * 1024 ** 3);
  assert.equal(created.body.item.expiresAt, "2027-01-16T12:00:00.000Z");
  const url = new URL(created.body.subscriptionUrl);
  assert.equal(url.origin, "https://sub.flinkvpn.com");
  const secret = url.pathname.replace("/sub/a/", "");
  assert.ok(secret.length >= 32);

  const rendered = await handleSubscriptionArtifact(
    new Request(`https://sub.flinkvpn.com/sub/a/${secret}`),
    env, secret, "full");
  assert.equal(rendered.status, 200, await rendered.clone().text());
  const yaml = await rendered.text();
  assert.match(yaml, /proxies:/);
  assert.match(yaml, /node-a\.example\.com/);
  const info = rendered.headers.get("subscription-userinfo") || "";
  assert.match(info, new RegExp(`total=${50 * 1024 ** 3}`));
  assert.match(info, /expire=\d+/);

  const listed = await call("/api/admin/subscription-links");
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.nodes, [{ id: "physical-a", region: "JP" }]);
  assert.equal(created.body.item.nodeId, "node-a");
  assert.equal(listed.body.items.length, 1);
  assert.equal(listed.body.items[0].label, "测试链接");
  assert.equal(listed.body.items[0].status, "active");
  assert.ok(!JSON.stringify(listed.body).includes(secret));

  const disabled = await call(
    `/api/admin/subscription-links/${created.body.item.id}/disable`,
    { method: "POST" });
  assert.equal(disabled.status, 200, JSON.stringify(disabled.body));
  assert.equal(disabled.body.item.status, "disabled");
  const afterDisable = await handleSubscriptionArtifact(
    new Request(`https://sub.flinkvpn.com/sub/a/${secret}`),
    env, secret, "full");
  assert.equal(afterDisable.status, 410);

  const enabled = await call(
    `/api/admin/subscription-links/${created.body.item.id}/enable`,
    { method: "POST" });
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
  assert.equal(enabled.body.item.status, "active");
  const afterEnable = await handleSubscriptionArtifact(
    new Request(`https://sub.flinkvpn.com/sub/a/${secret}`),
    env, secret, "full");
  assert.equal(afterEnable.status, 200);
});

test("list covers every platform link with creator, usage and status", async (t) => {
  const { db, call } = await setup(t);
  const at = "2026-12-01T00:00:00.000Z";
  await db.batch([
    db.prepare(`INSERT INTO platform_accounts(id, owner_ref, status, created_at, updated_at, metadata_json)
      VALUES ('user-1', 'user-1', 'active', ?, ?, '{"loginRef":"owner@example.com"}')`).bind(at, at),
    db.prepare(`INSERT INTO platform_accounts(id, owner_ref, status, created_at, updated_at, metadata_json)
      VALUES ('gift-creator', 'gift-creator', 'active', ?, ?, '{"loginRef":"creator@example.com"}')`).bind(at, at),
    db.prepare(`INSERT INTO platform_entitlements(id, account_id, plan, status,
        valid_from, valid_until, traffic_limit_bytes, created_at, updated_at)
      VALUES ('ent-gift', 'user-1', 'monthly_basic', 'active', ?, ?, ?, ?, ?)`)
      .bind(at, "2027-01-01T00:00:00.000Z", 100 * 1024 ** 3, at, at),
    db.prepare(`INSERT INTO platform_issuance_requests(id, account_id, entitlement_id,
        approval_ref, status, quantity, node_id, purpose, requested_by_ref,
        created_at, updated_at, metadata_json)
      VALUES ('req-gift', 'user-1', 'ent-gift', 'appr', 'issued', 1, 'node-a',
        'giftcard_subscription_grant', 'gift-creator', ?, ?, '{}')`).bind(at, at),
    db.prepare(`INSERT INTO platform_issued_subscription_links(id, request_id,
        tenant_ref, artifact_ref, status, created_at, updated_at)
      VALUES ('link-gift', 'req-gift', 'user-1', 'art-ref', 'active', ?, ?)`)
      .bind(at, at),
    // Baselined rollup (as the metering write path stores it): cycle
    // started at valid_from with a zero baseline.
    db.prepare(`INSERT INTO platform_usage_rollups(edge_credential_ref, account_id,
        entitlement_id, request_id, channel_ref, upload_bytes, download_bytes,
        total_bytes, last_observed_at, updated_at, cycle_started_at,
        cycle_baseline_upload_bytes, cycle_baseline_download_bytes,
        cycle_baseline_total_bytes)
      VALUES ('cred-1', 'user-1', 'ent-gift', 'req-gift', 'node-a', 1, 2, ?, ?, ?, ?, 0, 0, 0)`)
      .bind(25 * 1024 ** 3, at, at, at),
    // Second rollup row for the same entitlement, observed later:
    // usageLastCollectedAt must be the max last_observed_at.
    db.prepare(`INSERT INTO platform_usage_rollups(edge_credential_ref, account_id,
        entitlement_id, request_id, channel_ref, upload_bytes, download_bytes,
        total_bytes, last_observed_at, updated_at)
      VALUES ('cred-1b', 'user-1', 'ent-gift', 'req-gift', 'node-b', 0, 0, 0, ?, ?)`)
      .bind("2026-12-02T08:30:00.000Z", at),
    // Invalid timestamps are ignored, not surfaced as collection time.
    db.prepare(`INSERT INTO platform_usage_rollups(edge_credential_ref, account_id,
        entitlement_id, request_id, channel_ref, upload_bytes, download_bytes,
        total_bytes, last_observed_at, updated_at)
      VALUES ('cred-1c', 'user-1', 'ent-gift', 'req-gift', 'node-c', 0, 0, 0,
        'not-a-time', ?)`).bind(at),
  ]);
  await db.batch([
    db.prepare(`INSERT INTO platform_entitlements(id, account_id, plan, status,
        valid_from, valid_until, traffic_limit_bytes, created_at, updated_at)
      VALUES ('ent-auto', 'user-1', 'monthly_basic', 'active', ?, ?, ?, ?, ?)`)
      .bind(at, "2027-01-01T00:00:00.000Z", 50 * 1024 ** 3, at, at),
    db.prepare(`INSERT INTO platform_issuance_requests(id, account_id, entitlement_id,
        approval_ref, status, quantity, node_id, purpose, requested_by_ref,
        created_at, updated_at, metadata_json)
      VALUES ('req-auto', 'user-1', 'ent-auto', 'appr2', 'issued', 1, 'node-a',
        'commerce_fulfillment', 'portal_auto_issuer', ?, ?, '{}')`).bind(at, at),
    db.prepare(`INSERT INTO platform_issued_subscription_links(id, request_id,
        tenant_ref, artifact_ref, status, created_at, updated_at)
      VALUES ('link-auto', 'req-auto', 'user-1', 'art-ref2', 'active', ?, ?)`)
      .bind(at, at),
  ]);
  const listed = await call("/api/admin/subscription-links");
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.equal(listed.body.items.length, 2);  const auto = listed.body.items.find((row) => row.id === "link-auto");
  assert.equal(auto.usageCollected, false);
  assert.equal(auto.usageLastCollectedAt, null);
  assert.equal(auto.creator, "portal_auto_issuer");
  assert.equal(auto.creatorEmail, "ow***@example.com");
  const item = listed.body.items.find((row) => row.id === "link-gift");
  assert.equal(item.source, "giftcard_subscription_grant");
  assert.equal(item.creator, "gift-creator");
  assert.equal(item.creatorEmail, "cr***@example.com");
  assert.ok(!JSON.stringify(listed.body).includes("creator@example.com"));
  assert.equal(item.accountId, "user-1");
  assert.equal(item.status, "active");
  assert.equal(item.manageable, false);
  assert.equal(item.trafficUsedBytes, 25 * 1024 ** 3);
  assert.equal(item.usageCollected, true);
  assert.equal(item.usageLastCollectedAt, "2026-12-02T08:30:00.000Z");
  assert.equal(item.createdAt, at);
  // Over-quota current cycle: status is quota_exhausted, not active.
  await db.prepare(
    "UPDATE platform_usage_rollups SET total_bytes=? WHERE edge_credential_ref='cred-1'")
    .bind(120 * 1024 ** 3).run();
  const over = await call("/api/admin/subscription-links");
  assert.equal(over.body.items.find((row) => row.id === "link-gift").status,
    "quota_exhausted");

  // Per-account filter for the user-management detail drawer.
  const mine = await call("/api/admin/subscription-links?accountId=user-1");
  assert.equal(mine.status, 200, JSON.stringify(mine.body));
  assert.equal(mine.body.items.length, 2);
  assert.ok(mine.body.items.every((row) => row.accountId === "user-1"));
  const none = await call("/api/admin/subscription-links?accountId=user-9");
  assert.equal(none.status, 200);
  assert.deepEqual(none.body.items, []);
  for (const bad of [
    "/api/admin/subscription-links?accountId=",
    "/api/admin/subscription-links?accountId=user-1&extra=1",
    "/api/admin/subscription-links?foo=bar",
  ]) {
    const rejected = await call(bad);
    assert.equal(rejected.status, 400, bad);
  }
});

test("invalid input and unknown node are rejected without writes", async (t) => {
  const { call } = await setup(t);
  for (const body of [
    { label: "", durationDays: 30, trafficGb: 50, nodeId: "physical-a" },
    { label: "x", durationDays: 0, trafficGb: 50, nodeId: "physical-a" },
    { label: "x", durationDays: 30, trafficGb: 0, nodeId: "physical-a" },
    { label: "x", durationDays: 30, trafficGb: 50, nodeId: "nope" },
    { label: "x", durationDays: 30, trafficGb: 50, nodeId: "physical-a", extra: 1 },
  ]) {
    const res = await call("/api/admin/subscription-links", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  const listed = await call("/api/admin/subscription-links");
  assert.equal(listed.body.items.length, 0);
});

test("creator email resolves displayName/owner_ref and never mislabels owner", async (t) => {
  const { db, call } = await setup(t);
  const at = "2026-12-01T00:00:00.000Z";
  const account = (id, ownerRef, metadata) => db.prepare(
    `INSERT INTO platform_accounts(id, owner_ref, status, created_at, updated_at, metadata_json)
     VALUES (?, ?, 'active', ?, ?, ?)`)
    .bind(id, ownerRef, at, at, JSON.stringify(metadata));
  const link = (suffix, creator) => [
    db.prepare(`INSERT INTO platform_entitlements(id, account_id, plan, status,
        valid_from, valid_until, traffic_limit_bytes, created_at, updated_at)
      VALUES (?, 'owner-x', 'monthly_basic', 'active', ?, ?, 0, ?, ?)`)
      .bind(`ent-${suffix}`, at, "2027-01-01T00:00:00.000Z", at, at),
    db.prepare(`INSERT INTO platform_issuance_requests(id, account_id, entitlement_id,
        approval_ref, status, quantity, node_id, purpose, requested_by_ref,
        created_at, updated_at, metadata_json)
      VALUES (?, 'owner-x', ?, 'appr', 'issued', 1, 'node-a',
        'giftcard_subscription_grant', ?, ?, ?, '{}')`)
      .bind(`req-${suffix}`, `ent-${suffix}`, creator, at, at),
    db.prepare(`INSERT INTO platform_issued_subscription_links(id, request_id,
        tenant_ref, artifact_ref, status, created_at, updated_at)
      VALUES (?, ?, 'owner-x', 'art', 'active', ?, ?)`)
      .bind(`link-${suffix}`, `req-${suffix}`, at, at),
  ];
  await db.batch([
    account("owner-x", "owner-x", { loginRef: "redeemer@example.com" }),
    account("creator-dn", "creator-dn", { displayName: "display@example.com" }),
    account("creator-or", "ownerref@example.com", {}),
    account("creator-none", "creator-none", { support_role: "super_admin" }),
    ...link("dn", "creator-dn"),
    ...link("or", "creator-or"),
    ...link("none", "creator-none"),
  ]);
  const listed = await call("/api/admin/subscription-links");
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  const byId = Object.fromEntries(listed.body.items.map((row) => [row.id, row]));
  assert.equal(byId["link-dn"].creatorEmail, "di***@example.com");
  assert.equal(byId["link-or"].creatorEmail, "ow***@example.com");
  // Creator account exists without any email: the redeemer's email
  // must not be presented as the creator's.
  assert.equal(byId["link-none"].creatorEmail, null);
  assert.ok(!JSON.stringify(listed.body).includes("redeemer@example.com"));
  assert.ok(!JSON.stringify(listed.body).includes("display@example.com"));
});

test("usage is current-cycle, not lifetime cumulative vs monthly quota", async (t) => {
  const { db, call } = await setup(t);
  const gib = 1024 ** 3;
  const seed = (suffix, validFrom, validUntil, limitGb, rollup) => [
    db.prepare(`INSERT INTO platform_entitlements(id, account_id, plan, status,
        valid_from, valid_until, traffic_limit_bytes, created_at, updated_at)
      VALUES (?, 'user-1', 'offerv_plan_365d_200gb_monthly_v1', 'active',
        ?, ?, ?, ?, ?)`)
      .bind(`ent-${suffix}`, validFrom, validUntil, limitGb * gib, validFrom, validFrom),
    db.prepare(`INSERT INTO platform_issuance_requests(id, account_id, entitlement_id,
        approval_ref, status, quantity, node_id, purpose, requested_by_ref,
        created_at, updated_at, metadata_json)
      VALUES (?, 'user-1', ?, 'appr', 'issued', 1, 'node-a',
        'portal_auto_issuance', 'portal_auto_issuer', ?, ?, '{}')`)
      .bind(`req-${suffix}`, `ent-${suffix}`, validFrom, validFrom),
    db.prepare(`INSERT INTO platform_issued_subscription_links(id, request_id,
        tenant_ref, artifact_ref, status, created_at, updated_at)
      VALUES (?, ?, 'user-1', 'art', 'active', ?, ?)`)
      .bind(`link-${suffix}`, `req-${suffix}`, validFrom, validFrom),
    db.prepare(`INSERT INTO platform_usage_rollups(edge_credential_ref, account_id,
        entitlement_id, request_id, channel_ref, upload_bytes, download_bytes,
        total_bytes, last_observed_at, updated_at, cycle_started_at,
        cycle_baseline_upload_bytes, cycle_baseline_download_bytes,
        cycle_baseline_total_bytes)
      VALUES (?, 'user-1', ?, ?, 'node-a', 0, ?, ?, ?, ?, ?, 0, ?, ?)`)
      .bind(`cred-${suffix}`, `ent-${suffix}`, `req-${suffix}`,
        rollup.totalGb * gib, rollup.totalGb * gib, rollup.at, rollup.at,
        rollup.cycleStartedAt, rollup.baselineGb * gib, rollup.baselineGb * gib),
  ];
  await db.batch([
    db.prepare(`INSERT INTO platform_accounts(id, owner_ref, status, created_at, updated_at, metadata_json)
      VALUES ('user-1', 'user-1', 'active', '2026-07-09T14:26:00.000Z',
        '2026-07-09T14:26:00.000Z', '{}')`),
    // Yearly 200GB/month, five months in: lifetime 1233GB, current
    // cycle (from 2026-12-09) 133GB. Must not read 1233/200 = 100%.
    ...seed("yearly", "2026-07-09T14:26:00.000Z", "2027-07-09T14:26:00.000Z", 200,
      { totalGb: 1233, baselineGb: 1100,
        cycleStartedAt: "2026-12-09T14:26:00.000Z", at: "2026-12-17T00:00:00.000Z" }),
    // No sample since the cycle boundary: stored cycle is older, so
    // current-cycle usage is zero even though lifetime is 327GB.
    ...seed("stale", "2026-07-08T10:02:00.000Z", "2027-07-08T10:02:00.000Z", 0,
      { totalGb: 327, baselineGb: 300,
        cycleStartedAt: "2026-11-08T10:02:00.000Z", at: "2026-12-01T00:00:00.000Z" }),
    // Legacy row: no cycle baseline, TB-scale historical cumulative.
    // Display isolation: current cycle must not read as the history.
    ...seed("legacy", "2026-07-09T14:26:00.000Z", "2027-07-09T14:26:00.000Z", 0,
      { totalGb: 19000, baselineGb: 0,
        cycleStartedAt: null, at: "2026-10-08T00:00:00.000Z" }),
    // Legacy zero-usage row: plain zero, no anomaly flag.
    ...seed("legacy-zero", "2026-07-09T14:26:00.000Z", "2027-07-09T14:26:00.000Z", 0,
      { totalGb: 0, baselineGb: 0,
        cycleStartedAt: null, at: "2026-10-08T00:00:00.000Z" }),
  ]);
  // Mixed entitlement: one baselined channel (known cycle usage) plus
  // one legacy channel (unknown) on the yearly link.
  await db.prepare(`INSERT INTO platform_usage_rollups(edge_credential_ref, account_id,
      entitlement_id, request_id, channel_ref, upload_bytes, download_bytes,
      total_bytes, last_observed_at, updated_at, cycle_started_at,
      cycle_baseline_upload_bytes, cycle_baseline_download_bytes,
      cycle_baseline_total_bytes)
    VALUES ('cred-yearly-legacy', 'user-1', 'ent-yearly', 'req-yearly',
      'node-b', 0, ?, ?, '2026-10-08T00:00:00.000Z',
      '2026-10-08T00:00:00.000Z', NULL, 0, 0, 0)`)
    .bind(5000 * gib, 5000 * gib).run();
  const listed = await call("/api/admin/subscription-links");
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  const byId = Object.fromEntries(listed.body.items.map((row) => [row.id, row]));
  assert.equal(byId["link-yearly"].trafficUsedBytes, 133 * gib);
  assert.equal(byId["link-yearly"].trafficLifetimeUsedBytes, 6233 * gib);
  assert.equal(byId["link-yearly"].trafficLimitBytes, 200 * gib);
  // Dual bars: cumulative denominator is the whole-validity quota
  // (12 monthly cycles x 200GB), current-cycle stays 200GB.
  assert.equal(byId["link-yearly"].trafficLifetimeLimitBytes, 2400 * gib);
  assert.equal(byId["link-yearly"].usageCadence, "monthly_anniversary");
  assert.equal(byId["link-yearly"].usageCycleStartedAt, "2026-12-09T14:26:00.000Z");
  assert.equal(byId["link-stale"].trafficUsedBytes, 0);
  assert.equal(byId["link-stale"].trafficLifetimeUsedBytes, 327 * gib);
  assert.equal(byId["link-stale"].trafficLifetimeLimitBytes, 0);
  assert.equal(byId["link-stale"].usageCollected, true);
  assert.equal(byId["link-yearly"].usageLastCollectedAt, "2026-12-17T00:00:00.000Z");
  assert.equal(byId["link-stale"].usageLastCollectedAt, "2026-12-01T00:00:00.000Z");
  // Legacy isolation: history stays in the lifetime figure, flagged;
  // current cycle is unknown (zero known bytes), never the TB history.
  assert.equal(byId["link-legacy"].trafficUsedBytes, 0);
  assert.equal(byId["link-legacy"].trafficLifetimeUsedBytes, 19000 * gib);
  assert.equal(byId["link-legacy"].usageCycleUnknown, true);
  assert.equal(byId["link-legacy"].usageLegacyHistoryBytes, 19000 * gib);
  assert.equal(byId["link-legacy-zero"].trafficUsedBytes, 0);
  assert.equal(byId["link-legacy-zero"].usageCycleUnknown, false);
  assert.equal(byId["link-legacy-zero"].usageLegacyHistoryBytes, 0);
  // Baselined rows are never flagged; mixed rows keep known cycle
  // usage and flag only the legacy part.
  assert.equal(byId["link-stale"].usageCycleUnknown, false);
  assert.equal(byId["link-stale"].usageLegacyHistoryBytes, 0);
  assert.equal(byId["link-yearly"].trafficUsedBytes, 133 * gib);
  assert.equal(byId["link-yearly"].trafficLifetimeUsedBytes, 6233 * gib);
  assert.equal(byId["link-yearly"].usageCycleUnknown, true);
  assert.equal(byId["link-yearly"].usageLegacyHistoryBytes, 5000 * gib);
});

test("list summary is system-wide today and month-to-date usage (UTC)", async (t) => {
  const { db, call } = await setup(t);
  const at = "2026-12-01T00:00:00.000Z";
  await db.prepare(`INSERT INTO platform_accounts(id, owner_ref, status,
      created_at, updated_at, metadata_json)
    VALUES ('user-1', 'user-1', 'active', ?, ?, '{}')`).bind(at, at).run();
  const sample = (id, observedAt, upload, download) => db.prepare(
    `INSERT INTO platform_usage_samples(id, source_ref, channel_ref,
        edge_credential_ref, account_id, entitlement_id, request_id,
        observed_at, interval_started_at, interval_ended_at,
        upload_bytes, download_bytes, total_bytes, sample_digest, created_at)
     VALUES (?, 'src', 'node-a', 'cred-1', 'user-1', 'ent-1', 'req-1',
        ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(id, observedAt, observedAt, observedAt,
      upload, download, upload + download, `digest-${id}`, observedAt);
  await db.batch([
    sample("s-last-month", "2026-11-30T23:59:59.000Z", 1000, 1000),
    sample("s-month-start", "2026-12-01T00:00:00.000Z", 10, 20),
    sample("s-earlier-month", "2026-12-16T23:59:59.000Z", 100, 200),
    sample("s-today-start", "2026-12-17T00:00:00.000Z", 1, 2),
    sample("s-today", "2026-12-17T11:59:59.000Z", 3, 4),
    sample("s-future", "2026-12-17T12:00:01.000Z", 5000, 5000),
  ]);
  const listed = await call("/api/admin/subscription-links");
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  const { summary } = listed.body;
  assert.equal(summary.timezone, "UTC");
  assert.equal(summary.today.from, "2026-12-17T00:00:00.000Z");
  assert.equal(summary.today.to, "2026-12-17T12:00:00.000Z");
  assert.equal(summary.today.uploadBytes, 4);
  assert.equal(summary.today.downloadBytes, 6);
  assert.equal(summary.today.totalBytes, 10);
  assert.equal(summary.today.sampleCount, 2);
  assert.equal(summary.today.collected, true);
  assert.equal(summary.today.state, "measured");
  assert.equal(summary.month.from, "2026-12-01T00:00:00.000Z");
  assert.equal(summary.month.uploadBytes, 114);
  assert.equal(summary.month.downloadBytes, 226);
  assert.equal(summary.month.totalBytes, 340);
  assert.equal(summary.month.sampleCount, 4);
  assert.equal(summary.todayBytes, 10);
  assert.equal(summary.monthBytes, 340);
  assert.equal(summary.todayUploadBytes, 4);
  assert.equal(summary.monthDownloadBytes, 226);
});

test("list summary reports not_collected when no samples landed", async (t) => {
  const { call } = await setup(t);
  const listed = await call("/api/admin/subscription-links");
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.equal(listed.body.summary.today.totalBytes, 0);
  assert.equal(listed.body.summary.today.sampleCount, 0);
  assert.equal(listed.body.summary.today.collected, false);
  assert.equal(listed.body.summary.today.state, "not_collected");
  assert.equal(listed.body.summary.month.state, "not_collected");
  assert.equal(listed.body.summary.monthBytes, 0);
});

test("write auth: plain/support admin and stale MFA cannot mint or disable", async (t) => {
  const { db, call, callAs, actor } = await setup(t);
  const mint = {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      label: "x", durationDays: 30, trafficGb: 50, nodeId: "physical-a",
    }),
  };
  // support_agent: no giftcard.write grant, fresh authTime.
  const support = await callAs({
    ...actor, accountRef: "support-1", scopes: [],
    supportRole: "support_agent",
  }, "/api/admin/subscription-links", mint);
  assert.equal(support.status, 403, JSON.stringify(support.body));
  // Plain admin account without the domain grant.
  await db.prepare(
    `INSERT INTO platform_accounts(id, owner_ref, status, created_at,
        updated_at, metadata_json)
     VALUES ('plain-1', 'plain-1', 'active', ?, ?, '{}')`)
    .bind(new Date(NOW).toISOString(), new Date(NOW).toISOString()).run();
  const plain = await callAs({ ...actor, accountRef: "plain-1" },
    "/api/admin/subscription-links", mint);
  assert.equal(plain.status, 403, JSON.stringify(plain.body));
  // Granted but stale MFA (auth_time 1h ago).
  const stale = await callAs(
    { ...actor, authTime: Math.floor(NOW / 1000) - 3600 },
    "/api/admin/subscription-links", mint);
  assert.equal(stale.status, 403, JSON.stringify(stale.body));
  assert.equal(stale.body.error,
    "admin_fresh_mfa_required");
  const listed = await call("/api/admin/subscription-links");
  assert.equal(listed.body.items.length, 0);
});

test("minted link meters usage and links are account-isolated", async (t) => {
  const { db, call } = await setup(t);
  const mint = (label) => call("/api/admin/subscription-links", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      label, durationDays: 30, trafficGb: 50, nodeId: "physical-a",
    }),
  });
  const a = await mint("A");
  const b = await mint("B");
  assert.equal(a.status, 201, JSON.stringify(a.body));
  assert.equal(b.status, 201, JSON.stringify(b.body));
  assert.notEqual(a.body.item.accountId, b.body.item.accountId);

  // First metering report for the freshly minted credential lands
  // (no desired-state material, no prior rollup).
  const cred = await db.prepare(
    `SELECT c.edge_channel_ref AS channel, c.edge_credential_ref AS ref,
            q.id AS request_id, q.account_id, q.entitlement_id
       FROM platform_portal_edge_credentials c
       JOIN platform_issuance_requests q ON q.id = c.request_id
      WHERE q.account_id = ?`).bind(a.body.item.accountId).first();
  const metered = await recordDeltaUsageIsolated({
    db, epoch: 21, gateMode: "synthetic", sourceRef: "collector-1",
    channelRef: cred.channel, edgeCredentialRef: cred.ref,
    accountId: cred.account_id, entitlementId: cred.entitlement_id,
    requestId: cred.request_id,
    observedAt: "2026-12-17T12:05:00.000Z",
    intervalStartedAt: "2026-12-17T12:00:00.000Z",
    intervalEndedAt: "2026-12-17T12:05:00.000Z",
    uploadBytes: 100, downloadBytes: 200,
  });
  assert.equal(metered.status, "calculated");
  const rollup = await db.prepare(
    "SELECT total_bytes FROM platform_usage_rollups WHERE edge_credential_ref = ?")
    .bind(cred.ref).first();
  assert.equal(rollup.total_bytes, 300);

  // Disabling A must not let promotion rebind A onto B's entitlement.
  const disabled = await call(
    `/api/admin/subscription-links/${a.body.item.id}/disable`,
    { method: "POST" });
  assert.equal(disabled.status, 200, JSON.stringify(disabled.body));
  const promotable = await new SubscriptionRepository(db)
    .findPromotableBindings({ limit: 10 });
  assert.deepEqual(promotable, []);
  const listed = await call("/api/admin/subscription-links");
  const byId = Object.fromEntries(listed.body.items.map((row) => [row.id, row]));
  assert.equal(byId[a.body.item.id].status, "disabled");
  assert.equal(byId[b.body.item.id].status, "active");
  assert.equal(byId[a.body.item.id].trafficUsedBytes, 300);
});

test("collector forwarding without caller ids resolves binding in D1", async (t) => {
  const { db, call } = await setup(t);
  const minted = await call("/api/admin/subscription-links", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      label: "fwd", durationDays: 30, trafficGb: 50, nodeId: "physical-a",
    }),
  });
  assert.equal(minted.status, 201, JSON.stringify(minted.body));
  const cred = await db.prepare(
    `SELECT c.edge_channel_ref AS channel, c.edge_credential_ref AS ref,
            q.id AS request_id, q.account_id, q.entitlement_id
       FROM platform_portal_edge_credentials c
       JOIN platform_issuance_requests q ON q.id = c.request_id
      WHERE q.account_id = ?`).bind(minted.body.item.accountId).first();

  // The BWH collector cannot resolve this credential locally (the
  // binding rows exist only in D1 since C1), so it forwards source/
  // channel/credential/bytes with no account/entitlement/request ids.
  const base = {
    db, epoch: 21, gateMode: "synthetic", sourceRef: "collector-1",
    channelRef: cred.channel, edgeCredentialRef: cred.ref,
  };
  const first = await recordCumulativeUsageIsolated({
    ...base, observedAt: "2026-12-17T12:01:00.000Z",
    cumulativeUploadBytes: 1000, cumulativeDownloadBytes: 2000,
  });
  assert.equal(first.status, "cursor_initialized");
  assert.equal(first.accountId, cred.account_id);
  assert.equal(first.entitlementId, cred.entitlement_id);
  assert.equal(first.requestId, cred.request_id);
  const second = await recordCumulativeUsageIsolated({
    ...base, observedAt: "2026-12-17T12:02:00.000Z",
    cumulativeUploadBytes: 1400, cumulativeDownloadBytes: 2600,
  });
  assert.equal(second.status, "calculated");
  assert.equal(second.inserted, true);
  const rollup = await db.prepare(
    "SELECT total_bytes FROM platform_usage_rollups WHERE edge_credential_ref = ?")
    .bind(cred.ref).first();
  assert.equal(rollup.total_bytes, 1000);
  const listed = await call("/api/admin/subscription-links");
  const item = listed.body.items.find((row) => row.id === minted.body.item.id);
  assert.equal(item.trafficUsedBytes, 1000);
  assert.equal(item.usageCollected, true);
  assert.equal(item.usageLastCollectedAt, "2026-12-17T12:02:00.000Z");

  // Delta forwarding resolves the same way.
  const delta = await recordDeltaUsageIsolated({
    ...base, observedAt: "2026-12-17T12:03:00.000Z",
    intervalStartedAt: "2026-12-17T12:02:00.000Z",
    intervalEndedAt: "2026-12-17T12:03:00.000Z",
    uploadBytes: 10, downloadBytes: 20,
  });
  assert.equal(delta.status, "calculated");
  assert.equal(delta.requestId, cred.request_id);

  // Unknown credential, wrong channel, and a partial id that does
  // not match the resolved binding all stay denied.
  const denied = (error) => error?.code === "metering_scope_denied";
  await assert.rejects(recordCumulativeUsageIsolated({
    ...base, edgeCredentialRef: "edgecred_unknown",
    observedAt: "2026-12-17T12:04:00.000Z",
    cumulativeUploadBytes: 1, cumulativeDownloadBytes: 1,
  }), denied);
  await assert.rejects(recordCumulativeUsageIsolated({
    ...base, channelRef: "chan-other",
    observedAt: "2026-12-17T12:04:00.000Z",
    cumulativeUploadBytes: 1500, cumulativeDownloadBytes: 2700,
  }), denied);
  await assert.rejects(recordCumulativeUsageIsolated({
    ...base, accountId: "acct-other",
    observedAt: "2026-12-17T12:04:00.000Z",
    cumulativeUploadBytes: 1500, cumulativeDownloadBytes: 2700,
  }), denied);

  // A disabled link no longer resolves.
  const disabled = await call(
    `/api/admin/subscription-links/${minted.body.item.id}/disable`,
    { method: "POST" });
  assert.equal(disabled.status, 200, JSON.stringify(disabled.body));
  await assert.rejects(recordCumulativeUsageIsolated({
    ...base, observedAt: "2026-12-17T12:05:00.000Z",
    cumulativeUploadBytes: 1600, cumulativeDownloadBytes: 2800,
  }), denied);
});

test("collection self-test: fresh mint waits, metered link is ok, no writes", async (t) => {
  const { db, call } = await setup(t);
  const minted = await call("/api/admin/subscription-links", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      label: "selftest", durationDays: 30, trafficGb: 50, nodeId: "physical-a",
    }),
  });
  assert.equal(minted.status, 201, JSON.stringify(minted.body));
  const id = minted.body.item.id;
  const secret = new URL(minted.body.subscriptionUrl).pathname.replace("/sub/a/", "");

  // Just minted: binding resolvable, no sample yet, sync pending.
  // That is waiting, not a failure, and must not fabricate a sample.
  const fresh = await call(
    `/api/admin/subscription-links/${id}/collection-self-test`);
  assert.equal(fresh.status, 200, JSON.stringify(fresh.body));
  const freshTest = fresh.body.selfTest;
  assert.equal(freshTest.overall, "waiting");
  assert.equal(freshTest.linkStatus, "active");
  assert.equal(freshTest.usageCollected, false);
  assert.equal(freshTest.usageLastCollectedAt, null);
  assert.ok(freshTest.credentialCount >= 1);
  assert.ok(freshTest.resolvableCredentialCount >= 1);
  const byKey = Object.fromEntries(
    freshTest.checks.map((check) => [check.key, check]));
  assert.equal(byKey.link_status.status, "pass");
  assert.equal(byKey.entitlement.status, "pass");
  assert.equal(byKey.credential_binding.status, "pass");
  assert.equal(byKey.credential_sync.status, "warn");
  assert.equal(byKey.collection_sample.status, "warn");
  assert.match(byKey.collection_sample.detail, /尚无样本属正常/);
  assert.equal(byKey.collector_status.status, "unknown");
  assert.match(byKey.collector_status.detail, /无数据/);
  // No secret, credential ref, or raw email leaves the server.
  const cred = await db.prepare(
    `SELECT c.edge_channel_ref AS channel, c.edge_credential_ref AS ref,
            q.id AS request_id, q.account_id, q.entitlement_id
       FROM platform_portal_edge_credentials c
       JOIN platform_issuance_requests q ON q.id = c.request_id
      WHERE q.account_id = ?`).bind(minted.body.item.accountId).first();
  assert.ok(!JSON.stringify(fresh.body).includes(secret));
  assert.ok(!JSON.stringify(fresh.body).includes(cred.ref));
  const rollups = await db.prepare(
    "SELECT COUNT(*) AS n FROM platform_usage_rollups").first();
  const samples = await db.prepare(
    "SELECT COUNT(*) AS n FROM platform_usage_samples").first();
  assert.equal(rollups.n, 0);
  assert.equal(samples.n, 0);

  // After a real metered sample lands, the same link reads ok.
  const metered = await recordDeltaUsageIsolated({
    db, epoch: 21, gateMode: "synthetic", sourceRef: "collector-1",
    channelRef: cred.channel, edgeCredentialRef: cred.ref,
    accountId: cred.account_id, entitlementId: cred.entitlement_id,
    requestId: cred.request_id,
    observedAt: "2026-12-17T12:05:00.000Z",
    intervalStartedAt: "2026-12-17T12:00:00.000Z",
    intervalEndedAt: "2026-12-17T12:05:00.000Z",
    uploadBytes: 100, downloadBytes: 200,
  });
  assert.equal(metered.status, "calculated");
  const after = await call(
    `/api/admin/subscription-links/${id}/collection-self-test`);
  assert.equal(after.status, 200, JSON.stringify(after.body));
  assert.equal(after.body.selfTest.overall, "ok");
  assert.equal(after.body.selfTest.usageCollected, true);
  assert.equal(after.body.selfTest.usageLastCollectedAt,
    "2026-12-17T12:05:00.000Z");
  const afterByKey = Object.fromEntries(
    after.body.selfTest.checks.map((check) => [check.key, check]));
  assert.equal(afterByKey.collection_sample.status, "pass");
  assert.equal(afterByKey.credential_binding.status, "pass");
  // Collector unknown alone never drags an ok link down.
  assert.equal(afterByKey.collector_status.status, "unknown");

  // Unknown link and wrong method are explicit, not a fake result.
  const missing = await call(
    "/api/admin/subscription-links/admlink_00000000000000000000000000000000/collection-self-test");
  assert.equal(missing.status, 404);
  const wrongMethod = await call(
    `/api/admin/subscription-links/${id}/collection-self-test`,
    { method: "POST" });
  assert.equal(wrongMethod.status, 405);
});

test("collection self-test: unresolvable binding, disabled and expired are problem", async (t) => {
  const { db, call } = await setup(t);
  const at = "2026-12-01T00:00:00.000Z";
  const seed = (suffix, { requestStatus = "issued", linkStatus = "active",
    validUntil = "2027-01-01T00:00:00.000Z", withCredential = true } = {}) => [
    db.prepare(`INSERT INTO platform_entitlements(id, account_id, plan, status,
        valid_from, valid_until, traffic_limit_bytes, created_at, updated_at)
      VALUES (?, 'user-1', 'monthly_basic', 'active', ?, ?, 0, ?, ?)`)
      .bind(`ent-${suffix}`, at, validUntil, at, at),
    db.prepare(`INSERT INTO platform_issuance_requests(id, account_id, entitlement_id,
        approval_ref, status, quantity, node_id, purpose, requested_by_ref,
        created_at, updated_at, metadata_json)
      VALUES (?, 'user-1', ?, 'appr', ?, 1, 'node-a',
        'giftcard_subscription_grant', 'gift-creator', ?, ?, '{}')`)
      .bind(`req-${suffix}`, `ent-${suffix}`, requestStatus, at, at),
    db.prepare(`INSERT INTO platform_issued_subscription_links(id, request_id,
        tenant_ref, artifact_ref, status, created_at, updated_at)
      VALUES (?, ?, 'user-1', 'art', ?, ?, ?)`)
      .bind(`link-${suffix}`, `req-${suffix}`, linkStatus, at, at),
    ...(withCredential ? [db.prepare(
      `INSERT INTO platform_portal_edge_credentials
         (request_id, edge_channel_ref, edge_credential_ref,
          edge_material_digest, ordinal)
       VALUES (?, 'node-a', ?, 'sha256:x', 0)`)
      .bind(`req-${suffix}`, `cred-${suffix}`)] : []),
  ];
  await db.batch([
    db.prepare(`INSERT INTO platform_accounts(id, owner_ref, status, created_at,
        updated_at, metadata_json)
      VALUES ('user-1', 'user-1', 'active', ?, ?, '{}')`).bind(at, at),
    // Credential exists but the issuance request is not issued, so
    // the #1153 resolution cannot resolve it: a real binding fault
    // on an otherwise active link.
    ...seed("unresolved", { requestStatus: "planned" }),
    // No credential rows at all.
    ...seed("nocred", { withCredential: false }),
    ...seed("disabled", { linkStatus: "disabled" }),
    ...seed("expired", { validUntil: "2026-12-10T00:00:00.000Z" }),
  ]);
  for (const [suffix, failingKey] of [
    ["unresolved", "credential_binding"],
    ["nocred", "credential_binding"],
    ["disabled", "link_status"],
    ["expired", "link_status"],
  ]) {
    const res = await call(
      `/api/admin/subscription-links/link-${suffix}/collection-self-test`);
    assert.equal(res.status, 200, `${suffix} ${JSON.stringify(res.body)}`);
    assert.equal(res.body.selfTest.overall, "problem", suffix);
    const check = res.body.selfTest.checks.find((c) => c.key === failingKey);
    assert.equal(check.status, "fail", `${suffix} ${JSON.stringify(check)}`);
    assert.ok(!JSON.stringify(res.body).includes(`cred-${suffix}`), suffix);
  }
  const expired = await call(
    "/api/admin/subscription-links/link-expired/collection-self-test");
  assert.equal(expired.body.selfTest.linkStatus, "expired");
});

test("collection self-test auth: plain Admin read, unauthenticated denied", async (t) => {
  const { db, env, call, callAs, actor } = await setup(t);
  const minted = await call("/api/admin/subscription-links", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      label: "auth", durationDays: 30, trafficGb: 50, nodeId: "physical-a",
    }),
  });
  assert.equal(minted.status, 201, JSON.stringify(minted.body));
  const path =
    `/api/admin/subscription-links/${minted.body.item.id}/collection-self-test`;
  // Read-only diagnosis at list level: a plain admin without the
  // giftcard.write grant and with stale MFA can still self-test
  // (the write gate applies to mint/disable/enable, not this read).
  await db.prepare(
    `INSERT INTO platform_accounts(id, owner_ref, status, created_at,
        updated_at, metadata_json)
     VALUES ('plain-1', 'plain-1', 'active', ?, ?, '{}')`)
    .bind(new Date(NOW).toISOString(), new Date(NOW).toISOString()).run();
  const plain = await callAs({
    ...actor, accountRef: "plain-1", scopes: [], supportRole: "admin",
    authTime: Math.floor(NOW / 1000) - 3600,
  }, path);
  assert.equal(plain.status, 200, JSON.stringify(plain.body));
  assert.equal(plain.body.selfTest.overall, "waiting");
  // No admin session at all: denied before any diagnosis runs.
  const denied = await handleAdminBackend(
    new Request(`https://admin.test${path}`), env, {
      now: NOW,
      sessionValidator: async () => ({
        response: new Response(JSON.stringify({ error: "unauthorized" }),
          { status: 401, headers: { "content-type": "application/json" } }),
      }),
    });
  assert.equal(denied.status, 401);
});

// First-pull activation (Yi 2026-12-28). Admin mint clock is the
// fixed NOW; the runtime pull uses the real clock, so assertions
// pin durations/deadlines exactly and start times by window.
const DAY = 86_400_000;
async function mintLink(call, body) {
  const created = await call("/api/admin/subscription-links", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  return {
    item: created.body.item,
    secret: new URL(created.body.subscriptionUrl).pathname
      .replace("/sub/a/", ""),
  };
}
const pull = (env, secret) => handleSubscriptionArtifact(
  new Request(`https://sub.flinkvpn.com/sub/a/${secret}`), env, secret, "full");

test("first-pull activation shifts window and usage cycle once", async (t) => {
  const { db, env, call } = await setup(t);
  const { item, secret } = await mintLink(call, {
    label: "待激活", durationDays: 60, trafficGb: 50,
    activateOnFirstPull: true,
  });
  assert.equal(item.status, "unactivated");
  assert.equal(item.activation.state, "pending");
  assert.equal(item.activation.durationDays, 60);
  assert.equal(item.activation.generatedAt, new Date(NOW).toISOString());
  assert.equal(item.activation.activationDeadlineAt,
    new Date(NOW + 90 * DAY).toISOString());
  assert.equal(item.usageCycleStartedAt, null);
  const listed = await call("/api/admin/subscription-links");
  assert.equal(listed.body.items[0].status, "unactivated");

  // Simulate a pull after the placeholder window passed but inside
  // the 90-day activation window, with pre-activation metering that
  // must not count against the quota after activation.
  const ent = await db.prepare(
    `SELECT e.id, e.valid_from FROM platform_entitlements e
      JOIN platform_issuance_requests q ON q.entitlement_id = e.id
      JOIN platform_issued_subscription_links l ON l.request_id = q.id
      WHERE l.id = ?`).bind(item.id).first();
  await db.batch([
    db.prepare(`UPDATE platform_entitlements
      SET valid_until = '2026-12-20T00:00:00.000Z' WHERE id = ?`)
      .bind(ent.id),
    db.prepare(`UPDATE subscription_tenants
      SET expires_at = '2026-12-20T00:00:00.000Z'
      WHERE id = (SELECT tenant_ref FROM platform_issued_subscription_links
                   WHERE id = ?)`).bind(item.id),
    db.prepare(`INSERT INTO platform_usage_rollups
        (edge_credential_ref, account_id, entitlement_id, request_id,
         channel_ref, upload_bytes, download_bytes, total_bytes,
         last_observed_at, updated_at, cycle_started_at,
         cycle_baseline_upload_bytes, cycle_baseline_download_bytes,
         cycle_baseline_total_bytes)
      VALUES ('cred-act', ?, ?, ?, 'node-a', ?, ?, ?, ?, ?, ?, 0, 0, 0)`)
      .bind(item.accountId, ent.id,
        (await db.prepare(
          "SELECT request_id FROM platform_issued_subscription_links WHERE id = ?")
          .bind(item.id).first()).request_id,
        4 * 1024 ** 3, 6 * 1024 ** 3, 10 * 1024 ** 3,
        new Date(NOW).toISOString(), new Date(NOW).toISOString(),
        ent.valid_from),
  ]);
  const beforePull = Date.now();
  const rendered = await pull(env, secret);
  assert.equal(rendered.status, 200, await rendered.clone().text());
  assert.match(await rendered.text(), /proxies:/);
  const after = await db.prepare(
    `SELECT e.valid_from, e.valid_until, t.expires_at AS tenant_expires,
            p.expires_at AS portal_expires, p.valid_until AS portal_until,
            act.state, act.activated_at
       FROM platform_subscription_activations act
       JOIN platform_entitlements e ON e.id = act.entitlement_id
       JOIN subscription_tenants t ON t.id = act.tenant_id
       JOIN platform_portal_access_requests p ON p.id = act.request_id
      WHERE act.link_id = ?`).bind(item.id).first();
  assert.equal(after.state, "activated");
  assert.equal(after.activated_at, after.valid_from);
  assert.ok(Date.parse(after.valid_from) >= beforePull - 1000);
  assert.equal(Date.parse(after.valid_until) - Date.parse(after.valid_from),
    60 * DAY);
  assert.equal(after.tenant_expires, after.valid_until);
  assert.equal(after.portal_expires, after.valid_until);
  assert.equal(after.portal_until, after.valid_until);
  const rollup = await db.prepare(
    `SELECT cycle_started_at, cycle_baseline_total_bytes
       FROM platform_usage_rollups WHERE entitlement_id = ?`)
    .bind(ent.id).first();
  assert.equal(rollup.cycle_started_at, after.valid_from);
  assert.equal(rollup.cycle_baseline_total_bytes, 10 * 1024 ** 3);
  const active = await call("/api/admin/subscription-links");
  // Admin list clock is fixed at NOW, before the real activation
  // moment, so status reads pending there; activation state and
  // usage口径 are the assertions that matter.
  assert.equal(active.body.items[0].activation.state, "activated");
  assert.equal(active.body.items[0].trafficUsedBytes, 0);
  assert.equal(active.body.items[0].trafficLifetimeUsedBytes, 10 * 1024 ** 3);

  // Idempotent: a second pull shifts nothing.
  const again = await pull(env, secret);
  assert.equal(again.status, 200);
  const entAfter = await db.prepare(
    "SELECT valid_from, valid_until FROM platform_entitlements WHERE id = ?")
    .bind(ent.id).first();
  assert.equal(entAfter.valid_from, after.valid_from);
  assert.equal(entAfter.valid_until, after.valid_until);
});

test("pending link past 90 days voids on pull and by sweep", async (t) => {
  const { db, env, call } = await setup(t);
  const first = await mintLink(call, {
    label: "作废", durationDays: 360, trafficGb: 50,
    activateOnFirstPull: true,
  });
  const second = await mintLink(call, {
    label: "扫描作废", durationDays: 360, trafficGb: 50,
    activateOnFirstPull: true,
  });
  const past = new Date(NOW - DAY).toISOString();
  await db.prepare(
    `UPDATE platform_subscription_activations
        SET activation_deadline_at = ? WHERE link_id IN (?, ?)`)
    .bind(past, first.item.id, second.item.id).run();
  const listed = await call("/api/admin/subscription-links");
  assert.ok(listed.body.items.every((row) => row.status === "expired"));
  const rendered = await pull(env, first.secret);
  assert.equal(rendered.status, 200);
  assert.equal(rendered.headers.get("x-subscription-status"), "expired");
  const voided = await db.prepare(
    `SELECT act.state, e.valid_until, t.expires_at
       FROM platform_subscription_activations act
       JOIN platform_entitlements e ON e.id = act.entitlement_id
       JOIN subscription_tenants t ON t.id = act.tenant_id
      WHERE act.link_id = ?`).bind(first.item.id).first();
  assert.equal(voided.state, "voided");
  assert.equal(voided.valid_until, past);
  assert.equal(voided.expires_at, past);
  const swept = await sweepVoidExpiredActivations(db, Date.now());
  assert.equal(swept.voided, 1);
  const secondState = await db.prepare(
    "SELECT state FROM platform_subscription_activations WHERE link_id = ?")
    .bind(second.item.id).first();
  assert.equal(secondState.state, "voided");
  // Voided links cannot be revived by a terms edit.
  const edit = await call(
    `/api/admin/subscription-links/${first.item.id}/terms`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ durationDays: 60, trafficGb: 50 }),
    });
  assert.equal(edit.status, 409);
});

test("default off: mint-time start unchanged, no activation row", async (t) => {
  const { db, env, call } = await setup(t);
  const { item, secret } = await mintLink(call, {
    label: "默认", durationDays: 30, trafficGb: 50,
  });
  assert.equal(item.status, "active");
  assert.equal(item.activation, null);
  assert.equal(item.validFrom, new Date(NOW).toISOString());
  const count = await db.prepare(
    "SELECT COUNT(*) AS c FROM platform_subscription_activations").first();
  assert.equal(count.c, 0);
  const rendered = await pull(env, secret);
  assert.equal(rendered.status, 200);
  const ent = await db.prepare(
    `SELECT e.valid_from FROM platform_entitlements e
      WHERE e.account_id = ?`).bind(item.accountId).first();
  assert.equal(ent.valid_from, new Date(NOW).toISOString());
});

test("long-term + unlimited mint, drawer terms edit both states", async (t) => {
  const { db, env, call, callAs, actor } = await setup(t);
  const { item, secret } = await mintLink(call, {
    label: "长期不限量", durationDays: null, trafficGb: null,
    activateOnFirstPull: true,
  });
  assert.equal(item.status, "unactivated");
  assert.equal(item.longTerm, true);
  assert.equal(item.trafficUnlimited, true);
  assert.equal(item.trafficLimitBytes, 0);
  assert.equal(item.expiresAt, "9999-12-31T23:59:59.999Z");
  // Unactivated edit: post-activation duration, deadline unmoved.
  const edited = await call(
    `/api/admin/subscription-links/${item.id}/terms`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ durationDays: 120, trafficGb: 200 }),
    });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.equal(edited.body.item.status, "unactivated");
  assert.equal(edited.body.item.activation.durationDays, 120);
  assert.equal(edited.body.item.activation.activationDeadlineAt,
    new Date(NOW + 90 * DAY).toISOString());
  assert.equal(edited.body.item.expiresAt,
    new Date(NOW + 120 * DAY).toISOString());
  assert.equal(edited.body.item.trafficLimitBytes, 200 * 1024 ** 3);
  assert.equal(edited.body.item.trafficUnlimited, false);
  const rendered = await pull(env, secret);
  assert.equal(rendered.status, 200, await rendered.clone().text());
  const ent = await db.prepare(
    "SELECT valid_from, valid_until FROM platform_entitlements WHERE account_id = ?")
    .bind(item.accountId).first();
  assert.equal(Date.parse(ent.valid_until) - Date.parse(ent.valid_from),
    120 * DAY);
  // Activated edit: remaining validity from the edit moment (fixed
  // admin clock NOW), custom days + unlimited again.
  const reEdited = await call(
    `/api/admin/subscription-links/${item.id}/terms`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ durationDays: 45, trafficGb: null }),
    });
  assert.equal(reEdited.status, 200, JSON.stringify(reEdited.body));
  assert.equal(reEdited.body.item.expiresAt,
    new Date(NOW + 45 * DAY).toISOString());
  assert.equal(reEdited.body.item.trafficUnlimited, true);
  assert.equal(reEdited.body.item.durationDays, 45);
  // Same write boundary as mint: stale MFA cannot edit terms.
  const stale = await callAs(
    { ...actor, authTime: Math.floor(NOW / 1000) - 3600 },
    `/api/admin/subscription-links/${item.id}/terms`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ durationDays: 60, trafficGb: 50 }),
    });
  assert.equal(stale.status, 403);
  // Invalid terms are rejected without writes.
  for (const body of [
    { durationDays: 0, trafficGb: 50 },
    { durationDays: 3651, trafficGb: 50 },
    { durationDays: 60, trafficGb: 0 },
    { durationDays: 60 },
  ]) {
    const rejected = await call(
      `/api/admin/subscription-links/${item.id}/terms`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    assert.equal(rejected.status, 400, JSON.stringify(body));
  }
});

test("supply selection filters owned and third-party rendering", async (t) => {
  const { db, env, call } = await setup(t);
  const { createPortalTotpSecretProtector } = await import(
    "../../../shared/domain/security/portal-totp-verifier.mjs");
  const protector = createPortalTotpSecretProtector({
    key: env.THIRD_PARTY_SUBSCRIPTION_SECRET_KEY,
  });
  const at = new Date(NOW).toISOString();
  await db.batch([
    db.prepare(`INSERT INTO platform_edge_registered_nodes
        (node_ref, provider_ref, region_ref, role_ref, channel_refs_json,
         image_manifest_ref, release_ref, lifecycle, status,
         first_boot_packet_ref, registered_at, updated_at)
      VALUES ('physical-b', 'synth', 'JP', 'edge', '["node-b"]', 'img',
              'rel', 'active', 'active', 'boot', ?, ?)`).bind(at, at),
    db.prepare(`INSERT INTO platform_third_party_sources
        (id, name, protected_url, enabled, status, created_at, updated_at)
      VALUES ('src-1', 'synth', 'enc', 1, 'ready', ?, ?)`).bind(at, at),
    db.prepare(`INSERT INTO platform_third_party_source_tiers
        (source_id, plan_id) VALUES ('src-1', 'monthly_basic')`),
    db.prepare(`INSERT INTO platform_third_party_nodes
        (id, source_id, fingerprint, display_name, country_code, region,
         protocol, protected_config, last_seen_at, active)
      VALUES ('tp-1', 'src-1', 'fp-tp-1', 'TP One', 'JP', 'tokyo',
              'hysteria2', ?, ?, 1)`)
      .bind(protector.protect(JSON.stringify({
        name: "tp-1", host: "tp.example.com", port: 443,
        protocol: "hysteria2", type: "hysteria2",
        password: "synthetic-tp-pass", sni: "tp.example.com",
      })), at),
  ]);
  env.SUBSCRIPTION_PROXY_CONFIG_JSON = JSON.stringify({
    servers: ["node-a", "node-b"].map((name) => ({
      name, id: name, displayName: name, host: `${name}.example.com`,
      port: 443, protocol: "hysteria2", type: "hysteria2",
      password: "synthetic-pass", sni: `${name}.example.com`,
      status: "online", lifecycle: "active", channelPool: "stable",
      subscriptionBundleRef: "bundle-a", credentialMode: "per-order",
    })),
  });
  const catalog = await call("/api/admin/subscription-links");
  assert.deepEqual(catalog.body.supplyCatalog.own.map((n) => n.id),
    ["node-a", "node-b"]);
  assert.deepEqual(catalog.body.supplyCatalog.thirdParty.map((n) => n.id),
    ["tp-1"]);
  const mint = (label, supply) => mintLink(call, {
    label, durationDays: 60, trafficGb: 50,
    ...(supply === undefined ? {} : { supply }),
  });
  const yamlOf = async (secret) => {
    const rendered = await pull(env, secret);
    assert.equal(rendered.status, 200, await rendered.clone().text());
    return rendered.text();
  };
  // Default (no supply in request): everything renders.
  const all = await mint("全给");
  assert.equal(all.item.supply.own.mode, "all");
  const allYaml = await yamlOf(all.secret);
  assert.match(allYaml, /node-a\.example\.com/);
  assert.match(allYaml, /node-b\.example\.com/);
  assert.match(allYaml, /tp\.example\.com/);
  // Only owned.
  const ownOnly = await mint("只自有", {
    own: { mode: "all", ids: [] }, thirdParty: { mode: "none", ids: [] },
  });
  const ownYaml = await yamlOf(ownOnly.secret);
  assert.match(ownYaml, /node-a\.example\.com/);
  assert.doesNotMatch(ownYaml, /tp\.example\.com/);
  // Only third-party.
  const thirdOnly = await mint("只三方", {
    own: { mode: "none", ids: [] }, thirdParty: { mode: "all", ids: [] },
  });
  const thirdYaml = await yamlOf(thirdOnly.secret);
  assert.match(thirdYaml, /tp\.example\.com/);
  assert.doesNotMatch(thirdYaml, /node-a\.example\.com/);
  assert.doesNotMatch(thirdYaml, /node-b\.example\.com/);
  // Single-node fine selection in both categories.
  const fine = await mint("细选", {
    own: { mode: "list", ids: ["node-b"] },
    thirdParty: { mode: "list", ids: ["tp-1"] },
  });
  const fineYaml = await yamlOf(fine.secret);
  assert.match(fineYaml, /node-b\.example\.com/);
  assert.doesNotMatch(fineYaml, /node-a\.example\.com/);
  assert.match(fineYaml, /tp\.example\.com/);
  // All unchecked and unknown ids are rejected without minting.
  for (const supply of [
    { own: { mode: "none", ids: [] }, thirdParty: { mode: "none", ids: [] } },
    { own: { mode: "list", ids: ["node-zzz"] },
      thirdParty: { mode: "none", ids: [] } },
    { own: { mode: "list", ids: [] }, thirdParty: { mode: "all", ids: [] } },
  ]) {
    const rejected = await call("/api/admin/subscription-links", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        label: "拦截", durationDays: 60, trafficGb: 50, supply,
      }),
    });
    assert.equal(rejected.status, 400, JSON.stringify(supply));
  }
  // Editing supply takes effect on the next pull.
  const edited = await call(
    `/api/admin/subscription-links/${all.item.id}/terms`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        durationDays: 60, trafficGb: 50,
        supply: {
          own: { mode: "none", ids: [] },
          thirdParty: { mode: "all", ids: [] },
        },
      }),
    });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.equal(edited.body.item.supply.own.mode, "none");
  const afterEdit = await yamlOf(all.secret);
  assert.match(afterEdit, /tp\.example\.com/);
  assert.doesNotMatch(afterEdit, /node-a\.example\.com/);
});

test("terms edit racing first-pull activation or void returns 409, writes nothing", async (t) => {
  const { db, env, call, actor } = await setup(t);
  const options = { now: NOW, sessionValidator: async () => ({ actor }) };
  // Flip the activation state inside the edit's write batch, i.e.
  // after editLinkTerms read the row as pending: the exact race
  // window a first pull / deadline void can land in.
  const editRacing = async (item, flipSql) => {
    let flipped = false;
    const racingDb = {
      prepare: (sql) => db.prepare(sql),
      batch: async (statements) => {
        if (!flipped) {
          flipped = true;
          for (const sql of flipSql) await db.prepare(sql).bind(item.id).run();
        }
        return db.batch(statements);
      },
    };
    const response = await handleAdminBackend(
      new Request(
        `https://admin.test/api/admin/subscription-links/${item.id}/terms`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({
            durationDays: 360, trafficGb: 500,
            supply: {
              own: { mode: "list", ids: ["node-a"] },
              thirdParty: { mode: "none", ids: [] },
            },
          }),
        }),
      { ...env, CONTROL_DB: racingDb }, options);
    return { status: response.status, body: await response.json() };
  };
  const windowOf = (id) => db.prepare(
    `SELECT e.valid_from, e.valid_until, e.traffic_limit_bytes,
            act.state, act.duration_days
       FROM platform_subscription_activations act
       JOIN platform_entitlements e ON e.id = act.entitlement_id
      WHERE act.link_id = ?`).bind(id).first();

  // Activated mid-edit: the shifted window must survive untouched.
  const pulled = await mintLink(call, {
    label: "竞态激活", durationDays: 60, trafficGb: 50,
    activateOnFirstPull: true,
  });
  const activatedAt = new Date(NOW + DAY).toISOString();
  const shiftedUntil = new Date(NOW + 61 * DAY).toISOString();
  const raceActivated = await editRacing(pulled.item, [
    `UPDATE platform_subscription_activations
        SET state = 'activated', activated_at = '${activatedAt}'
      WHERE link_id = ?`,
    `UPDATE platform_entitlements
        SET valid_from = '${activatedAt}', valid_until = '${shiftedUntil}'
      WHERE id = (SELECT entitlement_id
                    FROM platform_subscription_activations
                   WHERE link_id = ?)`,
  ]);
  assert.equal(raceActivated.status, 409, JSON.stringify(raceActivated.body));
  assert.equal(raceActivated.body.error, "activation_state_changed");
  const afterPull = await windowOf(pulled.item.id);
  assert.equal(afterPull.state, "activated");
  assert.equal(afterPull.valid_from, activatedAt);
  assert.equal(afterPull.valid_until, shiftedUntil);
  assert.equal(afterPull.traffic_limit_bytes, 50 * 1024 ** 3);
  assert.equal(afterPull.duration_days, 60);

  // Voided mid-edit: the cut window must not be written back.
  const voided = await mintLink(call, {
    label: "竞态作废", durationDays: 60, trafficGb: 50,
    activateOnFirstPull: true,
  });
  const deadline = new Date(NOW + 90 * DAY).toISOString();
  const raceVoided = await editRacing(voided.item, [
    `UPDATE platform_subscription_activations
        SET state = 'voided', voided_at = '${deadline}'
      WHERE link_id = ?`,
    `UPDATE platform_entitlements SET valid_until = '${deadline}'
      WHERE id = (SELECT entitlement_id
                    FROM platform_subscription_activations
                   WHERE link_id = ?)`,
  ]);
  assert.equal(raceVoided.status, 409, JSON.stringify(raceVoided.body));
  assert.equal(raceVoided.body.error, "activation_state_changed");
  const afterVoid = await windowOf(voided.item.id);
  assert.equal(afterVoid.state, "voided");
  assert.equal(afterVoid.valid_until, deadline);
  assert.equal(afterVoid.duration_days, 60);

  // Neither race rewrote the mint-time supply row or left an audit.
  const supplyRows = await db.prepare(
    `SELECT own_mode, third_party_mode FROM platform_subscription_supply
      WHERE link_id IN (?, ?)`).bind(pulled.item.id, voided.item.id).all();
  assert.deepEqual(supplyRows.results, [
    { own_mode: "all", third_party_mode: "all" },
    { own_mode: "all", third_party_mode: "all" },
  ]);
  const auditRows = await db.prepare(
    `SELECT COUNT(*) AS n FROM subscription_audit_events
      WHERE action = 'admin_link_terms_edited'`).first();
  assert.equal(auditRows.n, 0);
});

test("supply/activation read errors fail render 503; missing table still tolerated", async (t) => {
  const { db, env, call } = await setup(t);
  const { secret } = await mintLink(call, {
    label: "读容错", durationDays: 60, trafficGb: 50,
    supply: {
      own: { mode: "list", ids: ["node-a"] },
      thirdParty: { mode: "none", ids: [] },
    },
  });
  const failingDb = (table, error) => ({
    prepare: (sql) => {
      if (!sql.includes(table)) return db.prepare(sql);
      const stub = {
        bind: () => stub,
        first: async () => { throw error; },
        all: async () => { throw error; },
        run: async () => { throw error; },
      };
      return stub;
    },
    batch: (statements) => db.batch(statements),
  });
  const generic = new Error("D1_ERROR: internal error");
  for (const table of [
    "platform_subscription_activations", "platform_subscription_supply",
  ]) {
    const rendered = await pull(
      { ...env, CONTROL_DB: failingDb(table, generic) }, secret);
    assert.equal(rendered.status, 503, table);
  }
  // Pre-migration missing tables keep the old default rendering.
  for (const table of [
    "platform_subscription_activations", "platform_subscription_supply",
  ]) {
    const rendered = await pull(
      { ...env, CONTROL_DB: failingDb(
        table, new Error(`no such table: ${table}`)) }, secret);
    assert.equal(rendered.status, 200, table);
    assert.match(await rendered.text(), /node-a\.example\.com/);
  }
});

test("on-demand list paging/filter/search, metrics, detail", async (t) => {
  const { call } = await setup(t);
  const mint = async (label, extra = {}) => {
    const res = await call("/api/admin/subscription-links", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        label, durationDays: 30, trafficGb: 50, nodeId: "physical-a",
        ...extra,
      }),
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.item;
  };
  const a = await mint("渠道甲");
  const b = await mint("渠道乙");
  const c = await mint("待激活丙", { activateOnFirstPull: true });

  // Page 1 of 2 + cursor to page 2; total is the filtered total.
  const page1 = await call("/api/admin/subscription-links?limit=2");
  assert.equal(page1.status, 200, JSON.stringify(page1.body));
  assert.equal(page1.body.total, 3);
  assert.equal(page1.body.items.length, 2);
  assert.ok(page1.body.nextCursor);
  assert.ok(page1.body.supplyCatalog.own.length > 0);
  // Aggregates ride the first page (relay cannot gain routes on
  // the Hobby function cap): platform totals, not the page's.
  assert.equal(page1.body.metrics.total, 3);
  assert.equal(page1.body.metrics.active, 2);
  assert.equal(page1.body.metrics.unactivated, 1);
  const page2 = await call(
    `/api/admin/subscription-links?limit=2&cursor=${
      encodeURIComponent(page1.body.nextCursor)}`);
  assert.equal(page2.body.items.length, 1);
  assert.equal(page2.body.nextCursor, null);
  assert.deepEqual(page2.body.supplyCatalog, { own: [], thirdParty: [] });
  const pagedIds = [...page1.body.items, ...page2.body.items]
    .map((item) => item.id).sort();
  assert.deepEqual(pagedIds, [a.id, b.id, c.id].sort());

  // Server filters/search mirror the workspace semantics.
  const unactivated = await call(
    "/api/admin/subscription-links?status=unactivated");
  assert.deepEqual(unactivated.body.items.map((i) => i.id), [c.id]);
  assert.equal(unactivated.body.total, 1);
  // Filtered first page still carries unfiltered aggregates.
  assert.equal(unactivated.body.metrics.total, 3);
  const searched = await call(
    `/api/admin/subscription-links?q=${encodeURIComponent("渠道")}`);
  assert.equal(searched.body.total, 2);
  const firstPull = await call(
    "/api/admin/subscription-links?startMode=first_pull"
    + "&activationStage=unactivated&source=admin_generated_link");
  assert.deepEqual(firstPull.body.items.map((i) => i.id), [c.id]);
  const mintTime = await call(
    "/api/admin/subscription-links?startMode=mint_time");
  assert.equal(mintTime.body.total, 2);
  const attention = await call(
    "/api/admin/subscription-links?attention=1");
  assert.equal(attention.body.total, 0);

  // Metrics: platform true totals, six status buckets reconcile.
  const metrics = await call("/api/admin/subscription-links/metrics");
  assert.equal(metrics.status, 200, JSON.stringify(metrics.body));
  assert.equal(metrics.body.metrics.total, 3);
  assert.equal(metrics.body.metrics.active, 2);
  assert.equal(metrics.body.metrics.unactivated, 1);
  assert.equal(metrics.body.metrics.attention, 0);
  assert.equal(metrics.body.metrics.cycleUsedBytes, 0);
  assert.deepEqual(metrics.body.metrics.sources, ["admin_generated_link"]);
  const bucketSum = Object.values(metrics.body.metrics.statusCounts)
    .reduce((sum, n) => sum + n, 0);
  assert.equal(bucketSum, 3);

  // Detail single-pull; unknown id 404s; metrics is not an id.
  const detail = await call(`/api/admin/subscription-links/${a.id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.item.id, a.id);
  assert.equal(detail.body.item.label, "渠道甲");
  const missing = await call(
    "/api/admin/subscription-links/admlink_00000000000000000000000000000000");
  assert.equal(missing.status, 404);

  // Bad query shapes are 400, never a silent full list.
  for (const bad of [
    "/api/admin/subscription-links?limit=0",
    "/api/admin/subscription-links?limit=201",
    "/api/admin/subscription-links?limit=abc",
    "/api/admin/subscription-links?cursor=not-a-cursor",
    "/api/admin/subscription-links?status=nope",
    "/api/admin/subscription-links?attention=0",
    "/api/admin/subscription-links?startMode=nope",
    "/api/admin/subscription-links?activationStage=nope",
    "/api/admin/subscription-links?limit=2&limit=3",
    "/api/admin/subscription-links/metrics?limit=2",
    `/api/admin/subscription-links/${a.id}?limit=2`,
  ]) {
    const rejected = await call(bad);
    assert.equal(rejected.status, 400, bad);
  }
});
