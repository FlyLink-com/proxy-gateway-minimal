import test from "node:test";
import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fixture } from "./fixtures/checkout-fixture.mjs";
import { splitMigrationStatements } from "./helpers.mjs";
import {
  handleSubscriptionArtifact, handleSubscriptionStatus, handleSubscriptionToken,
} from "../src/subscription-runtime-routes.mjs";
import { distributeSubscriptionIsolated } from "../src/commerce/subscription-metering-isolated.mjs";
import { resetSlopeLedgerTableCache } from "../src/slope-billing.mjs";

globalThis.crypto ??= webcrypto;

// Subscription takeover batch: runtime rendering from D1 tenants/
// artifacts, 0010 runtime+third-party DDL, and production gateMode
// for distribution. Synthetic fixture D1 only; no real node config,
// token, or account data.

const sha256 = (v) => createHash("sha256").update(v).digest("hex");
const PROXY_CONFIG = JSON.stringify({
  servers: [{
    name: "node-a", id: "node-a", displayName: "Node A", host: "node-a.example.com",
    port: 443, protocol: "hysteria2", type: "hysteria2", password: "synthetic-pass",
    sni: "node-a.example.com", status: "online", lifecycle: "active",
    channelPool: "stable", subscriptionBundleRef: "bundle-a",
  }],
});

async function setup(t) {
  const f = await fixture(t);
  for (const name of ["0003_agent_protocol_slice.sql",
    "0009_subscription_metering_slice.sql",
    "0010_subscription_runtime_distribution.sql",
    "0013_usage_rollup_cycle_baseline.sql"]) {
    const sql = await readFile(new URL("../migrations/" + name, import.meta.url), "utf8");
    await f.db.batch(splitMigrationStatements(sql).map((s) => f.db.prepare(s)));
  }
  const now = new Date().toISOString();
  const future = new Date(Date.now() + 30 * 86_400_000).toISOString();
  const past = new Date(Date.now() - 86_400_000).toISOString();
  await f.db.batch([
    f.db.prepare(`INSERT INTO subscription_tenants VALUES
      ('tenant1','Tenant One','active',?,'','node-a','shared-node',?,'pgsub_synth',NULL,?,?)`)
      .bind(future, sha256("pgsub_synthetic-token"), now, now),
    f.db.prepare(`INSERT INTO subscription_tenants VALUES
      ('tenant2','Tenant Two','active',?,'','node-a','shared-node',?,'pgsub_synth',NULL,?,?)`)
      .bind(past, sha256("pgsub_expired-token"), now, now),
    f.db.prepare(`INSERT INTO subscription_artifacts
      (id,tenant_id,artifact_hash,artifact_prefix,status,refresh_count,created_at,updated_at)
      VALUES ('art1','tenant1',?,'synth-art','active',0,?,?)`)
      .bind(sha256("synthetic-artifact-secret"), now, now),
    f.db.prepare(`INSERT INTO subscription_artifacts
      (id,tenant_id,artifact_hash,artifact_prefix,status,refresh_count,created_at,updated_at)
      VALUES ('art2','tenant2',?,'synth-art','active',0,?,?)`)
      .bind(sha256("expired-artifact-secret"), now, now),
    f.db.prepare(`INSERT INTO subscription_artifacts
      (id,tenant_id,artifact_hash,artifact_prefix,status,refresh_count,created_at,updated_at)
      VALUES ('art3','tenant1',?,'synth-art','revoked',0,?,?)`)
      .bind(sha256("revoked-artifact-secret"), now, now),
  ]);
  const env = {
    CONTROL_DB: f.db,
    BUSINESS_WRITE_ISOLATION_MODE: "synthetic_only",
    SUBSCRIPTION_PROXY_CONFIG_JSON: PROXY_CONFIG,
  };
  return { ...f, env };
}

const get = (path) => new Request("https://worker.test" + path);

test("0010 creates runtime and third-party tables", async (t) => {
  const { db } = await setup(t);
  const rows = await db.prepare(
    `SELECT name FROM sqlite_master WHERE type='table' AND name IN
     ('subscription_tenants','subscription_artifacts','subscription_temp_links',
      'subscription_audit_events','platform_third_party_sources',
      'platform_third_party_source_tiers','platform_third_party_nodes',
      'platform_subscription_distribution_policy',
      'platform_subscription_distribution_routes',
      'platform_subscription_distribution_owned')`).all();
  assert.equal(rows.results.length, 10);
});

test("artifact rendering: active yaml, expired notice, revoked 410, unknown 404", async (t) => {
  const { env } = await setup(t);
  const ok = await handleSubscriptionArtifact(
    get("/sub/a/synthetic-artifact-secret"), env, "synthetic-artifact-secret", "full");
  assert.equal(ok.status, 200, await ok.clone().text());
  const yaml = await ok.text();
  assert.match(yaml, /proxies:/);
  assert.match(ok.headers.get("subscription-userinfo") || "", /expire=\d+/);
  assert.equal(ok.headers.get("profile-title"), "FLINK VPN");
  assert.equal(ok.headers.get("profile-update-interval"), "1");
  assert.match(ok.headers.get("content-disposition") || "",
    /attachment; filename="FLINK VPN\.yaml"/);

  const provider = await handleSubscriptionArtifact(
    get("/sub/a/synthetic-artifact-secret/provider.yaml"), env,
    "synthetic-artifact-secret", "provider");
  assert.equal(provider.status, 200);
  assert.match(await provider.text(), /\nproxies:/);

  const expired = await handleSubscriptionArtifact(
    get("/sub/a/expired-artifact-secret"), env, "expired-artifact-secret", "full");
  assert.equal(expired.status, 200);
  assert.equal(expired.headers.get("x-subscription-status"), "expired");
  assert.equal(expired.headers.get("profile-title"), "FLINK VPN");
  assert.equal(expired.headers.get("profile-update-interval"), "1");
  assert.match(expired.headers.get("content-disposition") || "",
    /attachment; filename="FLINK VPN\.yaml"/);
  assert.doesNotMatch(await expired.text(), /node-a\.example\.com/);

  const revoked = await handleSubscriptionArtifact(
    get("/sub/a/revoked-artifact-secret"), env, "revoked-artifact-secret", "full");
  assert.equal(revoked.status, 410);

  const unknown = await handleSubscriptionArtifact(
    get("/sub/a/nope"), env, "nope", "full");
  assert.equal(unknown.status, 404);
});

