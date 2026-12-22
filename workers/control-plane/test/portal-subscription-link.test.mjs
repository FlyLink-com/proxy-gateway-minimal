import test from "node:test";
import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fixture } from "./fixtures/checkout-fixture.mjs";
import { splitMigrationStatements } from "./helpers.mjs";
import {
  handleGenerateSubscriptionLink, handleMySubscriptionRequests,
  handleResetSubscriptionLink, handleRevealSubscriptionLink,
  handleCredentialMaterialSync,
} from "../src/portal-subscription-routes.mjs";
import {
  handleSubscriptionArtifact, handleSubscriptionToken,
} from "../src/subscription-runtime-routes.mjs";
import { resolveRelayMoneyRoute } from "../src/relay-money-entry.mjs";

globalThis.crypto ??= webcrypto;
const sha256 = (v) => createHash("sha256").update(v).digest("hex");
const authenticator = async () => ({ account: { id: "acct", status: "active" } });
const PROXY_CONFIG = JSON.stringify({
  servers: [{
    name: "node-a", id: "node-a", displayName: "Node A",
    host: "node-a.example.com", port: 443, protocol: "hysteria2",
    type: "hysteria2", password: "synthetic-pass",
    sni: "node-a.example.com", status: "online", lifecycle: "active",
    channelPool: "stable", subscriptionBundleRef: "bundle-a",
  }],
});

async function setup(t) {
  const f = await fixture(t);
  for (const name of ["0009_subscription_metering_slice.sql",
    "0010_subscription_runtime_distribution.sql",
    "0013_usage_rollup_cycle_baseline.sql"]) {
    const sql = await readFile(new URL("../migrations/" + name, import.meta.url), "utf8");
    await f.db.batch(splitMigrationStatements(sql).map((s) => f.db.prepare(s)));
  }
  await f.db.prepare(`CREATE TABLE platform_entitlements (
    id TEXT PRIMARY KEY, account_id TEXT NOT NULL, plan TEXT NOT NULL,
    status TEXT NOT NULL, valid_from TEXT NOT NULL, valid_until TEXT NOT NULL,
    max_artifacts INTEGER NOT NULL, max_devices INTEGER NOT NULL,
    traffic_limit_bytes INTEGER NOT NULL, created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL)`).run();
  await f.db.prepare(`CREATE TABLE platform_portal_access_requests (
    id TEXT PRIMARY KEY, portal_user_ref TEXT NOT NULL, plan TEXT NOT NULL,
    client_target TEXT NOT NULL, duration_days INTEGER NOT NULL,
    quantity INTEGER NOT NULL, status TEXT NOT NULL, next_action TEXT NOT NULL,
    submitted_at TEXT NOT NULL, updated_at TEXT NOT NULL, expires_at TEXT,
    valid_until TEXT, entitlement_ref TEXT, access_grant_ref TEXT,
    tenant_id TEXT, artifact_id TEXT, subscription_url TEXT)`).run();
  const now = new Date().toISOString();
  const future = new Date(Date.now() + 30 * 86_400_000).toISOString();
  await f.db.batch([
    f.db.prepare(`INSERT INTO platform_entitlements
      (id,account_id,plan,status,valid_from,valid_until,max_artifacts,
       max_devices,traffic_limit_bytes,created_at,updated_at)
      VALUES ('ent1','acct','monthly','active',?,?,1,1,53687091200,?,?)`)
      .bind(now, future, now, now),
    f.db.prepare(`INSERT INTO subscription_tenants VALUES
      ('tenant1','Tenant One','active',?,'','node-a','shared-node',?,'pgsub_synth',NULL,?,?)`)
      .bind(future, sha256("pgsub_synthetic-token"), now, now),
    f.db.prepare(`INSERT INTO subscription_artifacts
      (id,tenant_id,artifact_hash,artifact_prefix,status,refresh_count,created_at,updated_at)
      VALUES ('art-old','tenant1',?,'old-art','active',0,?,?)`)
      .bind(sha256("old-artifact-secret"), now, now),
    f.db.prepare(`INSERT INTO platform_portal_access_requests VALUES
      ('req1','acct','monthly','clash',30,1,'delivered','user_can_use_access',
       ?,?,?,?,'ent1','grant1','tenant1','art-old',NULL)`)
      .bind(now, now, future, future),
  ]);
  const env = {
    CONTROL_DB: f.db,
    BUSINESS_WRITE_ISOLATION_MODE: "synthetic_only",
    SUBSCRIPTION_PROXY_CONFIG_JSON: PROXY_CONFIG,
    SUBSCRIPTION_PUBLIC_BASE_URL: "https://sub.gccwebos.com",
  };
  return { ...f, env };
}

const post = (path, body, headers = {}) => new Request("https://worker.test" + path, {
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});

