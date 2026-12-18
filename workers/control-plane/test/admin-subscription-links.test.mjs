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
   VALUES ('node-a', 'synth', 'JP', 'edge', '["node-a"]', 'img', 'rel',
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
  const actor = {
    subject: "admin-1", accountRef: "cognito-admin:admin-1",
    scopes: ["admin"], authTime: Math.floor(NOW / 1000) - 60,
    expiresAt: Math.floor(NOW / 1000) + 3600,
  };
  const options = { now: NOW, sessionValidator: async () => ({ actor }) };
  const call = async (path, init = {}) => {
    const response = await handleAdminBackend(
      new Request(`https://admin.test${path}`, init), env, options);
    return { status: response.status, body: await response.json() };
  };
  return { db, env, call };
}

test("mint, render with quota header, list, disable", async (t) => {
  const { env, call } = await setup(t);
  const created = await call("/api/admin/subscription-links", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      label: "测试链接", durationDays: 30, trafficGb: 50, nodeId: "node-a",
    }),
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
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
  assert.deepEqual(listed.body.nodes, [{ id: "node-a", region: "JP" }]);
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
    db.prepare(`INSERT INTO platform_usage_rollups(edge_credential_ref, account_id,
        entitlement_id, request_id, channel_ref, upload_bytes, download_bytes,
        total_bytes, last_observed_at, updated_at)
      VALUES ('cred-1', 'user-1', 'ent-gift', 'req-gift', 'node-a', 1, 2, ?, ?, ?)`)
      .bind(25 * 1024 ** 3, at, at),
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
  assert.equal(item.createdAt, at);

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
    { label: "", durationDays: 30, trafficGb: 50, nodeId: "node-a" },
    { label: "x", durationDays: 0, trafficGb: 50, nodeId: "node-a" },
    { label: "x", durationDays: 30, trafficGb: 0, nodeId: "node-a" },
    { label: "x", durationDays: 30, trafficGb: 50, nodeId: "nope" },
    { label: "x", durationDays: 30, trafficGb: 50, nodeId: "node-a", extra: 1 },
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
  ]);
  const listed = await call("/api/admin/subscription-links");
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  const byId = Object.fromEntries(listed.body.items.map((row) => [row.id, row]));
  assert.equal(byId["link-yearly"].trafficUsedBytes, 133 * gib);
  assert.equal(byId["link-yearly"].trafficLifetimeUsedBytes, 1233 * gib);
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