test("subscription-userinfo carries cycle usage and quota via safe tenant ref", async (t) => {
  const { db, env } = await setup(t);
  const now = new Date().toISOString();
  const past = new Date(Date.now() - 10 * 86_400_000).toISOString();
  const future = new Date(Date.now() + 355 * 86_400_000).toISOString();
  const safeRef = "tenantref_" + sha256("tenant1").slice(0, 16);
  await db.batch([
    db.prepare(`CREATE TABLE platform_entitlements (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL, plan TEXT NOT NULL,
      status TEXT NOT NULL, valid_from TEXT NOT NULL, valid_until TEXT NOT NULL,
      traffic_limit_bytes INTEGER NOT NULL DEFAULT 0)`),
    db.prepare(`CREATE TABLE platform_portal_access_requests (
      id TEXT PRIMARY KEY, status TEXT, tenant_id TEXT,
      edge_credential_ref TEXT)`),
  ]);
  await db.batch([
    db.prepare(`INSERT INTO platform_entitlements VALUES
      ('ent-ui','acct','offerv_plan_365d_200gb_monthly_v1','active',?,?,?)`)
      .bind(past, future, 200 * 1024 ** 3),
    db.prepare(`INSERT INTO platform_issuance_requests
      (id,account_id,entitlement_id,approval_ref,status,quantity,node_id,purpose,requested_by_ref,created_at,updated_at)
      VALUES ('req-ui','acct','ent-ui','appr','issued',1,'node-a','subscription','fixture',?,?)`)
      .bind(now, now),
    // Production links carry the safe alias form, never the raw tenant id.
    db.prepare(`INSERT INTO platform_issued_subscription_links
      (id,request_id,tenant_ref,artifact_ref,status,created_at,updated_at)
      VALUES ('link-ui','req-ui',?,'art1','active',?,?)`).bind(safeRef, now, now),
    db.prepare(`INSERT INTO platform_portal_access_requests VALUES
      ('req-ui','delivered','tenant1','cred-ui')`),
    db.prepare(`INSERT INTO platform_usage_samples
      (id,source_ref,channel_ref,edge_credential_ref,account_id,entitlement_id,
       request_id,observed_at,interval_started_at,interval_ended_at,
       upload_bytes,download_bytes,total_bytes,sample_digest,created_at)
      VALUES ('s-ui','src','chan','cred-ui','acct','ent-ui','req-ui',?,?,?,111,222,333,'digest-ui',?)`)
      .bind(now, now, now, now),
    // Baselined row: cycle started at valid_from, zero baseline, so
    // the whole cumulative is current-cycle usage.
    db.prepare(`INSERT INTO platform_usage_rollups
      (edge_credential_ref,account_id,entitlement_id,request_id,channel_ref,
       upload_bytes,download_bytes,total_bytes,last_observed_at,updated_at,
       cycle_started_at,cycle_baseline_upload_bytes,
       cycle_baseline_download_bytes,cycle_baseline_total_bytes)
      VALUES ('cred-ui','acct','ent-ui','req-ui','chan',1000,2000,3000,?,?,?,0,0,0)`)
      .bind(now, now, past),
    // Legacy row (no baseline) with TB-scale history on the same
    // entitlement: display isolation keeps it out of userinfo.
    db.prepare(`INSERT INTO platform_usage_rollups
      (edge_credential_ref,account_id,entitlement_id,request_id,channel_ref,
       upload_bytes,download_bytes,total_bytes,last_observed_at,updated_at)
      VALUES ('cred-ui-legacy','acct','ent-ui','req-ui','chan2',
        4000000000000,16000000000000,20000000000000,?,?)`)
      .bind(now, now),
  ]);
  const ok = await handleSubscriptionArtifact(
    get("/sub/a/synthetic-artifact-secret"), env, "synthetic-artifact-secret", "full");
  assert.equal(ok.status, 200, await ok.clone().text());
  assert.match(ok.headers.get("subscription-userinfo") || "",
    new RegExp(`^upload=1000; download=2000; total=${200 * 1024 ** 3}; expire=\\d+$`));
});

test("token rendering and status; closed switch and missing config fail closed", async (t) => {
  const { env } = await setup(t);
  const ok = await handleSubscriptionToken(
    get("/sub/clash.yaml?token=pgsub_synthetic-token"), env);
  assert.equal(ok.status, 200, await ok.clone().text());
  const bad = await handleSubscriptionToken(get("/sub/clash.yaml?token=wrong"), env);
  assert.equal(bad.status, 401);
  const status = await handleSubscriptionStatus(get("/api/subscription/status"), env);
  assert.equal(status.status, 200);

  const closed = {
    ...env, BUSINESS_WRITE_ISOLATION_MODE: "production",
    BUSINESS_WRITE_PRODUCTION_ENABLED: "true",
    SUBSCRIPTION_WRITE_PRODUCTION_ENABLED: "false",
  };
  assert.equal((await handleSubscriptionArtifact(
    get("/sub/a/synthetic-artifact-secret"), closed,
    "synthetic-artifact-secret", "full")).status, 503);
  const noConfig = { ...env, SUBSCRIPTION_PROXY_CONFIG_JSON: "" };
  assert.equal((await handleSubscriptionArtifact(
    get("/sub/a/synthetic-artifact-secret"), noConfig,
    "synthetic-artifact-secret", "full")).status, 503);
});