test("portal generate mints once, reveal returns same, list carries current URL", async (t) => {
  const { env, db } = await setup(t);
  const list = await handleMySubscriptionRequests(
    new Request("https://worker.test/v1/me/subscription/requests"),
    env, { authenticator });
  assert.equal(list.status, 200);
  const listBody = await list.json();
  assert.equal(listBody.items.length, 1);
  assert.equal(listBody.items[0].subscriptionUrl, undefined);

  const generated = await handleGenerateSubscriptionLink(
    post("/v1/me/subscription/generate",
      { planId: "monthly_basic", clientTarget: "clash" }),
    env, { authenticator });
  assert.equal(generated.status, 200, await generated.clone().text());
  const url = (await generated.json()).request.subscriptionUrl;
  assert.match(url, /^https:\/\/sub\.gccwebos\.com\/sub\/a\/[A-Za-z0-9_-]{43}$/);
  const secret = url.split("/").at(-1);

  // The minted artifact renders through the public runtime route.
  const rendered = await handleSubscriptionArtifact(
    new Request(url), env, secret, "full");
  assert.equal(rendered.status, 200, await rendered.clone().text());

  // Isolated loopback: profile provider URL stays on the loopback
  // origin instead of falling back to the production sub domain.
  const isoEnv = { ...env, DESKTOP_GRANT_MODE: "isolated",
    SUBSCRIPTION_PUBLIC_BASE_URL: "http://127.0.0.1:18787" };
  const profile = await handleSubscriptionArtifact(
    new Request("http://127.0.0.1:18787/sub/a/" + secret + "/profile.yaml"),
    isoEnv, secret, "profile");
  assert.equal(profile.status, 200, await profile.clone().text());
  const profileText = await profile.text();
  assert.ok(profileText.includes(
    "http://127.0.0.1:18787/sub/a/" + secret + "/provider.yaml"));
  const profileUrls = profileText.match(/https?:\/\/[^\s"']+/g) ?? [];
  assert.ok(profileUrls.length > 0);
  assert.ok(profileUrls.every(
    (candidate) => new URL(candidate).hostname !== "sub.flinkvpn.com"));

  const revealed = await handleRevealSubscriptionLink(
    post("/v1/me/subscription/reveal", { requestRef: "req1" }),
    env, { authenticator });
  assert.equal(revealed.status, 200);
  assert.equal((await revealed.json()).request.subscriptionUrl, url);
  const artifacts = await db.prepare(
    "SELECT COUNT(*) AS n FROM subscription_artifacts WHERE tenant_id='tenant1'")
    .first();
  assert.equal(artifacts.n, 2); // backfilled old + one minted, no rotation
  const legacy = await handleSubscriptionToken(new Request(
    "https://sub.gccwebos.com/sub/clash.yaml?token=pgsub_synthetic-token"), env);
  assert.equal(legacy.status, 401);
});

test("portal reset rotates once per idempotency key and revokes previous", async (t) => {
  const { env, db } = await setup(t);
  const generated = await handleGenerateSubscriptionLink(
    post("/v1/me/subscription/generate",
      { planId: "monthly", clientTarget: "clash" }),
    env, { authenticator });
  const firstUrl = (await generated.json()).request.subscriptionUrl;
  const resetRequest = () => post("/v1/me/subscription/reset",
    { requestRef: "req1" }, { "idempotency-key": "reset-key-0123456789" });
  const reset = await handleResetSubscriptionLink(
    resetRequest(), env, { authenticator });
  assert.equal(reset.status, 200, await reset.clone().text());
  const resetBody = await reset.json();
  assert.notEqual(resetBody.request.subscriptionUrl, firstUrl);
  assert.equal(resetBody.request.event.type, "subscription_link_reset");
  const replay = await handleResetSubscriptionLink(
    resetRequest(), env, { authenticator });
  assert.equal((await replay.json()).request.subscriptionUrl,
    resetBody.request.subscriptionUrl);
  const active = await db.prepare(
    "SELECT COUNT(*) AS n FROM subscription_artifacts WHERE tenant_id='tenant1' AND status='active'")
    .first();
  assert.equal(active.n, 1);
  // Legacy token link dies on reset; new secret works as token too.
  const oldToken = await handleSubscriptionToken(new Request(
    "https://sub.gccwebos.com/sub/clash.yaml?token=pgsub_synthetic-token"), env);
  assert.equal(oldToken.status, 401);
  const newSecret = resetBody.request.subscriptionUrl.split("/").at(-1);
  const newToken = await handleSubscriptionToken(new Request(
    `https://sub.gccwebos.com/sub/clash.yaml?token=${newSecret}`), env);
  assert.equal(newToken.status, 200, await newToken.clone().text());
  const oldArtifact = await handleSubscriptionArtifact(
    new Request(firstUrl), env, firstUrl.split("/").at(-1), "full");
  assert.equal(oldArtifact.status, 410);
  // Reload list displays the post-reset URL, not the previous one.
  const list = await handleMySubscriptionRequests(
    new Request("https://worker.test/v1/me/subscription/requests"),
    env, { authenticator });
  assert.equal((await list.json()).items[0].subscriptionUrl,
    resetBody.request.subscriptionUrl);
});

test("portal generate fails closed without active entitlement or gate", async (t) => {
  const { env, db } = await setup(t);
  await db.prepare(
    "UPDATE platform_entitlements SET status='expired' WHERE id='ent1'").run();
  const denied = await handleGenerateSubscriptionLink(
    post("/v1/me/subscription/generate",
      { planId: "monthly", clientTarget: "clash" }),
    env, { authenticator });
  assert.equal(denied.status, 403);
  assert.deepEqual(await denied.json(), { error: "subscription_not_active" });

  const closed = await handleGenerateSubscriptionLink(
    post("/v1/me/subscription/generate",
      { planId: "monthly", clientTarget: "clash" }),
    { ...env, BUSINESS_WRITE_ISOLATION_MODE: "production" },
    { authenticator });
  assert.equal(closed.status, 503);

  const other = await handleRevealSubscriptionLink(
    post("/v1/me/subscription/reveal", { requestRef: "req1" }),
    env, { authenticator: async () => ({ account: { id: "other", status: "active" } }) });
  assert.equal(other.status, 403);
});

test("relay whitelist covers portal subscription writes", async () => {
  for (const name of ["generate", "reveal", "reset"]) {
    assert.deepEqual(
      resolveRelayMoneyRoute(`/api/write/v1/me/subscription/${name}`),
      { workerPath: `/v1/me/subscription/${name}`, kind: "user_write", method: "POST" });
  }
});

test("portal reset rotates node credential material and blocks old", async (t) => {
  const { env, db } = await setup(t);
  const sql = await readFile(new URL(
    "../migrations/0012_subscription_credential_materials.sql", import.meta.url), "utf8");
  await db.batch(splitMigrationStatements(sql).map((x) => db.prepare(x)));
  const { createPortalTotpSecretProtector } = await import(
    "../../../shared/domain/security/portal-totp-verifier.mjs");
  const key = "ab".repeat(32);
  const protector = createPortalTotpSecretProtector({ key });
  const now = new Date().toISOString();
  const oldMaterial = { uuid: "11111111-2222-4333-8444-555555555555",
    password: "old-material-pass" };
  await db.batch([
    db.prepare(`CREATE TABLE platform_portal_edge_credentials (
      request_id TEXT, edge_channel_ref TEXT, edge_credential_ref TEXT,
      edge_material_digest TEXT, ordinal INTEGER)`),
    db.prepare(`INSERT INTO platform_portal_edge_credentials
      VALUES ('req1','node-a','cred1','sha256:old',0)`),
    db.prepare(`INSERT INTO subscription_credential_materials VALUES (?,?,?,?,?)`)
      .bind("cred1", "sha256:old",
        protector.protect(JSON.stringify(oldMaterial)), now, now),
  ]);
  const perOrder = JSON.stringify({ servers: [{
    name: "node-a", id: "node-a", displayName: "Node A",
    host: "node-a.example.com", port: 443, protocol: "hysteria2",
    type: "hysteria2", password: "shared-pass", sni: "node-a.example.com",
    status: "online", lifecycle: "active", channelPool: "stable",
    subscriptionBundleRef: "bundle-a", credentialMode: "per-order",
  }] });
  const live = { ...env, SUBSCRIPTION_PROXY_CONFIG_JSON: perOrder,
    THIRD_PARTY_SUBSCRIPTION_SECRET_KEY: key,
    CONTROL_PLANE_WRITE_TOKEN: "synthetic-write-token" };
  const generated = await handleGenerateSubscriptionLink(
    post("/v1/me/subscription/generate",
      { planId: "monthly", clientTarget: "clash" }), live, { authenticator });
  const firstUrl = (await generated.json()).request.subscriptionUrl;
  const before = await handleSubscriptionArtifact(
    new Request(firstUrl), live, firstUrl.split("/").at(-1), "full");
  assert.match(await before.text(), /cred1:old-material-pass/);
  const reset = await handleResetSubscriptionLink(
    post("/v1/me/subscription/reset", { requestRef: "req1" },
      { "idempotency-key": "reset-rotate-key-0123456789" }),
    live, { authenticator });
  assert.equal(reset.status, 200, await reset.clone().text());
  const newUrl = (await reset.json()).request.subscriptionUrl;
  const stored = await db.prepare(
    "SELECT material_digest, protected_material FROM subscription_credential_materials WHERE credential_ref='cred1'").first();
  assert.notEqual(stored.material_digest, "sha256:old");
  const rotated = JSON.parse(protector.unprotect(stored.protected_material));
  assert.notEqual(rotated.password, oldMaterial.password);
  assert.notEqual(rotated.uuid, oldMaterial.uuid);
  const after = await handleSubscriptionArtifact(
    new Request(newUrl), live, newUrl.split("/").at(-1), "full");
  assert.equal(after.status, 200);
  const yaml = await after.text();
  assert.ok(yaml.includes(`cred1:${rotated.password}`));
  assert.ok(!yaml.includes("old-material-pass"));
  const oldArtifact = await handleSubscriptionArtifact(
    new Request(firstUrl), live, firstUrl.split("/").at(-1), "full");
  assert.equal(oldArtifact.status, 410);
  const syncDenied = await handleCredentialMaterialSync(
    post("/v1/internal/subscription/credential-materials",
      { channels: ["node-a"] }), live);
  assert.equal(syncDenied.status, 401);
  const sync = await handleCredentialMaterialSync(
    post("/v1/internal/subscription/credential-materials",
      { channels: ["node-a"] },
      { authorization: "Bearer synthetic-write-token" }), live);
  assert.equal(sync.status, 200);
  const items = (await sync.json()).items;
  assert.equal(items.length, 1);
  assert.equal(items[0].digest, stored.material_digest);
  assert.equal(items[0].protected, stored.protected_material);
});

test("retro-rotate covers pre-rotation resets once, owned channels only", async (t) => {
  const { env, db } = await setup(t);
  const sql = await readFile(new URL(
    "../migrations/0012_subscription_credential_materials.sql", import.meta.url), "utf8");
  await db.batch(splitMigrationStatements(sql).map((x) => db.prepare(x)));
  const { createPortalTotpSecretProtector } = await import(
    "../../../shared/domain/security/portal-totp-verifier.mjs");
  const key = "cd".repeat(32);
  const protector = createPortalTotpSecretProtector({ key });
  const old = "2026-12-09T15:00:00.000Z";
  const oldMaterial = { uuid: "11111111-2222-4333-8444-555555555555",
    password: "pre-rotation-pass" };
  await db.batch([
    db.prepare(`CREATE TABLE platform_portal_edge_credentials (
      request_id TEXT, edge_channel_ref TEXT, edge_credential_ref TEXT,
      edge_material_digest TEXT, ordinal INTEGER)`),
    // Tenant reset before rotation shipped: artifact already revoked,
    // material still the pre-reset value on owned + SGP channels.
    db.prepare(`UPDATE subscription_artifacts SET status='revoked',
      updated_at='2026-12-09T14:00:00.000Z' WHERE id='art-old'`),
    db.prepare(`INSERT INTO platform_portal_edge_credentials
      VALUES ('req1','channel-vultr-a-hy2','cred1','sha256:old',0)`),
    db.prepare(`INSERT INTO platform_portal_edge_credentials
      VALUES ('req1','channel-sgp-a-hy2','cred2','sha256:old2',1)`),
    db.prepare(`INSERT INTO subscription_credential_materials VALUES (?,?,?,?,?)`)
      .bind("cred1", "sha256:old",
        protector.protect(JSON.stringify(oldMaterial)), old, old),
    db.prepare(`INSERT INTO subscription_credential_materials VALUES (?,?,?,?,?)`)
      .bind("cred2", "sha256:old2",
        protector.protect(JSON.stringify(oldMaterial)), old, old),
  ]);
  const live = { ...env, THIRD_PARTY_SUBSCRIPTION_SECRET_KEY: key,
    CONTROL_PLANE_WRITE_TOKEN: "synthetic-write-token" };
  const call = () => handleCredentialMaterialSync(
    post("/v1/internal/subscription/credential-materials",
      { channels: ["channel-vultr-a-hy2"],
        retroRotateCutoffIso: "2026-12-09T17:50:00.000Z" },
      { authorization: "Bearer synthetic-write-token" }), live);
  const first = await call();
  assert.equal(first.status, 200, await first.clone().text());
  const firstBody = await first.json();
  assert.deepEqual(firstBody.retro, {
    candidates: 1, rotated: 1, tenants: 1,
    byChannel: { "channel-vultr-a-hy2": 1 },
  });
  const stored = await db.prepare(
    "SELECT material_digest, protected_material FROM subscription_credential_materials WHERE credential_ref='cred1'").first();
  assert.notEqual(stored.material_digest, "sha256:old");
  const rotated = JSON.parse(protector.unprotect(stored.protected_material));
  assert.notEqual(rotated.password, oldMaterial.password);
  assert.equal(firstBody.items.length, 1);
  assert.equal(firstBody.items[0].protected, stored.protected_material);
  // SGP material untouched: not an owned channel in this call.
  const sgp = await db.prepare(
    "SELECT material_digest FROM subscription_credential_materials WHERE credential_ref='cred2'").first();
  assert.equal(sgp.material_digest, "sha256:old2");
  // Replay is a no-op: updated_at moved past the cutoff.
  const replay = await call();
  assert.equal((await replay.json()).retro.rotated, 0);
  const after = await db.prepare(
    "SELECT material_digest FROM subscription_credential_materials WHERE credential_ref='cred1'").first();
  assert.equal(after.material_digest, stored.material_digest);
});

test("portal reset rotates material across all tenant requests", async (t) => {
  const { env, db } = await setup(t);
  const sql = await readFile(new URL(
    "../migrations/0012_subscription_credential_materials.sql", import.meta.url), "utf8");
  await db.batch(splitMigrationStatements(sql).map((x) => db.prepare(x)));
  const { createPortalTotpSecretProtector } = await import(
    "../../../shared/domain/security/portal-totp-verifier.mjs");
  const key = "ef".repeat(32);
  const protector = createPortalTotpSecretProtector({ key });
  const now = new Date().toISOString();
  const future = new Date(Date.now() + 30 * 86_400_000).toISOString();
  const material = { uuid: "11111111-2222-4333-8444-555555555555",
    password: "old-pass" };
  await db.batch([
    db.prepare(`CREATE TABLE platform_portal_edge_credentials (
      request_id TEXT, edge_channel_ref TEXT, edge_credential_ref TEXT,
      edge_material_digest TEXT, ordinal INTEGER)`),
    db.prepare(`INSERT INTO platform_portal_access_requests VALUES
      ('req2','acct','monthly','clash',30,1,'delivered','user_can_use_access',
       ?,?,?,?,'ent1','grant1','tenant1',NULL,NULL)`)
      .bind(now, now, future, future),
    db.prepare(`INSERT INTO platform_portal_edge_credentials
      VALUES ('req1','node-a','cred1','sha256:old',0)`),
    db.prepare(`INSERT INTO platform_portal_edge_credentials
      VALUES ('req2','node-a','cred2','sha256:old',0)`),
    db.prepare(`INSERT INTO subscription_credential_materials VALUES (?,?,?,?,?)`)
      .bind("cred1", "sha256:old",
        protector.protect(JSON.stringify(material)), now, now),
    db.prepare(`INSERT INTO subscription_credential_materials VALUES (?,?,?,?,?)`)
      .bind("cred2", "sha256:old",
        protector.protect(JSON.stringify(material)), now, now),
  ]);
  const live = { ...env, THIRD_PARTY_SUBSCRIPTION_SECRET_KEY: key };
  const reset = await handleResetSubscriptionLink(
    post("/v1/me/subscription/reset", { requestRef: "req1" },
      { "idempotency-key": "reset-union-key-0123456789" }),
    live, { authenticator });
  assert.equal(reset.status, 200, await reset.clone().text());
  for (const ref of ["cred1", "cred2"]) {
    const stored = await db.prepare(
      "SELECT material_digest FROM subscription_credential_materials WHERE credential_ref=?")
      .bind(ref).first();
    assert.notEqual(stored.material_digest, "sha256:old", ref);
  }
});

test("default domain is sub.flinkvpn.com; legacy stored URL projects onto it", async (t) => {
  const { env, db } = await setup(t);
  const { SUBSCRIPTION_PUBLIC_BASE_URL: _legacyEnv, ...noOverride } = env;
  const generated = await handleGenerateSubscriptionLink(
    post("/v1/me/subscription/generate",
      { planId: "monthly", clientTarget: "clash" }),
    noOverride, { authenticator });
  assert.equal(generated.status, 200, await generated.clone().text());
  const url = (await generated.json()).request.subscriptionUrl;
  assert.match(url, /^https:\/\/sub\.flinkvpn\.com\/sub\/a\/[A-Za-z0-9_-]{43}$/);
  const secret = url.split("/").at(-1);

  // Simulate a pre-migration stored row: legacy origin, same secret.
  const legacyUrl = `https://sub.gccwebos.com/sub/a/${secret}`;
  await db.prepare(
    "UPDATE platform_portal_access_requests SET subscription_url=? WHERE id='req1'")
    .bind(legacyUrl).run();

  const list = await handleMySubscriptionRequests(
    new Request("https://worker.test/v1/me/subscription/requests"),
    noOverride, { authenticator });
  assert.equal((await list.json()).items[0].subscriptionUrl, url);

  const revealed = await handleRevealSubscriptionLink(
    post("/v1/me/subscription/reveal", { requestRef: "req1" }),
    noOverride, { authenticator });
  assert.equal((await revealed.json()).request.subscriptionUrl, url);

  // Env override is still respected for the projected origin.
  const overridden = await handleRevealSubscriptionLink(
    post("/v1/me/subscription/reveal", { requestRef: "req1" }),
    { ...noOverride, SUBSCRIPTION_PUBLIC_BASE_URL: "https://sub.example.com" },
    { authenticator });
  assert.equal((await overridden.json()).request.subscriptionUrl,
    `https://sub.example.com/sub/a/${secret}`);

  // Projection never rewrites the stored row or rotates the secret.
  const stored = await db.prepare(
    "SELECT subscription_url FROM platform_portal_access_requests WHERE id='req1'")
    .first();
  assert.equal(stored.subscription_url, legacyUrl);

  // Reset mints on the new domain; an idempotent replay of a legacy-
  // stored reset URL also projects onto the new domain.
  const resetRequest = () => post("/v1/me/subscription/reset",
    { requestRef: "req1" }, { "idempotency-key": "reset-flink-key-0123456789" });
  const reset = await handleResetSubscriptionLink(
    resetRequest(), noOverride, { authenticator });
  assert.equal(reset.status, 200, await reset.clone().text());
  const resetUrl = (await reset.json()).request.subscriptionUrl;
  assert.match(resetUrl, /^https:\/\/sub\.flinkvpn\.com\/sub\/a\//);
  await db.prepare(
    "UPDATE platform_portal_access_requests SET subscription_url=? WHERE id='req1'")
    .bind(resetUrl.replace("https://sub.flinkvpn.com", "https://sub.gccwebos.com"))
    .run();
  const replay = await handleResetSubscriptionLink(
    resetRequest(), noOverride, { authenticator });
  assert.equal((await replay.json()).request.subscriptionUrl, resetUrl);

  // Rendered subscription carries the FLINK VPN name headers and
  // keeps the usage header.
  const rendered = await handleSubscriptionArtifact(
    new Request(resetUrl), noOverride, resetUrl.split("/").at(-1), "full");
  assert.equal(rendered.status, 200, await rendered.clone().text());
  assert.equal(rendered.headers.get("profile-title"), "FLINK VPN");
  assert.match(rendered.headers.get("content-disposition") || "",
    /filename="FLINK VPN\.yaml"/);
  assert.match(rendered.headers.get("subscription-userinfo") || "", /expire=\d+/);
});

// P1-1: credential-material sync must only return credentials whose
// entitlement is currently in window; expired/revoked/queued ones
// must never become runtime users.
for (const [name, mutate, expected] of [
  ["active in-window entitlement is returned", "", 1],
  ["expired entitlement is omitted",
    "UPDATE platform_entitlements SET valid_until='2000-01-01T00:00:00.000Z'", 0],
  ["revoked entitlement is omitted",
    "UPDATE platform_entitlements SET status='revoked'", 0],
  ["queued entitlement (valid_from future) is omitted",
    "UPDATE platform_entitlements SET valid_from='2999-01-01T00:00:00.000Z', valid_until='2999-02-01T00:00:00.000Z'", 0],
  ["expired tenant is omitted",
    "UPDATE subscription_tenants SET expires_at='2000-01-01T00:00:00.000Z'", 0],
  ["disabled tenant is omitted",
    "UPDATE subscription_tenants SET status='disabled'", 0],
  ["undelivered request is omitted",
    "UPDATE platform_portal_access_requests SET status='pending'", 0],
]) {
  test(`credential-material sync entitlement filter: ${name}`, async (t) => {
    const { env, db } = await setup(t);
    const sql = await readFile(new URL(
      "../migrations/0012_subscription_credential_materials.sql", import.meta.url), "utf8");
    await db.batch(splitMigrationStatements(sql).map((x) => db.prepare(x)));
    const now = new Date().toISOString();
    await db.batch([
      db.prepare(`CREATE TABLE platform_portal_edge_credentials (
        request_id TEXT, edge_channel_ref TEXT, edge_credential_ref TEXT,
        edge_material_digest TEXT, ordinal INTEGER)`),
      db.prepare(`INSERT INTO platform_portal_edge_credentials
        VALUES ('req1','channel-vultr-a-tuic','cred1','sha256:x',0)`),
      db.prepare(`INSERT INTO subscription_credential_materials VALUES (?,?,?,?,?)`)
        .bind("cred1", "sha256:x", "v2:aes-256-gcm:synthetic", now, now),
    ]);
    if (mutate) await db.prepare(mutate).run();
    const live = { ...env, CONTROL_PLANE_WRITE_TOKEN: "sync-token" };
    const sync = await handleCredentialMaterialSync(
      post("/v1/internal/subscription/credential-materials",
        { channels: ["channel-vultr-a-tuic"] },
        { authorization: "Bearer sync-token" }), live);
    assert.equal(sync.status, 200, await sync.clone().text());
    const payload = await sync.json();
    assert.equal(payload.items.length, expected);
    const { createHash } = await import("node:crypto");
    const credHash = createHash("sha256").update("cred1", "utf8")
      .digest("hex");
    assert.deepEqual(payload.completeness["channel-vultr-a-tuic"], {
      total: 1, eligible: expected,
      excludedRefHashes: expected ? [] : [credHash],
      // Synthetic protected material is undecryptable, so no uuid
      // hash is emitted (tuic guard stays closed for that orphan).
      excludedUuidHashes: [],
    });
  });
}

// Quota gate on material: exhausted entitlement credentials are
// omitted (sync removes them), shared credential stays while any
// binding is within quota (OR keep-alive).
async function quotaSyncSetup(t, { shared }) {
  const { env, db } = await setup(t);
  const sql = await readFile(new URL(
    "../migrations/0012_subscription_credential_materials.sql", import.meta.url), "utf8");
  await db.batch(splitMigrationStatements(sql).map((x) => db.prepare(x)));
  const now = new Date().toISOString();
  const past = new Date(Date.now() - 86_400_000).toISOString();
  const future = new Date(Date.now() + 30 * 86_400_000).toISOString();
  await db.batch([
    db.prepare("UPDATE platform_entitlements SET valid_from=? WHERE id='ent1'").bind(past),
    db.prepare(`CREATE TABLE platform_portal_edge_credentials (
      request_id TEXT, edge_channel_ref TEXT, edge_credential_ref TEXT,
      edge_material_digest TEXT, ordinal INTEGER)`),
    db.prepare(`INSERT INTO platform_portal_edge_credentials
      VALUES ('req1','channel-vultr-a-tuic','cred1','sha256:x',0)`),
    db.prepare(`INSERT INTO subscription_credential_materials VALUES (?,?,?,?,?)`)
      .bind("cred1", "sha256:x", "v2:aes-256-gcm:synthetic", now, now),
    // 60 GB current-cycle usage against the 50 GB ent1 limit.
    db.prepare(`INSERT INTO platform_usage_rollups(edge_credential_ref, account_id,
        entitlement_id, request_id, channel_ref, upload_bytes, download_bytes,
        total_bytes, last_observed_at, updated_at, cycle_started_at,
        cycle_baseline_upload_bytes, cycle_baseline_download_bytes,
        cycle_baseline_total_bytes)
      VALUES ('cred1','acct','ent1','req1','channel-vultr-a-tuic',0,?,?,
        ?,?,?,0,0,0)`)
      .bind(60 * 1024 ** 3, 60 * 1024 ** 3, now, now, past),
  ]);
  if (shared) {
    await db.batch([
      db.prepare(`INSERT INTO platform_entitlements
        (id,account_id,plan,status,valid_from,valid_until,max_artifacts,
         max_devices,traffic_limit_bytes,created_at,updated_at)
        VALUES ('ent2','acct','monthly','active',?,?,1,1,53687091200,?,?)`)
        .bind(past, future, now, now),
      db.prepare(`INSERT INTO platform_portal_access_requests VALUES
        ('req2','acct','monthly','clash',30,1,'delivered','user_can_use_access',
         ?,?,?,?,'ent2','grant2','tenant1',NULL,NULL)`)
        .bind(now, now, future, future),
      db.prepare(`INSERT INTO platform_portal_edge_credentials
        VALUES ('req2','channel-vultr-a-tuic','cred1','sha256:x',0)`),
    ]);
  }
  const live = { ...env, CONTROL_PLANE_WRITE_TOKEN: "sync-token" };
  const sync = await handleCredentialMaterialSync(
    post("/v1/internal/subscription/credential-materials",
      { channels: ["channel-vultr-a-tuic"] },
      { authorization: "Bearer sync-token" }), live);
  assert.equal(sync.status, 200, await sync.clone().text());
  return sync.json();
}

test("credential-material sync omits quota-exhausted credential", async (t) => {
  const payload = await quotaSyncSetup(t, { shared: false });
  assert.equal(payload.items.length, 0);
  assert.equal(payload.completeness["channel-vultr-a-tuic"].eligible, 0);
  assert.deepEqual(payload.completeness["channel-vultr-a-tuic"].excludedRefHashes,
    [sha256("cred1")]);
});

test("credential-material sync shared credential OR keep-alive", async (t) => {
  const payload = await quotaSyncSetup(t, { shared: true });
  assert.equal(payload.items.length, 1);
  assert.equal(payload.items[0].ref, "cred1");
  assert.equal(payload.completeness["channel-vultr-a-tuic"].eligible, 1);
  assert.deepEqual(payload.completeness["channel-vultr-a-tuic"].excludedRefHashes, []);
});

// D1 caps bound parameters per query at 100 (PR #1164 review P1):
// the quota rollup lookup must batch entitlement ids, or a channel
// with >100 metered entitlements throws, the catch returns an
// empty exhausted set, and quota-exhausted credentials come back.
// The wrapped db records rollup-query bind counts and enforces the
// D1 limit; even-numbered entitlements are exhausted, odd kept.
async function quotaBatchSetup(t, count, { failOnBatch = 0 } = {}) {
  const { env, db } = await setup(t);
  const sql = await readFile(new URL(
    "../migrations/0012_subscription_credential_materials.sql", import.meta.url), "utf8");
  await db.batch(splitMigrationStatements(sql).map((x) => db.prepare(x)));
  const now = new Date().toISOString();
  const past = new Date(Date.now() - 86_400_000).toISOString();
  const future = new Date(Date.now() + 30 * 86_400_000).toISOString();
  const statements = [
    db.prepare(`CREATE TABLE platform_portal_edge_credentials (
      request_id TEXT, edge_channel_ref TEXT, edge_credential_ref TEXT,
      edge_material_digest TEXT, ordinal INTEGER)`),
    db.prepare(`UPDATE platform_entitlements
      SET valid_from=?, traffic_limit_bytes=1000 WHERE id='ent1'`).bind(past),
  ];
  for (let i = 1; i <= count; i += 1) {
    if (i > 1) {
      statements.push(
        db.prepare(`INSERT INTO platform_entitlements
          (id,account_id,plan,status,valid_from,valid_until,max_artifacts,
           max_devices,traffic_limit_bytes,created_at,updated_at)
          VALUES (?,'acct','monthly','active',?,?,1,1,1000,?,?)`)
          .bind(`ent${i}`, past, future, now, now),
        db.prepare(`INSERT INTO platform_portal_access_requests VALUES
          (?,'acct','monthly','clash',30,1,'delivered','user_can_use_access',
           ?,?,?,?,?,'grant1','tenant1',NULL,NULL)`)
          .bind(`req${i}`, now, now, future, future, `ent${i}`),
      );
    }
    statements.push(
      db.prepare(`INSERT INTO platform_portal_edge_credentials
        VALUES (?,'channel-vultr-a-tuic',?,'sha256:x',0)`)
        .bind(`req${i}`, `cred${i}`),
      db.prepare(`INSERT INTO subscription_credential_materials VALUES (?,?,?,?,?)`)
        .bind(`cred${i}`, "sha256:x", "v2:aes-256-gcm:synthetic", now, now),
    );
    if (i % 2 === 0) {
      statements.push(db.prepare(
        `INSERT INTO platform_usage_rollups(edge_credential_ref, account_id,
            entitlement_id, request_id, channel_ref, upload_bytes, download_bytes,
            total_bytes, last_observed_at, updated_at, cycle_started_at,
            cycle_baseline_upload_bytes, cycle_baseline_download_bytes,
            cycle_baseline_total_bytes)
          VALUES (?,'acct',?,?,'channel-vultr-a-tuic',0,2000,2000,?,?,?,0,0,0)`)
        .bind(`cred${i}`, `ent${i}`, `req${i}`, now, now, past));
    }
  }
  for (let offset = 0; offset < statements.length; offset += 200) {
    await db.batch(statements.slice(offset, offset + 200));
  }
  const bindCounts = [];
  const wrappedDb = {
    prepare(query) {
      const statement = db.prepare(query);
      if (!query.includes("platform_usage_rollups")) return statement;
      return {
        bind(...args) {
          bindCounts.push(args.length);
          if (args.length > 100) {
            throw new Error("too many bound parameters");
          }
          if (bindCounts.length === failOnBatch) {
            throw new Error("synthetic rollup read failure");
          }
          return statement.bind(...args);
        },
      };
    },
  };
  const live = { ...env, CONTROL_DB: wrappedDb,
    CONTROL_PLANE_WRITE_TOKEN: "sync-token" };
  const sync = await handleCredentialMaterialSync(
    post("/v1/internal/subscription/credential-materials",
      { channels: ["channel-vultr-a-tuic"] },
      { authorization: "Bearer sync-token" }), live);
  assert.equal(sync.status, 200, await sync.clone().text());
  return { payload: await sync.json(), bindCounts };
}

for (const [count, expectedBatches] of [[101, [100, 1]], [250, [100, 100, 50]]]) {
  test(`credential-material sync quota lookup batches at 100: ${count} entitlements`,
    async (t) => {
      const { payload, bindCounts } = await quotaBatchSetup(t, count);
      assert.deepEqual(bindCounts, expectedBatches);
      assert.ok(bindCounts.every((n) => n <= 100));
      const keptRefs = payload.items.map((item) => item.ref).sort();
      const expectedKept = Array.from({ length: count }, (_, i) => i + 1)
        .filter((i) => i % 2 === 1).map((i) => `cred${i}`).sort();
      assert.deepEqual(keptRefs, expectedKept);
      const proof = payload.completeness["channel-vultr-a-tuic"];
      assert.equal(proof.total, count);
      assert.equal(proof.eligible, expectedKept.length);
      const expectedExcluded = Array.from({ length: count }, (_, i) => i + 1)
        .filter((i) => i % 2 === 0).map((i) => sha256(`cred${i}`)).sort();
      assert.deepEqual([...proof.excludedRefHashes].sort(), expectedExcluded);
    });
}

test("credential-material sync quota batch failure keeps all (no false stop)",
  async (t) => {
    // Second rollup batch fails: established semantics return an
    // empty exhausted set rather than mass-removing on a read fault.
    const { payload, bindCounts } = await quotaBatchSetup(t, 101,
      { failOnBatch: 2 });
    assert.deepEqual(bindCounts, [100, 1]);
    assert.equal(payload.items.length, 101);
    assert.equal(payload.completeness["channel-vultr-a-tuic"].eligible, 101);
    assert.deepEqual(
      payload.completeness["channel-vultr-a-tuic"].excludedRefHashes, []);
  });