test("distribution production gateMode writes without synthetic marker", async (t) => {
  const { db } = await setup(t);
  const now = new Date().toISOString();
  const validUntil = new Date(Date.now() + 86_400_000).toISOString();
  await db.batch([
    db.prepare(`CREATE TABLE platform_entitlements (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL, plan TEXT NOT NULL,
      status TEXT NOT NULL, valid_from TEXT NOT NULL, valid_until TEXT NOT NULL,
      max_artifacts INTEGER NOT NULL DEFAULT 1, max_devices INTEGER NOT NULL DEFAULT 1,
      traffic_limit_bytes INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`),
  ]);
  await db.batch([
    db.prepare(`INSERT INTO platform_entitlements VALUES
      ('ent1','acct','data_pack','active','2026-01-01T00:00:00.000Z',?,1,1,1000,?,?)`)
      .bind(validUntil, now, now),
    db.prepare(`INSERT INTO platform_edge_registered_nodes VALUES
      ('node1','provider1','region1','edge','["chan1"]','image1','release1',
       'active','active','packet1',?,?,'{}')`).bind(now, now),
  ]);
  // Production D1 carries no synthetic marker table content for this
  // path: drop the fixture marker so production mode is the only way.
  await db.prepare("DELETE FROM checkout_candidate_marker").run().catch(() => {});
  const result = await distributeSubscriptionIsolated({
    db, epoch: 21, gateMode: "production", accountId: "acct", entitlementId: "ent1",
    nodeRef: "node1", channelRef: "chan1", edgeCredentialRef: "cred1",
    materialDigest: sha256("synthetic-material"),
    idempotencyKey: "distribute-prod-key-0001",
  });
  assert.equal(result.notificationStatus, "pending");
  assert.equal(result.replayed, false);
  // Synthetic mode must now refuse (marker gone).
  await assert.rejects(() => distributeSubscriptionIsolated({
    db, epoch: 21, gateMode: "synthetic", accountId: "acct", entitlementId: "ent1",
    nodeRef: "node1", channelRef: "chan1", edgeCredentialRef: "cred1",
    materialDigest: sha256("synthetic-material"),
    idempotencyKey: "distribute-synth-key-0002",
  }), /checkout_isolation_required/);
});

test("third-party blob decrypts and appends for bound plan; missing secret fails closed", async (t) => {
  const { db, env } = await setup(t);
  const { createPortalTotpSecretProtector } = await import(
    "../../../shared/domain/security/portal-totp-verifier.mjs");
  const key = "ab".repeat(32);
  const protector = createPortalTotpSecretProtector({ key });
  const now = new Date().toISOString();
  const future = new Date(Date.now() + 30 * 86_400_000).toISOString();
  const past = new Date(Date.now() - 86_400_000).toISOString();
  await db.batch([
    db.prepare(`CREATE TABLE platform_entitlements (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL, plan TEXT NOT NULL,
      status TEXT NOT NULL, valid_from TEXT NOT NULL, valid_until TEXT NOT NULL,
      traffic_limit_bytes INTEGER NOT NULL DEFAULT 0)`),
    db.prepare(`CREATE TABLE platform_portal_access_requests (
      id TEXT PRIMARY KEY, status TEXT, tenant_id TEXT)`),
  ]);
  const nodeConfig = JSON.stringify({
    name: "tp-one", displayName: "TP One", host: "tp.example.com", port: 443,
    protocol: "hysteria2", type: "hysteria2", password: "synthetic-tp-pass",
    sni: "tp.example.com",
  });
  await db.batch([
    db.prepare(`INSERT INTO platform_entitlements VALUES
      ('ent-tp','acct','offerv_plan_30d_50gb_monthly_v1','active',?,?,?)`)
      .bind(past, future, 50 * 1024 ** 3),
    db.prepare(`INSERT INTO platform_issuance_requests
      (id,account_id,entitlement_id,approval_ref,status,quantity,node_id,purpose,requested_by_ref,created_at,updated_at)
      VALUES ('req-tp','acct','ent-tp','appr','issued',1,'node-a','subscription','fixture',?,?)`)
      .bind(now, now),
    db.prepare(`INSERT INTO platform_issued_subscription_links
      (id,request_id,tenant_ref,artifact_ref,status,created_at,updated_at)
      VALUES ('link-tp','req-tp','tenant1','art1','active',?,?)`).bind(now, now),
    db.prepare(`INSERT INTO platform_third_party_sources
      (id,name,protected_url,enabled,status,created_at,updated_at)
      VALUES ('src1','Source One','v2:synthetic',1,'ready',?,?)`).bind(now, now),
    db.prepare(`INSERT INTO platform_third_party_source_tiers VALUES ('src1','monthly_basic')`),
    db.prepare(`INSERT INTO platform_third_party_nodes
      (id,source_id,fingerprint,display_name,country_code,region,protocol,protected_config,last_seen_at,active)
      VALUES ('tpnode_00000000000000000000000000000001','src1','fp1','TP One','JP','JP','hysteria2',?,?,1)`)
      .bind(protector.protect(nodeConfig), now),
  ]);
  const withSecret = { ...env, THIRD_PARTY_SUBSCRIPTION_SECRET_KEY: key,
    SUBSCRIPTION_PUBLIC_BASE_URL: "https://sub.example.com" };
  const ok = await handleSubscriptionArtifact(
    get("/sub/a/synthetic-artifact-secret"), withSecret, "synthetic-artifact-secret", "full");
  assert.equal(ok.status, 200, await ok.clone().text());
  const yaml = await ok.text();
  assert.match(yaml, /tp\.example\.com/);
  assert.match(yaml, /\[3P\] JP 1/);
  const profile = await handleSubscriptionArtifact(
    get("/sub/a/synthetic-artifact-secret/profile.yaml"), withSecret,
    "synthetic-artifact-secret", "profile");
  assert.equal(profile.status, 200);
  assert.match(await profile.text(), /tp\.example\.com/);
  const noSecret = await handleSubscriptionArtifact(
    get("/sub/a/synthetic-artifact-secret"), env, "synthetic-artifact-secret", "full");
  assert.equal(noSecret.status, 503);
});

test("per-order node renders with tenant material from D1, 403 without", async (t) => {
  const { db, env } = await setup(t);
  const sql = await readFile(new URL(
    "../migrations/0012_subscription_credential_materials.sql", import.meta.url), "utf8");
  await db.batch(splitMigrationStatements(sql).map((s) => db.prepare(s)));
  const { createPortalTotpSecretProtector } = await import(
    "../../../shared/domain/security/portal-totp-verifier.mjs");
  const key = "cd".repeat(32);
  const protector = createPortalTotpSecretProtector({ key });
  const now = new Date().toISOString();
  await db.batch([
    db.prepare(`CREATE TABLE platform_portal_edge_credentials (
      request_id TEXT, edge_channel_ref TEXT, edge_credential_ref TEXT,
      edge_material_digest TEXT, ordinal INTEGER)`),
    db.prepare(`CREATE TABLE platform_portal_access_requests (
      id TEXT PRIMARY KEY, tenant_id TEXT)`),
    db.prepare(`INSERT INTO platform_portal_access_requests VALUES ('req1','tenant1')`),
    db.prepare(`INSERT INTO platform_portal_edge_credentials
      VALUES ('req1','node-a','cred1','sha256:x',0)`),
    db.prepare(`INSERT INTO subscription_credential_materials VALUES (?,?,?,?,?)`)
      .bind("cred1", "sha256:x", protector.protect(JSON.stringify(
        { uuid: "11111111-2222-3333-4444-555555555555", password: "synthetic-material-pass" })),
        now, now),
  ]);
  const perOrder = JSON.stringify({ servers: [{
    name: "node-a", id: "node-a", displayName: "Node A", host: "node-a.example.com",
    port: 443, protocol: "hysteria2", type: "hysteria2", password: "shared-pass",
    sni: "node-a.example.com", status: "online", lifecycle: "active",
    channelPool: "stable", subscriptionBundleRef: "bundle-a",
    credentialMode: "per-order",
  }] });
  const withMaterial = { ...env, SUBSCRIPTION_PROXY_CONFIG_JSON: perOrder,
    THIRD_PARTY_SUBSCRIPTION_SECRET_KEY: key };
  const ok = await handleSubscriptionArtifact(
    get("/sub/a/synthetic-artifact-secret"), withMaterial, "synthetic-artifact-secret", "full");
  assert.equal(ok.status, 200, await ok.clone().text());
  assert.match(await ok.text(), /cred1:synthetic-material-pass/);
  const noMaterial = { ...env, SUBSCRIPTION_PROXY_CONFIG_JSON: perOrder };
  const denied = await handleSubscriptionArtifact(
    get("/sub/a/synthetic-artifact-secret"), noMaterial, "synthetic-artifact-secret", "full");
  assert.equal(denied.status, 403);
});

test("unresolved placeholder REALITY key node dropped, valid key renders", async (t) => {
  const { env } = await setup(t);
  const base = {
    port: 443, protocol: "vless", type: "vless",
    uuid: "11111111-2222-3333-4444-555555555555", tls: true,
    serverName: "node.example.com", status: "online", lifecycle: "active",
    channelPool: "stable", subscriptionBundleRef: "bundle-a",
  };
  const placeholder = JSON.stringify({ servers: [
    { ...base, name: "node-a", id: "node-a", displayName: "Node A",
      host: "node-a.example.com",
      realityOpts: { publicKey: "${VULTR_VLESS_REALITY_PUBLIC_KEY}",
        shortId: "${VULTR_VLESS_REALITY_SHORT_ID}" } },
    { name: "node-b", id: "node-b", displayName: "Node B",
      host: "node-b.example.com", port: 443, protocol: "hysteria2",
      type: "hysteria2", password: "synthetic-pass", sni: "node-b.example.com",
      status: "online", lifecycle: "active", channelPool: "stable",
      subscriptionBundleRef: "bundle-a" },
  ] });
  const dropped = await handleSubscriptionArtifact(
    get("/sub/a/synthetic-artifact-secret"),
    { ...env, SUBSCRIPTION_PROXY_CONFIG_JSON: placeholder },
    "synthetic-artifact-secret", "full");
  assert.equal(dropped.status, 200, await dropped.clone().text());
  const droppedYaml = await dropped.text();
  assert.doesNotMatch(droppedYaml, /\$\{/);
  assert.doesNotMatch(droppedYaml, /reality-opts/);
  assert.match(droppedYaml, /node-b\.example\.com/);

  const valid = JSON.stringify({ servers: [
    { ...base, name: "node-a", id: "node-a", displayName: "Node A",
      host: "node-a.example.com",
      realityOpts: { publicKey: "A".repeat(43), shortId: "0123abcd" } },
  ] });
  const ok = await handleSubscriptionArtifact(
    get("/sub/a/synthetic-artifact-secret"),
    { ...env, SUBSCRIPTION_PROXY_CONFIG_JSON: valid },
    "synthetic-artifact-secret", "full");
  assert.equal(ok.status, 200, await ok.clone().text());
  assert.match(await ok.text(), /public-key: "?A{43}"?/);
});

// Quota-exhausted distribution stop: rendering must cut owned AND
// third-party nodes (third-party traffic is unmetered, so distribution
// is the only stop), in full/profile/provider forms, with the real
// subscription-userinfo. Legacy rollups without a cycle baseline
// contribute zero known bytes and must not false-stop.
async function seedQuotaBinding(db, { limitBytes, rollups }) {
  const now = new Date().toISOString();
  const past = new Date(Date.now() - 10 * 86_400_000).toISOString();
  const future = new Date(Date.now() + 355 * 86_400_000).toISOString();
  const safeRef = "tenantref_" + sha256("tenant1").slice(0, 16);
  await db.batch([
    db.prepare(`CREATE TABLE platform_entitlements (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL, plan TEXT NOT NULL,
      status TEXT NOT NULL, valid_from TEXT NOT NULL, valid_until TEXT NOT NULL,
      traffic_limit_bytes INTEGER NOT NULL DEFAULT 0)`),
    db.prepare(`CREATE TABLE platform_portal_access_requests (
      id TEXT PRIMARY KEY, status TEXT, tenant_id TEXT,
      edge_credential_ref TEXT)`),
  ]);
  await db.batch([
    db.prepare(`INSERT OR IGNORE INTO platform_accounts (id,status) VALUES ('acct','active')`),
    db.prepare(`INSERT INTO platform_entitlements VALUES
      ('ent-q','acct','offerv_plan_30d_50gb_monthly_v1','active',?,?,?)`)
      .bind(past, future, limitBytes),
    db.prepare(`INSERT INTO platform_issuance_requests
      (id,account_id,entitlement_id,approval_ref,status,quantity,node_id,purpose,requested_by_ref,created_at,updated_at)
      VALUES ('req-q','acct','ent-q','appr','issued',1,'node-a','subscription','fixture',?,?)`)
      .bind(now, now),
    db.prepare(`INSERT INTO platform_issued_subscription_links
      (id,request_id,tenant_ref,artifact_ref,status,created_at,updated_at)
      VALUES ('link-q','req-q',?,'art1','active',?,?)`).bind(safeRef, now, now),
    db.prepare(`INSERT INTO platform_portal_access_requests VALUES
      ('req-q','delivered','tenant1','cred-q')`),
    ...rollups.map((r, i) => db.prepare(`INSERT INTO platform_usage_rollups
      (edge_credential_ref,account_id,entitlement_id,request_id,channel_ref,
       upload_bytes,download_bytes,total_bytes,last_observed_at,updated_at,
       cycle_started_at,cycle_baseline_upload_bytes,
       cycle_baseline_download_bytes,cycle_baseline_total_bytes)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(`cred-q-${i}`, "acct", "ent-q", "req-q", `chan${i}`,
        r.upload, r.download, r.upload + r.download, now, now,
        r.baselined ? past : null, 0, 0, 0)),
  ]);
  return { past, future, now };
}

test("quota exhausted: full/profile/provider return reject notice, no owned or third-party nodes", async (t) => {
  const { db, env } = await setup(t);
  const { createPortalTotpSecretProtector } = await import(
    "../../../shared/domain/security/portal-totp-verifier.mjs");
  const key = "ab".repeat(32);
  const protector = createPortalTotpSecretProtector({ key });
  const limit = 50 * 1024 ** 3;
  const { now } = await seedQuotaBinding(db, {
    limitBytes: limit,
    rollups: [{ upload: 30 * 1024 ** 3, download: 25 * 1024 ** 3, baselined: true }],
  });
  const nodeConfig = JSON.stringify({
    name: "tp-one", displayName: "TP One", host: "tp.example.com", port: 443,
    protocol: "hysteria2", type: "hysteria2", password: "synthetic-tp-pass",
    sni: "tp.example.com",
  });
  await db.batch([
    db.prepare(`INSERT INTO platform_third_party_sources
      (id,name,protected_url,enabled,status,created_at,updated_at)
      VALUES ('src1','Source One','v2:synthetic',1,'ready',?,?)`).bind(now, now),
    db.prepare(`INSERT INTO platform_third_party_source_tiers VALUES ('src1','monthly_basic')`),
    db.prepare(`INSERT INTO platform_third_party_nodes
      (id,source_id,fingerprint,display_name,country_code,region,protocol,protected_config,last_seen_at,active)
      VALUES ('tpnode_00000000000000000000000000000001','src1','fp1','TP One','JP','JP','hysteria2',?,?,1)`)
      .bind(protector.protect(nodeConfig), now),
  ]);
  const withSecret = { ...env, THIRD_PARTY_SUBSCRIPTION_SECRET_KEY: key,
    SUBSCRIPTION_PUBLIC_BASE_URL: "https://sub.example.com" };
  for (const kind of ["full", "profile", "provider"]) {
    const res = await handleSubscriptionArtifact(
      get("/sub/a/synthetic-artifact-secret"), withSecret,
      "synthetic-artifact-secret", kind);
    assert.equal(res.status, 200, kind);
    assert.equal(res.headers.get("x-subscription-status"), "quota_exhausted", kind);
    assert.equal(res.headers.get("profile-update-interval"), "1", kind);
    assert.match(res.headers.get("subscription-userinfo") || "",
      new RegExp(`^upload=${30 * 1024 ** 3}; download=${25 * 1024 ** 3}; total=${limit}; expire=\\d+$`), kind);
    const yaml = await res.text();
    assert.match(yaml, /当前订阅流量已用完/, kind);
    assert.match(yaml, /type: reject/, kind);
    assert.doesNotMatch(yaml, /node-a\.example\.com|tp\.example\.com|synthetic-pass|synthetic-tp-pass/, kind);
    if (kind === "provider") assert.doesNotMatch(yaml, /proxy-groups:|rules:/);
    else assert.match(yaml, /MATCH,REJECT/);
  }
  // Token form is the same full rendering path.
  const token = await handleSubscriptionToken(
    get("/sub/clash.yaml?token=pgsub_synthetic-token"), withSecret);
  assert.equal(token.status, 200);
  assert.equal(token.headers.get("x-subscription-status"), "quota_exhausted");
  assert.equal(token.headers.get("profile-update-interval"), "1");
  assert.doesNotMatch(await token.text(), /node-a\.example\.com|tp\.example\.com/);
});

test("quota gate: legacy rollup without baseline and under-quota usage do not stop rendering", async (t) => {
  const { db, env } = await setup(t);
  const limit = 50 * 1024 ** 3;
  // Legacy row: TB-scale cumulative, no cycle baseline -> zero known
  // current-cycle bytes, must render normally.
  await seedQuotaBinding(db, {
    limitBytes: limit,
    rollups: [{ upload: 4_000_000_000_000, download: 16_000_000_000_000 }],
  });
  const legacy = await handleSubscriptionArtifact(
    get("/sub/a/synthetic-artifact-secret"), env, "synthetic-artifact-secret", "full");
  assert.equal(legacy.status, 200, await legacy.clone().text());
  assert.match(await legacy.text(), /node-a\.example\.com/);
  assert.match(legacy.headers.get("subscription-userinfo") || "",
    new RegExp(`^upload=0; download=0; total=${limit}; expire=\\d+$`));

  // Baselined but under quota: renders, userinfo carries real usage.
  const past = new Date(Date.now() - 10 * 86_400_000).toISOString();
  await db.prepare(`UPDATE platform_usage_rollups
      SET cycle_started_at=?, upload_bytes=1000, download_bytes=2000, total_bytes=3000
      WHERE entitlement_id='ent-q'`).bind(past).run();
  const under = await handleSubscriptionArtifact(
    get("/sub/a/synthetic-artifact-secret"), env, "synthetic-artifact-secret", "full");
  assert.equal(under.status, 200, await under.clone().text());
  assert.match(await under.text(), /node-a\.example\.com/);
  assert.equal(under.headers.get("x-subscription-status"), null);
});

test("quota gate: slope enforce extra stops rendering, shadow does not", async (t) => {
  const { db, env } = await setup(t);
  const limit = 50 * 1024 ** 3;
  // Raw 45 GiB < limit; enforce extra 10 GiB pushes billed over.
  const { past, now } = await seedQuotaBinding(db, {
    limitBytes: limit,
    rollups: [{ upload: 20 * 1024 ** 3, download: 25 * 1024 ** 3,
      baselined: true }],
  });
  const sql = await readFile(new URL(
    "../migrations/0047_slope_billing_shadow.sql", import.meta.url), "utf8");
  await db.batch(splitMigrationStatements(sql).map((x) => db.prepare(x)));
  const insertLedger = (kind) => db.prepare(
    `INSERT INTO platform_slope_billing_ledger
       (id,sample_id,account_id,entitlement_id,kind,multiplier,
        multiplier_source,extra_bytes,cycle_started_at,observed_at,
        created_at)
     VALUES (?,?,?,?,?,1.233,'control',?,?,?,?)`)
    .bind(`slope-${kind}`, `usage-${kind}`, "acct", "ent-q", kind,
      10 * 1024 ** 3, past, now, now).run();
  await insertLedger("shadow");
  resetSlopeLedgerTableCache();
  const shadowOnly = await handleSubscriptionArtifact(
    get("/sub/a/synthetic-artifact-secret"), env,
    "synthetic-artifact-secret", "full");
  assert.equal(shadowOnly.status, 200);
  assert.match(await shadowOnly.text(), /node-a\.example\.com/);
  await insertLedger("enforce");
  const stopped = await handleSubscriptionArtifact(
    get("/sub/a/synthetic-artifact-secret"), env,
    "synthetic-artifact-secret", "full");
  assert.equal(stopped.status, 200);
  assert.equal(stopped.headers.get("x-subscription-status"),
    "quota_exhausted");
  // userinfo carries billed caliber: download 25+10 GiB extra.
  assert.match(stopped.headers.get("subscription-userinfo") || "",
    new RegExp(`^upload=${20 * 1024 ** 3}; download=${35 * 1024 ** 3}; total=${limit}; expire=\\d+$`));
  assert.doesNotMatch(await stopped.text(), /node-a\.example\.com/);
});

// Entitlement-window expiry: tenant vehicle still in date (queued
// plan extension / drift) but the bound entitlement already ended.
// Refresh must return the 200 expired reject notice (so clients
// replace stale owned + third-party nodes), not live nodes. A queued
// renewal already in window on the account must not false-stop.
test("entitlement expired but tenant in date: expired notice, no nodes", async (t) => {
  const { db, env } = await setup(t);
  const limit = 50 * 1024 ** 3;
  await seedQuotaBinding(db, {
    limitBytes: limit,
    rollups: [{ upload: 1000, download: 2000, baselined: true }],
  });
  const past = new Date(Date.now() - 86_400_000).toISOString();
  await db.prepare(
    "UPDATE platform_entitlements SET valid_until=? WHERE id='ent-q'")
    .bind(past).run();
  for (const kind of ["full", "profile", "provider"]) {
    const res = await handleSubscriptionArtifact(
      get("/sub/a/synthetic-artifact-secret"), env,
      "synthetic-artifact-secret", kind);
    assert.equal(res.status, 200, kind);
    assert.equal(res.headers.get("x-subscription-status"), "expired", kind);
    const yaml = await res.text();
    assert.match(yaml, /type: reject/, kind);
    assert.doesNotMatch(yaml, /node-a\.example\.com/, kind);
  }
  // Queued renewal in window on the same account: renders again.
  const now = new Date().toISOString();
  const future = new Date(Date.now() + 30 * 86_400_000).toISOString();
  await db.prepare(`INSERT INTO platform_entitlements VALUES
    ('ent-next','acct','offerv_plan_30d_50gb_monthly_v1','active',?,?,?)`)
    .bind(now, future, limit).run();
  const renewed = await handleSubscriptionArtifact(
    get("/sub/a/synthetic-artifact-secret"), env,
    "synthetic-artifact-secret", "full");
  assert.equal(renewed.status, 200, await renewed.clone().text());
  assert.equal(renewed.headers.get("x-subscription-status"), null);
  assert.match(await renewed.text(), /node-a\.example\.com/);
});

// P1 (#1195 review): with NODE_RENDER_FROM_D1_ENABLED on, an empty
// owned list must not 403 before third-party composition -- mixed
// and third-party routes still render their third-party nodes, and
// only the composed scoped result decides node-unavailable (route
// owned / no third-party nodes), before first-pull activation is
// consumed. Parameterized over owned-removal shape, route, plan
// tier and pending activation.
test("D1 owned empty: third-party routes render, owned/no-third-party 403, activation not burned", async (t) => {
  const cases = [
    // Owned channel removed by D1 state, mixed route (no stored
    // route): third-party nodes render, owned host is gone.
    { name: "removed+mixed+basic", owned: "removed", route: null,
      plan: "offerv_plan_30d_50gb_monthly_v1", gb: 50, tier: "monthly_basic",
      tp: true, status: 200 },
    { name: "removed+third-party-route+plus", owned: "removed",
      route: "third-party", plan: "offerv_plan_30d_100gb_monthly_v1",
      gb: 100, tier: "monthly_plus", tp: true, status: 200 },
    // Route owned with no owned servers left: still 403 even
    // though third-party nodes exist for the plan.
    { name: "removed+owned-route", owned: "removed", route: "owned",
      plan: "offerv_plan_30d_50gb_monthly_v1", gb: 50, tier: "monthly_basic",
      tp: true, status: 403 },
    // Owned removed and no third-party nodes for the plan: 403.
    { name: "removed+mixed+no-tp", owned: "removed", route: null,
      plan: "offerv_plan_30d_50gb_monthly_v1", gb: 50, tier: "monthly_basic",
      tp: false, status: 403 },
    // No secret package at all and D1 has no channels: same
    // composition rules (not a 503, not an early 403).
    { name: "no-secret+mixed+basic", owned: "no-secret", route: null,
      plan: "offerv_plan_30d_50gb_monthly_v1", gb: 50, tier: "monthly_basic",
      tp: true, status: 200 },
    { name: "no-secret+owned-route", owned: "no-secret", route: "owned",
      plan: "offerv_plan_30d_50gb_monthly_v1", gb: 50, tier: "monthly_basic",
      tp: true, status: 403 },
    { name: "no-secret+mixed+no-tp", owned: "no-secret", route: null,
      plan: "offerv_plan_30d_50gb_monthly_v1", gb: 50, tier: "monthly_basic",
      tp: false, status: 403 },
    // Pending first-pull activation: an empty composed result
    // 403s without consuming activation; a third-party-only
    // result renders and does activate.
    { name: "pending+removed+owned-route", owned: "removed",
      route: "owned", plan: "offerv_plan_30d_50gb_monthly_v1", gb: 50,
      tier: "monthly_basic", tp: true, pending: true, status: 403,
      activation: "pending" },
    { name: "pending+removed+mixed", owned: "removed", route: null,
      plan: "offerv_plan_30d_50gb_monthly_v1", gb: 50, tier: "monthly_basic",
      tp: true, pending: true, status: 200, activation: "activated" },
  ];
  for (const c of cases) {
    await t.test(c.name, async (t2) => {
      const { db, env } = await setup(t2);
      const { createPortalTotpSecretProtector } = await import(
        "../../../shared/domain/security/portal-totp-verifier.mjs");
      const key = "ab".repeat(32);
      const protector = createPortalTotpSecretProtector({ key });
      const now = new Date().toISOString();
      const past = new Date(Date.now() - 86_400_000).toISOString();
      const future = new Date(Date.now() + 30 * 86_400_000).toISOString();
      await db.batch([
        db.prepare(`CREATE TABLE platform_entitlements (
          id TEXT PRIMARY KEY, account_id TEXT NOT NULL, plan TEXT NOT NULL,
          status TEXT NOT NULL, valid_from TEXT NOT NULL,
          valid_until TEXT NOT NULL,
          traffic_limit_bytes INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT)`),
        db.prepare(`CREATE TABLE platform_portal_access_requests (
          id TEXT PRIMARY KEY, status TEXT, tenant_id TEXT,
          edge_credential_ref TEXT, expires_at TEXT, valid_until TEXT,
          updated_at TEXT)`),
        // Minimal skeleton tables resolveOwnedServers reads.
        db.prepare(`CREATE TABLE platform_node_skeleton (
          node_ref TEXT PRIMARY KEY, state TEXT,
          render_authoritative INTEGER, heartbeat_at TEXT,
          listener_receipt_at TEXT, sync_receipt_at TEXT,
          metering_receipt_at TEXT)`),
        db.prepare(`CREATE TABLE platform_node_channels (
          channel_ref TEXT PRIMARY KEY, node_ref TEXT, protocol TEXT,
          priority INTEGER, protected_server_config TEXT)`),
      ]);
      const tpNodeId = "tpnode_00000000000000000000000000000001";
      await db.batch([
        db.prepare(`INSERT INTO platform_entitlements VALUES
          ('ent-p1','acct',?,'active',?,?,?,?)`)
          .bind(c.plan, past, future, c.gb * 1024 ** 3, now),
        db.prepare(`INSERT INTO platform_issuance_requests
          (id,account_id,entitlement_id,approval_ref,status,quantity,node_id,purpose,requested_by_ref,created_at,updated_at)
          VALUES ('req-p1','acct','ent-p1','appr','issued',1,'node-a','subscription','fixture',?,?)`)
          .bind(now, now),
        db.prepare(`INSERT INTO platform_issued_subscription_links
          (id,request_id,tenant_ref,artifact_ref,status,created_at,updated_at)
          VALUES ('link-p1','req-p1','tenant1','art1','active',?,?)`)
          .bind(now, now),
        db.prepare(`INSERT INTO platform_portal_access_requests VALUES
          ('req-p1','delivered','tenant1','cred-p1',?,?,?)`)
          .bind(future, future, now),
        db.prepare(`INSERT INTO platform_third_party_sources
          (id,name,protected_url,enabled,status,created_at,updated_at)
          VALUES ('src1','Source One','v2:synthetic',1,'ready',?,?)`)
          .bind(now, now),
        db.prepare(
          "INSERT INTO platform_third_party_source_tiers VALUES ('src1',?)")
          .bind(c.tier),
      ]);
      if (c.tp) {
        await db.prepare(`INSERT INTO platform_third_party_nodes
          (id,source_id,fingerprint,display_name,country_code,region,protocol,protected_config,last_seen_at,active)
          VALUES (?,'src1','fp1','TP One','JP','JP','hysteria2',?,?,1)`)
          .bind(tpNodeId, protector.protect(JSON.stringify({
            name: "tp-one", displayName: "TP One", host: "tp.example.com",
            port: 443, protocol: "hysteria2", type: "hysteria2",
            password: "synthetic-tp-pass", sni: "tp.example.com",
          })), now).run();
      }
      if (c.route) {
        await db.prepare(`INSERT INTO platform_subscription_distribution_routes
          (plan_id,mode,node_ids_json,updated_at) VALUES (?,?,?,?)`)
          .bind(c.tier, c.route,
            c.route === "third-party" ? JSON.stringify([tpNodeId]) : "[]",
            now).run();
      }
      if (c.owned === "removed") {
        // The only owned channel is disabled in D1: merge removes
        // its secret entry, leaving owned empty.
        await db.batch([
          db.prepare(`INSERT INTO platform_node_skeleton VALUES
            ('node-sim','disabled',1,?,?,?,?)`).bind(now, now, now, now),
          db.prepare(`INSERT INTO platform_node_channels VALUES
            ('node-a','node-sim','hysteria2',10,'garbage')`),
        ]);
      }
      if (c.pending) {
        await db.batch([
          db.prepare(`CREATE TABLE platform_subscription_activations (
            link_id TEXT PRIMARY KEY, tenant_id TEXT, entitlement_id TEXT,
            request_id TEXT, state TEXT, duration_days INTEGER,
            generated_at TEXT, activation_deadline_at TEXT,
            activated_at TEXT, voided_at TEXT, updated_at TEXT)`),
          db.prepare(`INSERT INTO platform_subscription_activations VALUES
            ('link-p1','tenant1','ent-p1','req-p1','pending',30,?,?,NULL,NULL,?)`)
            .bind(now, future, now),
        ]);
      }
      const renderEnv = {
        ...env,
        NODE_RENDER_FROM_D1_ENABLED: "true",
        THIRD_PARTY_SUBSCRIPTION_SECRET_KEY: key,
        ...(c.owned === "no-secret"
          ? { SUBSCRIPTION_PROXY_CONFIG_JSON: "" } : {}),
      };
      const res = await handleSubscriptionArtifact(
        get("/sub/a/synthetic-artifact-secret"), renderEnv,
        "synthetic-artifact-secret", "full");
      const text = await res.text();
      assert.equal(res.status, c.status, `${c.name}: ${text}`);
      if (c.status === 200) {
        assert.match(text, /tp\.example\.com/, c.name);
        assert.doesNotMatch(text, /node-a\.example\.com/, c.name);
      } else {
        assert.match(text, /subscription_node_unavailable/, c.name);
      }
      if (c.pending) {
        const row = await db.prepare(
          "SELECT state FROM platform_subscription_activations WHERE link_id='link-p1'",
        ).first();
        assert.equal(row.state, c.activation, c.name);
      }
    });
  }
});

test("render heartbeat: real yaml stamps, expired notice does not",
  async (t) => {
    const { db, env } = await setup(t);
    const sql = await readFile(new URL(
      "../migrations/0046_ops_health_signals.sql", import.meta.url),
    "utf8");
    await db.batch(splitMigrationStatements(sql)
      .map((s) => db.prepare(s)));
    // Expired tenant: HTTP 200 reject notice, no heartbeat.
    const expired = await handleSubscriptionArtifact(
      get("/sub/a/expired-artifact-secret"), env,
      "expired-artifact-secret", "full");
    assert.equal(expired.status, 200);
    assert.equal(expired.headers.get("x-subscription-status"),
      "expired");
    assert.equal(await db.prepare(
      `SELECT COUNT(*) AS n
         FROM platform_subscription_render_heartbeats`,
    ).first().then((r) => r.n), 0);
    // Real render stamps the single row; a second render inside
    // the throttle minute leaves it unchanged.
    const ok = await handleSubscriptionArtifact(
      get("/sub/a/synthetic-artifact-secret"), env,
      "synthetic-artifact-secret", "full");
    assert.equal(ok.status, 200);
    const row = await db.prepare(
      `SELECT * FROM platform_subscription_render_heartbeats`).first();
    assert.equal(row.signal_key, "subscription_render");
    assert.ok(Math.abs(Date.now()
      - Date.parse(row.last_success_at)) < 60_000);
    const again = await handleSubscriptionToken(
      get("/sub/clash.yaml?token=pgsub_synthetic-token"), env);
    assert.equal(again.status, 200);
    const rows = await db.prepare(
      `SELECT * FROM platform_subscription_render_heartbeats`).all();
    assert.equal(rows.results.length, 1);
    assert.equal(rows.results[0].last_success_at, row.last_success_at);
  });

test("render heartbeat: pre-0046 render still succeeds", async (t) => {
  const { env } = await setup(t);
  const ok = await handleSubscriptionArtifact(
    get("/sub/a/synthetic-artifact-secret"), env,
    "synthetic-artifact-secret", "full");
  assert.equal(ok.status, 200);
  assert.match(await ok.text(), /proxies:/);
});
